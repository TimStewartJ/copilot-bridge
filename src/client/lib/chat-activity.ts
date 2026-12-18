import type { ChatMessage, ChatReasoningEntry, ChatToolEntry, ToolCall, VisualArtifact } from "../api";
import type { TranscriptAgentDirectory } from "../../shared/transcript-agents.js";
import type { ChatRenderSegment } from "./tool-call-tree";
import { coordinationKey, describeCoordination, type CoordinationEntry } from "./coordination";
import { getOwnToolCallStatus, getToolCallStatus, type ToolCallStatus } from "./tool-call-status";
import { isSettledAskUserCall } from "./ask-user-record";
import { isRecordedCompletionCall } from "./verification-record";
import type { ChatTurnDetails } from "../../shared/chat-turn-details.js";
import { canonicalSessionImageUrl, extractRenderedMarkdownImageCanonicalUrls } from "./inline-images";

/** Thinking and tool calls between two agent messages, rendered as one collapsible block. */

export type ActivityStep =
  | { kind: "reasoning"; key: string; entry: ChatReasoningEntry }
  | {
      /** The main agent's calls of one turn; a delegation holds what its agent did here. */
      kind: "tools";
      key: string;
      entries: ChatToolEntry[];
      turnId?: string;
      turnInstanceId?: string;
    }
  | {
      /** One row for what an agent launched earlier did in this stretch, however interleaved. */
      kind: "agent";
      key: string;
      /** The call that launched the agent the main agent delegated to. */
      agentToolCallId: string;
      entries: ChatToolEntry[];
    };

export interface ActivityBlock {
  type: "activity";
  /** Stable across the live-to-disk handoff, so an expanded block stays expanded. */
  key: string;
  steps: ActivityStep[];
  turnDetails?: ChatTurnDetails;
}

/** A question the agent asked, lifted out of its steps so the exchange reads as conversation. */
export interface QuestionBlock {
  type: "question";
  key: string;
  toolCall: ToolCall;
}

/** A `verify_complete` report, lifted out of the steps so it reads as the work's outcome. */
export interface VerificationBlock {
  type: "verification";
  key: string;
  toolCall: ToolCall;
}

export type ChatRenderBlock =
  | ActivityBlock
  | QuestionBlock
  | VerificationBlock
  | Exclude<ChatRenderSegment, { type: "tool-segment" } | { type: "reasoning-segment" }>;

export interface GroupActivityOptions {
  /** Also lift out unanswered questions; only safe once nothing can still answer them. */
  includeUnfinishedQuestions?: boolean;
  /** Finds a step's top-level agent when the launching calls are above the loaded history. */
  agents?: Pick<TranscriptAgentDirectory, "byToolCallId">;
}

export interface ActivitySummary {
  /** The main agent's own calls. Handing work to an agent is one of them. */
  toolCount: number;
  thoughtCount: number;
  /** Calls still going in this stretch, the main agent's or an agent's. */
  runningCount: number;
  /** The main agent's calls that failed. */
  failedCount: number;
  /** Agents active in this stretch, with their call and failure counts. */
  agentCount: number;
  agentToolCount: number;
  agentFailedCount: number;
  streamingThought: boolean;
  /** Wall-clock span of the block, when its steps carry enough timestamps to know it. */
  durationMs?: number;
  startedAtMs?: number;
}

function reasoningStepKey(entry: ChatReasoningEntry, index: number): string {
  return `reasoning:${entry.reasoning.messageEventId ?? entry.id ?? index}`;
}

function toolStepKey(entries: ChatToolEntry[], index: number): string {
  return `tools:${entries[0]?.toolCall.toolCallId ?? index}`;
}

/** Key by turn instance id (same live and on disk) to stay mounted; agent blocks key by call. */
function getBlockBaseKey(step: ActivityStep): string {
  if (step.kind === "reasoning") {
    return step.entry.turnInstanceId
      ?? step.entry.turnId
      ?? step.entry.reasoning.messageEventId
      ?? step.entry.id
      ?? step.key;
  }
  if (step.kind === "agent") return step.entries[0]?.toolCall.toolCallId ?? step.key;
  return step.turnInstanceId
    ?? step.entries[0]?.turnInstanceId
    ?? step.turnId
    ?? step.entries[0]?.toolCall.toolCallId
    ?? step.key;
}

/** Moves agent calls under their delegation, or into one step for an agent launched earlier. */
function gatherAgentSteps(
  steps: ActivityStep[],
  topLevelAgentOf: (toolCall: ToolCall) => string,
): ActivityStep[] {
  const mainCallIds = new Set<string>();
  let hasAgentCalls = false;
  for (const step of steps) {
    if (step.kind !== "tools") continue;
    for (const { toolCall } of step.entries) {
      if (toolCall.parentToolCallId) hasAgentCalls = true;
      else mainCallIds.add(toolCall.toolCallId);
    }
  }
  if (!hasAgentCalls) return steps;

  const gathered: ActivityStep[] = [];
  const holderByMainCallId = new Map<string, ChatToolEntry[]>();
  const agentStepByAgent = new Map<string, ChatToolEntry[]>();
  const delegatedHere: Array<{ agentToolCallId: string; entry: ChatToolEntry }> = [];

  for (const step of steps) {
    if (step.kind !== "tools") {
      gathered.push(step);
      continue;
    }
    let mainEntries: ChatToolEntry[] | undefined;
    for (const entry of step.entries) {
      if (!entry.toolCall.parentToolCallId) {
        if (!mainEntries) {
          mainEntries = [];
          gathered.push({
            kind: "tools",
            key: step.entries[0] === entry ? step.key : `tools:${entry.toolCall.toolCallId}`,
            entries: mainEntries,
            ...(step.turnId ? { turnId: step.turnId } : {}),
            ...(step.turnInstanceId ? { turnInstanceId: step.turnInstanceId } : {}),
          });
        }
        mainEntries.push(entry);
        holderByMainCallId.set(entry.toolCall.toolCallId, mainEntries);
        continue;
      }
      const agentToolCallId = topLevelAgentOf(entry.toolCall);
      if (mainCallIds.has(agentToolCallId)) {
        delegatedHere.push({ agentToolCallId, entry });
        continue;
      }
      const known = agentStepByAgent.get(agentToolCallId);
      if (known) {
        known.push(entry);
        continue;
      }
      const agentEntries = [entry];
      agentStepByAgent.set(agentToolCallId, agentEntries);
      gathered.push({
        kind: "agent",
        key: `agent:${agentToolCallId}:${entry.toolCall.toolCallId}`,
        agentToolCallId,
        entries: agentEntries,
      });
    }
  }
  // After the main agent's calls of the step, so each delegation is followed by what its agent did.
  for (const { agentToolCallId, entry } of delegatedHere) {
    holderByMainCallId.get(agentToolCallId)?.push(entry);
  }
  return gathered;
}

export function groupActivitySegments(
  segments: ChatRenderSegment[],
  options: GroupActivityOptions = {},
): ChatRenderBlock[] {
  const blocks: ChatRenderBlock[] = [];
  const keyCounts = new Map<string, number>();
  let steps: ActivityStep[] = [];

  // A call can appear more than once (a start row and a later snapshot); the fullest copy decides.
  const latestToolCalls = new Map<string, ToolCall>();
  for (const segment of segments) {
    if (segment.type !== "tool-segment") continue;
    for (const { toolCall } of segment.entries) {
      const known = latestToolCalls.get(toolCall.toolCallId);
      if (!known || getToolCallStatus(known) === "running") latestToolCalls.set(toolCall.toolCallId, toolCall);
    }
  }
  const questionIds = new Set(
    [...latestToolCalls.values()]
      .filter((toolCall) => isSettledAskUserCall(toolCall, options.includeUnfinishedQuestions === true))
      .map((toolCall) => toolCall.toolCallId),
  );
  const verificationIds = new Set(
    [...latestToolCalls.values()].filter(isRecordedCompletionCall).map((toolCall) => toolCall.toolCallId),
  );
  const emittedLiftedIds = new Set<string>();

  /** The call that launched the agent the main agent delegated to, however deep `toolCall` is. */
  const topLevelAgentOf = (toolCall: ToolCall): string => {
    const seen = new Set<string>();
    let current = toolCall.parentToolCallId ?? toolCall.toolCallId;
    while (!seen.has(current)) {
      seen.add(current);
      const loaded = latestToolCalls.get(current);
      const parent = loaded ? loaded.parentToolCallId : options.agents?.byToolCallId.get(current)?.parentToolCallId;
      if (!parent) return current;
      current = parent;
    }
    return current;
  };

  const pushTools = (
    entries: ChatToolEntry[],
    index: number,
    segment: Extract<ChatRenderSegment, { type: "tool-segment" }>,
  ) => {
    if (entries.length === 0) return;
    steps.push({
      kind: "tools",
      key: toolStepKey(entries, index),
      entries,
      ...(segment.turnId ? { turnId: segment.turnId } : {}),
      ...(segment.turnInstanceId ? { turnInstanceId: segment.turnInstanceId } : {}),
    });
  };

  const flush = (turnDetails?: ChatTurnDetails) => {
    if (steps.length === 0 && !turnDetails) return;
    const gathered = gatherAgentSteps(steps, topLevelAgentOf);
    const baseKey = gathered.length > 0
      ? getBlockBaseKey(gathered[0]!)
      : `turn:${turnDetails!.sourceMessageId}`;
    // One turn can open several blocks (thinking, then text, then tools), so number them.
    const occurrence = keyCounts.get(baseKey) ?? 0;
    keyCounts.set(baseKey, occurrence + 1);
    blocks.push({
      type: "activity",
      key: `activity:${baseKey}:${occurrence}`,
      steps: gathered,
      ...(turnDetails ? { turnDetails } : {}),
    });
    steps = [];
  };

  segments.forEach((segment, index) => {
    if (segment.type === "reasoning-segment") {
      steps.push({ kind: "reasoning", key: reasoningStepKey(segment.entry, index), entry: segment.entry });
      return;
    }
    if (segment.type === "tool-segment") {
      if (segment.entries.length === 0) return;
      if (questionIds.size === 0 && verificationIds.size === 0) {
        pushTools(segment.entries, index, segment);
        return;
      }
      let pending: ChatToolEntry[] = [];
      for (const entry of segment.entries) {
        const id = entry.toolCall.toolCallId;
        const lifted = questionIds.has(id) ? "question" : verificationIds.has(id) ? "verification" : undefined;
        if (!lifted) {
          pending.push(entry);
          continue;
        }
        if (emittedLiftedIds.has(id)) continue;
        emittedLiftedIds.add(id);
        pushTools(pending, index, segment);
        pending = [];
        flush();
        blocks.push({ type: lifted, key: `${lifted}:${id}`, toolCall: latestToolCalls.get(id) ?? entry.toolCall });
      }
      pushTools(pending, index, segment);
      return;
    }
    if (segment.type === "message") {
      flush(segment.entry.role === "assistant" ? segment.entry.turnDetails : undefined);
      blocks.push(segment);
      return;
    }
    flush();
    if (segment.type === "coordination-segment" && segment.entries.length > 1) {
      // A finished read can reveal a question. Lift it after the tool snapshots are merged.
      let group: CoordinationEntry[] | undefined;
      for (const entry of segment.entries) {
        const question = describeCoordination(entry, () => undefined, false).question;
        if (question || !group) {
          group = [];
          blocks.push({ type: segment.type, key: `coordination:${coordinationKey(entry)}`, entries: group });
        }
        group.push(entry);
        if (question) group = undefined;
      }
      return;
    }
    blocks.push(segment);
  });
  flush();
  return blocks;
}

export interface ResolveTurnImagesOptions {
  streamingMessageId?: string;
}

export interface ResolvedTurnImages {
  blocks: ChatRenderBlock[];
  attachedVisualsByMessage: ReadonlyMap<ChatMessage, VisualArtifact[]>;
  visualsByCanonicalUrl: ReadonlyMap<string, VisualArtifact>;
}

function isTurnImageSliceBoundary(block: ChatRenderBlock): boolean {
  if (block.type === "message") return block.entry.role === "user";
  return block.type === "continuation-segment"
    || block.type === "context-boundary-segment"
    || block.type === "question";
}

/** Absorbs turn image visuals embedded in Markdown and docks remaining turn images onto replies. */
export function resolveTurnImageVisuals(
  blocks: readonly ChatRenderBlock[],
  options: ResolveTurnImagesOptions = {},
): ResolvedTurnImages {
  const visualsByCanonicalUrl = new Map<string, VisualArtifact>();
  for (const block of blocks) {
    if (block.type !== "visual-segment" || block.entry.visual.kind !== "image") continue;
    const canonical = canonicalSessionImageUrl(block.entry.visual.url);
    if (canonical) visualsByCanonicalUrl.set(canonical, block.entry.visual);
  }

  if (visualsByCanonicalUrl.size === 0 && !blocks.some((b) => b.type === "visual-segment" && b.entry.visual.kind === "image")) {
    return {
      blocks: blocks as ChatRenderBlock[],
      attachedVisualsByMessage: new Map(),
      visualsByCanonicalUrl,
    };
  }

  const slices: Array<{ start: number; end: number; closed: boolean }> = [];
  let sliceStart = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    if (isTurnImageSliceBoundary(blocks[i]!)) {
      if (i > sliceStart) slices.push({ start: sliceStart, end: i, closed: true });
      sliceStart = i + 1;
    }
  }
  if (sliceStart < blocks.length) slices.push({ start: sliceStart, end: blocks.length, closed: false });

  const removedIndices = new Set<number>();
  const attachedVisualsByMessage = new Map<ChatMessage, VisualArtifact[]>();
  const streamingId = options.streamingMessageId;

  for (const slice of slices) {
    const sliceVisuals: Array<{ index: number; visual: VisualArtifact; canonical?: string }> = [];
    const assistantMessages: ChatMessage[] = [];
    for (let i = slice.start; i < slice.end; i += 1) {
      const block = blocks[i]!;
      if (block.type === "visual-segment" && block.entry.visual.kind === "image") {
        sliceVisuals.push({
          index: i,
          visual: block.entry.visual,
          canonical: canonicalSessionImageUrl(block.entry.visual.url),
        });
      } else if (block.type === "message" && block.entry.role === "assistant" && block.entry.content.trim().length > 0) {
        assistantMessages.push(block.entry);
      }
    }
    if (sliceVisuals.length === 0 || assistantMessages.length === 0) continue;

    const embeddedUrls = new Set<string>();
    for (const msg of assistantMessages) {
      for (const url of extractRenderedMarkdownImageCanonicalUrls(msg.content)) embeddedUrls.add(url);
    }

    const unembedded: Array<{ index: number; visual: VisualArtifact }> = [];
    for (const item of sliceVisuals) {
      if (item.canonical && embeddedUrls.has(item.canonical)) {
        removedIndices.add(item.index);
      } else {
        unembedded.push({ index: item.index, visual: item.visual });
      }
    }
    if (unembedded.length === 0) continue;

    let owner: ChatMessage | undefined;
    for (let i = assistantMessages.length - 1; i >= 0; i -= 1) {
      const candidate = assistantMessages[i]!;
      if (candidate.progressUpdate !== true && (!streamingId || candidate.id !== streamingId)) {
        owner = candidate;
        break;
      }
    }
    if (!owner && !slice.closed && streamingId) {
      const streaming = assistantMessages.find((candidate) => candidate.id === streamingId);
      if (streaming) owner = streaming;
    }
    if (!owner && slice.closed) {
      owner = assistantMessages[assistantMessages.length - 1];
    }
    if (!owner) continue;

    for (const item of unembedded) removedIndices.add(item.index);
    attachedVisualsByMessage.set(owner, unembedded.map((item) => item.visual));
  }

  if (removedIndices.size === 0) {
    return {
      blocks: blocks as ChatRenderBlock[],
      attachedVisualsByMessage,
      visualsByCanonicalUrl,
    };
  }

  const nextBlocks: ChatRenderBlock[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    if (removedIndices.has(i)) continue;
    const block = blocks[i]!;
    const prev = nextBlocks[nextBlocks.length - 1];
    if (block.type === "activity" && prev?.type === "activity") {
      const turnDetails = block.turnDetails ?? prev.turnDetails;
      nextBlocks[nextBlocks.length - 1] = {
        type: "activity",
        key: prev.key,
        steps: [...prev.steps, ...block.steps],
        ...(turnDetails ? { turnDetails } : {}),
      };
      continue;
    }
    nextBlocks.push(block);
  }

  return {
    blocks: nextBlocks,
    attachedVisualsByMessage,
    visualsByCanonicalUrl,
  };
}

export function findSupersededProgressBlockIndices(blocks: readonly ChatRenderBlock[]): ReadonlySet<number> {
  const superseded = new Set<number>();
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index]!;
    if (block.type !== "message" || block.entry.role !== "assistant" || block.entry.progressUpdate !== true) {
      continue;
    }
    for (let nextIndex = index + 1; nextIndex < blocks.length; nextIndex += 1) {
      const next = blocks[nextIndex]!;
      if (next.type === "continuation-segment" || next.type === "context-boundary-segment" || next.type === "question") break;
      if (next.type === "coordination-segment" && next.entries.some((entry) => entry.type === "coordination")) break;
      if (next.type === "message") {
        if (next.entry.role === "user") break;
        if (next.entry.role === "assistant" && !next.entry.progressUpdate) {
          superseded.add(index);
          break;
        }
      }
    }
  }
  return superseded;
}

function parseTime(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** A call whose agent outlives it; before records name the agent, its arguments tell. */
export function launchesBackgroundAgent(toolCall: ToolCall): boolean {
  if (toolCall.agent) return toolCall.agent.background === true;
  if (!toolCall.isSubAgent) return false;
  const args = toolCall.args;
  return typeof args === "object" && args !== null && !Array.isArray(args) && args.mode === "background";
}

/** A background-agent launch is done once the agent starts, so it never keeps its stretch open. */
export function getStepStatus(toolCall: ToolCall): ToolCallStatus {
  return launchesBackgroundAgent(toolCall) ? getOwnToolCallStatus(toolCall) : getToolCallStatus(toolCall);
}

/** The calls of a stretch, each once: the main agent's, and those made inside agents. */
export function collectActivityCalls(steps: ActivityStep[]): { main: ToolCall[]; inAgents: ToolCall[] } {
  const seen = new Set<string>();
  const main: ToolCall[] = [];
  const inAgents: ToolCall[] = [];
  for (const step of steps) {
    if (step.kind === "reasoning") continue;
    for (const { toolCall } of step.entries) {
      // The same call can appear twice in a turn group (a start row and a later snapshot).
      if (seen.has(toolCall.toolCallId)) continue;
      seen.add(toolCall.toolCallId);
      (toolCall.parentToolCallId ? inAgents : main).push(toolCall);
    }
  }
  return { main, inAgents };
}

export function summarizeActivity(steps: ActivityStep[], nowMs?: number): ActivitySummary {
  let thoughtCount = 0;
  let runningCount = 0;
  let failedCount = 0;
  let agentFailedCount = 0;
  let streamingThought = false;
  let startedAtMs: number | undefined;
  let endedAtMs: number | undefined;

  const observe = (start: number | undefined, end: number | undefined) => {
    if (start !== undefined) startedAtMs = startedAtMs === undefined ? start : Math.min(startedAtMs, start);
    const last = end ?? start;
    if (last !== undefined) endedAtMs = endedAtMs === undefined ? last : Math.max(endedAtMs, last);
  };

  for (const step of steps) {
    if (step.kind !== "reasoning") continue;
    thoughtCount += 1;
    if (step.entry.reasoning.streaming) streamingThought = true;
    // A model call's end also covers the reply it wrote, so only its start counts as work here.
    const at = parseTime(step.entry.reasoning.startedAt) ?? parseTime(step.entry.timestamp);
    observe(at, at);
  }

  const { main, inAgents } = collectActivityCalls(steps);
  for (const toolCall of main) {
    const status = getStepStatus(toolCall);
    if (status === "running") runningCount += 1;
    if (status === "failed") failedCount += 1;
    const startedAt = parseTime(toolCall.startedAt);
    // A background launch takes no time; the stream's moving end would stretch this block.
    observe(startedAt, launchesBackgroundAgent(toolCall) ? startedAt : parseTime(toolCall.completedAt));
  }
  for (const toolCall of inAgents) {
    const status = getStepStatus(toolCall);
    if (status === "running") runningCount += 1;
    if (status === "failed") agentFailedCount += 1;
    observe(parseTime(toolCall.startedAt), parseTime(toolCall.completedAt));
  }

  // One per continued agent, plus each delegation here whose agent has already done something.
  const parentIds = new Set(inAgents.map((toolCall) => toolCall.parentToolCallId));
  const agentCount = steps.filter((step) => step.kind === "agent").length
    + main.filter((toolCall) => parentIds.has(toolCall.toolCallId)).length;

  const live = runningCount > 0 || streamingThought;
  const end = live && nowMs !== undefined ? nowMs : endedAtMs;
  const durationMs = startedAtMs !== undefined && end !== undefined && end >= startedAtMs
    ? end - startedAtMs
    : undefined;
  return {
    toolCount: main.length,
    thoughtCount,
    runningCount,
    failedCount,
    agentCount,
    agentToolCount: inAgents.length,
    agentFailedCount,
    streamingThought,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
  };
}

/** Newest stretch key per agent; pass previous to get it back unchanged so rows don't re-render. */
export function mapLatestAgentBlocks(
  blocks: readonly ChatRenderBlock[],
  previous?: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  const latest = new Map<string, string>();
  for (const block of blocks) {
    if (block.type !== "activity") continue;
    for (const step of block.steps) {
      if (step.kind === "reasoning") continue;
      if (step.kind === "agent") latest.set(step.agentToolCallId, block.key);
      for (const { toolCall } of step.entries) {
        if (toolCall.isSubAgent) latest.set(toolCall.toolCallId, block.key);
        if (toolCall.parentToolCallId) latest.set(toolCall.parentToolCallId, block.key);
      }
    }
  }
  if (previous && previous.size === latest.size) {
    let same = true;
    for (const [agentToolCallId, blockKey] of latest) {
      if (previous.get(agentToolCallId) !== blockKey) {
        same = false;
        break;
      }
    }
    if (same) return previous;
  }
  return latest;
}

const MARKDOWN_NOISE = /[*_`#>]+/g;

/** One plain line that stands in for a block of thinking: its first heading or sentence. */
export function getReasoningHeadline(content: string, maxLength = 96): string {
  const lines = content.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const heading = lines.find((line) => /^(\*\*[^*]+\*\*|#{1,6}\s+.+)$/.test(line));
  const source = (heading ?? lines[0] ?? "").replace(MARKDOWN_NOISE, "").replace(/\s+/g, " ").trim();
  if (!source) return "";
  const sentenceEnd = source.search(/[.!?](\s|$)/);
  const sentence = sentenceEnd > 12 ? source.slice(0, sentenceEnd + 1) : source;
  if (sentence.length <= maxLength) return sentence;
  const cut = sentence.slice(0, maxLength - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > maxLength * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/** The newest stretch of streaming thinking, flattened so it can run along one line. */
export function getReasoningTail(content: string, maxLength = 320): string {
  const flat = content.replace(MARKDOWN_NOISE, "").replace(/\s+/g, " ").trim();
  if (flat.length <= maxLength) return flat;
  const tail = flat.slice(flat.length - maxLength);
  const firstSpace = tail.indexOf(" ");
  return firstSpace >= 0 && firstSpace < 24 ? tail.slice(firstSpace + 1) : tail;
}
