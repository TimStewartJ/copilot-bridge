// Live state not on disk yet; events.jsonl owns the transcript, sourceEventId hands items off.
import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type {
  AgentInstruction,
  Attachment,
  ElicitationSchema,
  McpServerStatus,
  PendingElicitationRequestView,
  PendingShellAuthRequestView,
  PendingUserInputRequestView,
  SessionHoldReason,
  ToolArgs,
  VisualArtifact,
} from "./api";
import { API_BASE, reportTiming, resendUnsentMessage, retrySessionRun, sendChatMessage } from "./api";
import type { SessionContextSummary } from "../shared/session-context.js";
import { isSendMode, PERSISTENT_MODE, type CustomAutopilotProgress, type SendMode } from "../shared/send-mode.js";
import { normalizeProviderRetryState, type ProviderRetryState, type RunNotice } from "../shared/session-stream.js";
import type { TerminalCompletion } from "../shared/terminal-completion.js";
import { isHiddenTool } from "../shared/tool-visibility.js";
import { isRecord } from "../shared/is-record.js";
import { isValidImageDimensions } from "../shared/image-dimensions.js";
import { isUnsentMessageState, type UnsentMessageState } from "../shared/unsent-message.js";
import { normalizeAgentInstructions } from "../shared/subagent.js";
import {
  appendReasoningDelta,
  closeOpenReasoning,
  commitReasoning,
  completeReasoningBlock,
  keepCommittedReasoning,
  type LiveReasoningBlock,
} from "../shared/live-reasoning.js";
import {
  keepEndingTurnItems,
  keepToolsAtAgentTurnBoundary,
  keepToolsAtMainTurnBoundary,
} from "../shared/live-turn-retention.js";
import { haptic } from "./lib/haptics";
import { recordImageSize } from "./lib/image-dimensions";
import { queryKeys } from "./queryClient";

export type { LiveReasoningBlock };

/** Laid onto the disk entry with the same toolCallId, never appended, so disk keeps order. */
export interface PendingTool {
  toolCallId: string;
  name: string;
  turnId?: string;
  turnInstanceId?: string;
  sourceEventId?: string;
  args?: ToolArgs;
  parentToolCallId?: string;
  isSubAgent?: boolean;
  agentInstructions?: AgentInstruction[];
  startedAt?: string;
  progressText?: string;
  completedAt?: string;
  success?: boolean;
  result?: string;
}

/** A visual published this run, retired once its `artifactId` appears in loaded disk history. */
export interface LiveVisual extends VisualArtifact {
  timestamp?: string;
  turnId?: string;
  turnInstanceId?: string;
}

/** A completion card for this run, retired once its source event appears in disk history. */
export interface LiveCompletion {
  completion: TerminalCompletion;
  sourceEventId?: string;
  timestamp?: string;
  turnId?: string;
  turnInstanceId?: string;
}

/** A context clear or compaction boundary emitted live until disk history includes it. */
export interface LiveContextBoundary {
  id: string;
  kind: "cleared" | "compacted";
  sourceEventId?: string;
  messagesCleared?: number;
  tokensRemoved?: number;
  timestamp?: string;
}

/** Text not yet in loaded history; dropped when its sourceEventId appears (none: bridge-native). */
export interface LiveAssistantSegment {
  id: string;
  content: string;
  sourceEventId?: string;
  /** Bridge-produced text with no events.jsonl representation; never handed off to history. */
  bridgeNative?: boolean;
  /** Emitted alongside non-interactive tool calls rather than as a standalone reply. */
  progressUpdate?: boolean;
  turnId?: string;
  turnInstanceId?: string;
  timestamp?: string;
}

/** An accepted prompt held until its persisted `sourceEventId` appears in loaded history. */
export interface LivePendingUserMessage {
  id: string;
  content: string;
  attachments?: Attachment[];
  /** The runtime's id for the message once it was sent. */
  messageId?: string;
  sourceEventId?: string;
  timestamp?: string;
  /** The run ended before the agent got it; the chat keeps it as not sent. */
  undelivered?: { state: UnsentMessageState; error?: string };
}

export type StreamStatus = "idle" | "sending" | "thinking" | "streaming";
export type PendingOrigin = "message" | "reconnect" | null;

type SendMessageArgs = [
  prompt: string,
  attachments?: Attachment[],
  mode?: SendMode,
  clientMessageId?: string,
  /** Sends the not-sent message with this id again, as `clientMessageId`, instead of `prompt`. */
  resendOf?: string,
];

export interface ElicitationCancellationNotice {
  requestId: string;
  question?: string;
  detail: string;
  timestamp?: string;
}

export interface StreamState {
  streamingContent: string;
  liveAssistantSegments: LiveAssistantSegment[];
  /** Model thinking this turn; a block retires once its `sourceEventId` is in loaded history. */
  liveReasoning: LiveReasoningBlock[];
  pendingUserMessages: LivePendingUserMessage[];
  /** In-flight and recently-completed tools; the view derives in-flight ones for run status. */
  liveTools: PendingTool[];
  /** The turn each working sub-agent is in, by the call that launched it. */
  agentTurnInstanceIds: Readonly<Record<string, string>>;
  /** The main agent stopped, but running agents or an attached shell keep the run open. */
  mainAgentIdle: boolean;
  liveVisuals: LiveVisual[];
  liveCompletion: LiveCompletion | null;
  liveContextBoundaries: LiveContextBoundary[];
  pendingUserInputs: PendingUserInputRequestView[];
  pendingElicitations: PendingElicitationRequestView[];
  /** Shell commands waiting for a password or answer from the user. */
  pendingShellAuths: PendingShellAuthRequestView[];
  elicitationCancellation: ElicitationCancellationNotice | null;
  runNotice: RunNotice | null;
  providerRetry?: ProviderRetryState;
  intentText: string;
  /** True while main-agent runtime compaction is in flight during the active run. */
  compacting: boolean;
  compactionStartedAt?: string;
  /** Active non-run session hold reason when the stream is attached to a held session. */
  hold: SessionHoldReason | null;
  holdStartedAt?: string;
  streamStatus: StreamStatus;
  isStreaming: boolean;
  hadVisibleOutput: boolean;
  contextSummary: SessionContextSummary | null;
  pendingOrigin: PendingOrigin;
  runMode?: SendMode;
  /** When a Custom Autopilot run started, for the time its minimum runs to. */
  customAutopilot?: CustomAutopilotProgress;
  /** The server's id for the run this stream shows, so a change applies to that run only. */
  runId?: string;
  activeTurnId?: string;
  activeTurnInstanceId?: string;
  /** Bumps when disk history may change; local because the server counter restarts per run bus. */
  historyEpoch: number;
}

const NO_AGENT_TURNS: Readonly<Record<string, string>> = Object.freeze({});

function readCustomAutopilotProgress(value: unknown): CustomAutopilotProgress | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.startedAt !== "string" || !Number.isFinite(Date.parse(record.startedAt))) return undefined;
  return { startedAt: record.startedAt, continuations: typeof record.continuations === "number" ? record.continuations : 0 };
}

function createState(status: StreamStatus, partial: Partial<StreamState> = {}): StreamState {
  return {
    streamingContent: "",
    liveAssistantSegments: [],
    liveReasoning: [],
    pendingUserMessages: [],
    liveTools: [],
    agentTurnInstanceIds: NO_AGENT_TURNS,
    mainAgentIdle: false,
    liveVisuals: [],
    liveCompletion: null,
    liveContextBoundaries: [],
    pendingUserInputs: [],
    pendingElicitations: [],
    pendingShellAuths: [],
    elicitationCancellation: null,
    runNotice: null,
    intentText: "",
    compacting: false,
    hold: null,
    hadVisibleOutput: false,
    contextSummary: null,
    pendingOrigin: null,
    historyEpoch: 0,
    ...partial,
    streamStatus: status,
    isStreaming: status !== "idle",
  };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

const SESSION_HOLD_REASONS = new Set<SessionHoldReason>([
  "model-switching",
  "history-undo",
  "image-compaction",
  "fork-source",
  "context-compact",
  "context-handoff",
]);

function normalizeSessionHold(value: unknown): SessionHoldReason | null {
  return typeof value === "string" && SESSION_HOLD_REASONS.has(value as SessionHoldReason)
    ? (value as SessionHoldReason)
    : null;
}

const MCP_SERVER_STATUSES = new Set<McpServerStatus["status"]>([
  "connected", "failed", "needs-auth", "pending", "disabled", "not_configured", "unknown",
]);

function normalizeMcpServerStatuses(value: unknown): McpServerStatus[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.name !== "string" || !entry.name.trim()) return [];
    const status = typeof entry.status === "string"
      && MCP_SERVER_STATUSES.has(entry.status as McpServerStatus["status"])
      ? entry.status as McpServerStatus["status"]
      : "unknown";
    return [{
      name: entry.name,
      status,
      ...(typeof entry.error === "string" ? { error: entry.error } : {}),
      ...(typeof entry.source === "string" ? { source: entry.source } : {}),
      ...(typeof entry.observedAt === "string" ? { observedAt: entry.observedAt } : {}),
      ...(entry.provenance === "live-event" || entry.provenance === "replay-event" || entry.provenance === "probe"
        ? { provenance: entry.provenance } : {}),
      ...(typeof entry.sessionId === "string" ? { sessionId: entry.sessionId } : {}),
    }];
  });
}

function getEventTurnId(event: Record<string, unknown>): string | undefined {
  return optionalString(event.turnId);
}

function getEventTurnInstanceId(event: Record<string, unknown>): string | undefined {
  return optionalString(event.turnInstanceId);
}

function getElicitationCancellationDetail(event: Record<string, unknown>): string {
  const message = typeof event.message === "string" && event.message.trim()
    ? event.message.trim()
    : undefined;
  switch (event.reason) {
    case "answered_elsewhere":
      return "This question was answered elsewhere.";
    case "superseded":
      return "This question was replaced by a newer request.";
    case "error":
      return message ?? "This question closed because the run encountered an error.";
    case "session_ended":
    default:
      return "The run ended before this question was answered.";
  }
}

export function normalizeRunNotice(value: unknown): RunNotice | null {
  if (!isRecord(value)) return null;
  const kind = value.kind;
  if (kind !== "stopped" && kind !== "interrupted" && kind !== "error" && kind !== "command") {
    return null;
  }
  return {
    kind,
    ...(optionalString(value.content) ? { content: optionalString(value.content) } : {}),
    ...(optionalString(value.message) ? { message: optionalString(value.message) } : {}),
    ...(optionalString(value.timestamp) ? { timestamp: optionalString(value.timestamp) } : {}),
    ...((kind === "error" || kind === "interrupted") && optionalString(value.retryRunId)
      ? { retryRunId: optionalString(value.retryRunId) } : {}),
  };
}

export function normalizeLiveAssistantSegment(value: unknown): LiveAssistantSegment | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.content !== "string") {
    return undefined;
  }
  if (!value.content) return undefined;
  return {
    id: value.id,
    content: value.content,
    ...(optionalString(value.sourceEventId) ? { sourceEventId: optionalString(value.sourceEventId) } : {}),
    ...(value.bridgeNative === true ? { bridgeNative: true } : {}),
    ...(value.progressUpdate === true ? { progressUpdate: true } : {}),
    ...(optionalString(value.turnId) ? { turnId: optionalString(value.turnId) } : {}),
    ...(optionalString(value.turnInstanceId)
      ? { turnInstanceId: optionalString(value.turnInstanceId) }
      : {}),
    ...(optionalString(value.timestamp) ? { timestamp: optionalString(value.timestamp) } : {}),
  };
}

function normalizeLiveAssistantSegments(value: unknown): LiveAssistantSegment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((segment) => {
    const normalized = normalizeLiveAssistantSegment(segment);
    return normalized ? [normalized] : [];
  });
}

export function normalizeLiveReasoning(value: unknown): LiveReasoningBlock[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((block) => {
    if (!isRecord(block) || typeof block.id !== "string" || typeof block.content !== "string") return [];
    if (!block.content) return [];
    return [{
      id: block.id,
      content: block.content,
      ...(optionalString(block.sourceEventId) ? { sourceEventId: optionalString(block.sourceEventId) } : {}),
      ...(optionalString(block.startedAt) ? { startedAt: optionalString(block.startedAt) } : {}),
      ...(optionalString(block.completedAt) ? { completedAt: optionalString(block.completedAt) } : {}),
      ...(optionalString(block.committedAt) ? { committedAt: optionalString(block.committedAt) } : {}),
      ...(optionalString(block.turnId) ? { turnId: optionalString(block.turnId) } : {}),
      ...(optionalString(block.turnInstanceId)
        ? { turnInstanceId: optionalString(block.turnInstanceId) }
        : {}),
    }];
  });
}

export function normalizePendingUserMessage(value: unknown): LivePendingUserMessage | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.content !== "string") {
    return undefined;
  }
  return {
    id: value.id,
    content: value.content,
    ...(Array.isArray(value.attachments) ? { attachments: value.attachments as Attachment[] } : {}),
    ...(optionalString(value.messageId) ? { messageId: optionalString(value.messageId) } : {}),
    ...(optionalString(value.sourceEventId) ? { sourceEventId: optionalString(value.sourceEventId) } : {}),
    ...(optionalString(value.timestamp) ? { timestamp: optionalString(value.timestamp) } : {}),
    ...(isRecord(value.undelivered) && isUnsentMessageState(value.undelivered.state)
      ? {
          undelivered: {
            state: value.undelivered.state,
            ...(optionalString(value.undelivered.error) ? { error: optionalString(value.undelivered.error) } : {}),
          },
        }
      : {}),
  };
}

/** Keeps undelivered messages until history lists them; the server's copy ends with its run. */
function keepUndeliveredMessages(messages: LivePendingUserMessage[]): LivePendingUserMessage[] {
  const kept = messages.filter((message) => message.undelivered);
  return kept.length > 0 ? kept : [];
}

function withKeptUndeliveredMessages(
  incoming: LivePendingUserMessage[],
  current: LivePendingUserMessage[],
): LivePendingUserMessage[] {
  const kept = current.filter((message) => message.undelivered && !incoming.some((entry) => entry.id === message.id));
  return kept.length > 0 ? [...kept, ...incoming] : incoming;
}

function withoutUndelivered(message: LivePendingUserMessage): LivePendingUserMessage {
  if (!message.undelivered) return message;
  const { undelivered: _undelivered, ...rest } = message;
  return rest;
}

function normalizePendingUserMessages(value: unknown): LivePendingUserMessage[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((message) => {
    const normalized = normalizePendingUserMessage(message);
    return normalized ? [normalized] : [];
  });
}

function normalizePendingUserInputRequest(
  input: unknown,
  fallbackTimestamp?: string,
): PendingUserInputRequestView | undefined {
  if (!isRecord(input) || typeof input.requestId !== "string" || typeof input.question !== "string") {
    return undefined;
  }
  return {
    requestId: input.requestId,
    question: input.question,
    allowFreeform: typeof input.allowFreeform === "boolean" ? input.allowFreeform : true,
    ...(Array.isArray(input.choices)
      ? { choices: input.choices.filter((choice): choice is string => typeof choice === "string") }
      : {}),
    ...(optionalString(input.requestedAt) ?? fallbackTimestamp
      ? { requestedAt: optionalString(input.requestedAt) ?? fallbackTimestamp }
      : {}),
    ...(optionalString(input.toolCallId) ? { toolCallId: optionalString(input.toolCallId) } : {}),
  };
}

function normalizePendingUserInputRequests(input: unknown): PendingUserInputRequestView[] {
  if (!Array.isArray(input)) return [];
  return input.flatMap((request) => {
    const normalized = normalizePendingUserInputRequest(request);
    return normalized ? [normalized] : [];
  });
}

function normalizePendingElicitationRequest(
  input: unknown,
  fallbackTimestamp?: string,
): PendingElicitationRequestView | undefined {
  if (!isRecord(input) || typeof input.requestId !== "string" || typeof input.message !== "string") {
    return undefined;
  }
  const requestedAt = optionalString(input.requestedAt) ?? fallbackTimestamp;
  const elicitationSource = optionalString(input.elicitationSource);
  if (input.mode === "url" && typeof input.url === "string") {
    return {
      requestId: input.requestId,
      message: input.message,
      mode: "url",
      url: input.url,
      ...(requestedAt ? { requestedAt } : {}),
      ...(elicitationSource ? { elicitationSource } : {}),
    };
  }
  if (input.mode === "form" && isRecord(input.requestedSchema)) {
    const handoff = input.browserHandoff;
    const browserHandoff = isRecord(handoff) && typeof handoff.browserSessionId === "string"
      ? { browserSessionId: handoff.browserSessionId, reason: optionalString(handoff.reason) ?? "" }
      : undefined;
    return {
      requestId: input.requestId,
      message: input.message,
      mode: "form",
      requestedSchema: input.requestedSchema as unknown as ElicitationSchema,
      ...(requestedAt ? { requestedAt } : {}),
      ...(elicitationSource ? { elicitationSource } : {}),
      ...(browserHandoff ? { browserHandoff } : {}),
    };
  }
  return undefined;
}

function normalizePendingElicitationRequests(input: unknown): PendingElicitationRequestView[] {
  if (!Array.isArray(input)) return [];
  return input.flatMap((request) => {
    const normalized = normalizePendingElicitationRequest(request);
    return normalized ? [normalized] : [];
  });
}

function normalizePendingShellAuthRequest(
  input: unknown,
  fallbackTimestamp?: string,
): PendingShellAuthRequestView | undefined {
  if (!isRecord(input) || typeof input.requestId !== "string" || !input.requestId) return undefined;
  const requestedAt = optionalString(input.requestedAt) ?? fallbackTimestamp;
  return {
    requestId: input.requestId,
    program: optionalString(input.program) ?? "shell",
    prompt: typeof input.prompt === "string" ? input.prompt : "",
    inputKind: input.inputKind === "text" || input.inputKind === "confirm" ? input.inputKind : "secret",
    command: typeof input.command === "string" ? input.command : "",
    cwd: typeof input.cwd === "string" ? input.cwd : "",
    ...(requestedAt ? { requestedAt } : {}),
  };
}

function normalizePendingShellAuthRequests(input: unknown): PendingShellAuthRequestView[] {
  if (!Array.isArray(input)) return [];
  return input.flatMap((request) => {
    const normalized = normalizePendingShellAuthRequest(request);
    return normalized ? [normalized] : [];
  });
}

function upsertByRequestId<T extends { requestId: string }>(items: T[], next: T): T[] {
  const index = items.findIndex((item) => item.requestId === next.requestId);
  if (index < 0) return [...items, next];
  return items.map((item, currentIndex) => currentIndex === index ? next : item);
}

function removeByRequestId<T extends { requestId: string }>(items: T[], requestId: string): T[] {
  return items.filter((item) => item.requestId !== requestId);
}

export function getKnownToolName(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  const normalized = name.trim();
  return normalized && normalized !== "unknown" ? normalized : undefined;
}

export function normalizeActiveTool(
  rawTool: unknown,
  fallbackTurnId?: string,
  fallbackTurnInstanceId?: string,
): PendingTool | undefined {
  if (!isRecord(rawTool)) return undefined;
  const toolCallId = optionalString(rawTool.toolCallId);
  if (!toolCallId) return undefined;
  const parentToolCallId = optionalString(rawTool.parentToolCallId);
  // The fallback is the main agent's turn. A sub-agent's call is in a turn of the agent's own.
  const ownedByMainAgent = parentToolCallId === undefined;
  return {
    toolCallId,
    name: optionalString(rawTool.name) ?? "unknown",
    turnId: optionalString(rawTool.turnId) ?? (ownedByMainAgent ? fallbackTurnId : undefined),
    turnInstanceId: optionalString(rawTool.turnInstanceId)
      ?? (ownedByMainAgent ? fallbackTurnInstanceId : undefined),
    sourceEventId: optionalString(rawTool.sourceEventId),
    args: rawTool.args as ToolArgs | undefined,
    startedAt: optionalString(rawTool.startedAt),
    progressText: optionalString(rawTool.progressText),
    parentToolCallId,
    isSubAgent: optionalBoolean(rawTool.isSubAgent),
    agentInstructions: normalizeAgentInstructions(rawTool.agentInstructions),
    completedAt: optionalString(rawTool.completedAt),
    success: optionalBoolean(rawTool.success),
    result: optionalString(rawTool.result),
  };
}

export function normalizeLiveVisual(value: unknown): LiveVisual | undefined {
  if (!isRecord(value)) return undefined;
  const { artifactId, kind, title, displayName, mimeType, size, url, downloadUrl, width, height } = value;
  if (
    (kind !== "image" && kind !== "mermaid" && kind !== "vega-lite" && kind !== "html")
    || typeof artifactId !== "string" || typeof title !== "string" || typeof displayName !== "string"
    || typeof mimeType !== "string" || typeof size !== "number"
    || typeof url !== "string" || typeof downloadUrl !== "string"
  ) return undefined;
  const dimensions = typeof width === "number" && typeof height === "number" && isValidImageDimensions(width, height)
    ? { width, height }
    : undefined;
  if (kind === "image" && dimensions) recordImageSize(url, dimensions.width, dimensions.height);
  return {
    artifactId,
    kind,
    title,
    displayName,
    mimeType,
    size,
    url,
    downloadUrl,
    ...dimensions,
    source: optionalString(value.source),
    caption: optionalString(value.caption),
    altText: optionalString(value.altText),
    timestamp: optionalString(value.timestamp),
    turnId: optionalString(value.turnId),
    turnInstanceId: optionalString(value.turnInstanceId),
  };
}

export function normalizeLiveVisuals(value: unknown): LiveVisual[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((visual) => {
    const normalized = normalizeLiveVisual(visual);
    return normalized ? [normalized] : [];
  });
}

export function normalizeLiveCompletion(value: unknown): LiveCompletion | null {
  if (!isRecord(value) || !isRecord(value.completion)) return null;
  const completion = value.completion as unknown as TerminalCompletion;
  if (typeof completion.content !== "string" || !completion.content) return null;
  return {
    completion,
    ...(optionalString(value.sourceEventId) ? { sourceEventId: optionalString(value.sourceEventId) } : {}),
    ...(optionalString(value.timestamp) ? { timestamp: optionalString(value.timestamp) } : {}),
    ...(optionalString(value.turnId) ? { turnId: optionalString(value.turnId) } : {}),
    ...(optionalString(value.turnInstanceId)
      ? { turnInstanceId: optionalString(value.turnInstanceId) }
      : {}),
  };
}

function optionalNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
}

export function normalizeLiveContextBoundary(value: unknown): LiveContextBoundary | undefined {
  if (!isRecord(value)) return undefined;
  if (value.kind !== "cleared" && value.kind !== "compacted") return undefined;
  const sourceEventId = optionalString(value.sourceEventId);
  const timestamp = optionalString(value.timestamp);
  const messagesCleared = optionalNonNegativeInteger(value.messagesCleared);
  const tokensRemoved = optionalNonNegativeInteger(value.tokensRemoved);
  const id = optionalString(value.id)
    ?? sourceEventId
    ?? `live-boundary-${value.kind}-${timestamp ?? "now"}-${messagesCleared ?? ""}-${tokensRemoved ?? ""}`;
  return {
    id,
    kind: value.kind,
    ...(sourceEventId ? { sourceEventId } : {}),
    ...(messagesCleared !== undefined ? { messagesCleared } : {}),
    ...(tokensRemoved !== undefined ? { tokensRemoved } : {}),
    ...(timestamp ? { timestamp } : {}),
  };
}

export function normalizeLiveContextBoundaries(value: unknown): LiveContextBoundary[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const normalized = normalizeLiveContextBoundary(item);
    return normalized ? [normalized] : [];
  });
}

function appendLiveContextBoundary(
  current: readonly LiveContextBoundary[],
  boundary: LiveContextBoundary,
): LiveContextBoundary[] {
  const duplicate = current.some((existing) => (
    existing.id === boundary.id
    || (boundary.sourceEventId !== undefined && existing.sourceEventId === boundary.sourceEventId)
  ));
  return duplicate ? [...current] : [...current, boundary];
}

export function normalizeLiveTools(
  rawTools: unknown,
  sessionId: string,
  fallbackTurnId?: string,
  fallbackTurnInstanceId?: string,
): PendingTool[] {
  if (!Array.isArray(rawTools)) return [];
  const tools = new Map<string, PendingTool>();
  for (const rawTool of rawTools) {
    const tool = normalizeActiveTool(rawTool, fallbackTurnId, fallbackTurnInstanceId);
    if (!tool || isHiddenTool(tool.name, tool.args, sessionId)) continue;
    tools.set(tool.toolCallId, tool);
  }
  return [...tools.values()];
}

/** Reads a snapshot's `[launching tool call, turn instance]` pairs for working sub-agents. */
export function normalizeAgentTurns(value: unknown): Readonly<Record<string, string>> {
  if (!Array.isArray(value)) return NO_AGENT_TURNS;
  const turns: Record<string, string> = {};
  for (const pair of value) {
    if (!Array.isArray(pair)) continue;
    const [agentToolCallId, turnInstanceId] = pair;
    if (typeof agentToolCallId === "string" && agentToolCallId && typeof turnInstanceId === "string" && turnInstanceId) {
      turns[agentToolCallId] = turnInstanceId;
    }
  }
  return Object.keys(turns).length > 0 ? turns : NO_AGENT_TURNS;
}

/** Merge a live tool patch into the active set, creating the entry when the patch arrives first. */
export function upsertLiveTool(tools: PendingTool[], patch: PendingTool): PendingTool[] {
  const index = tools.findIndex((tool) => tool.toolCallId === patch.toolCallId);
  if (index < 0) return [...tools, patch];
  return tools.map((tool, currentIndex) => currentIndex === index
    ? {
        ...tool,
        ...patch,
        toolCallId: tool.toolCallId,
        name: getKnownToolName(patch.name) ?? getKnownToolName(tool.name) ?? patch.name,
        turnId: patch.turnId ?? tool.turnId,
        turnInstanceId: patch.turnInstanceId ?? tool.turnInstanceId,
        sourceEventId: tool.sourceEventId ?? patch.sourceEventId,
        args: patch.args ?? tool.args,
        parentToolCallId: patch.parentToolCallId ?? tool.parentToolCallId,
        isSubAgent: patch.isSubAgent ?? tool.isSubAgent,
        agentInstructions: patch.agentInstructions ?? tool.agentInstructions,
        startedAt: patch.startedAt ?? tool.startedAt,
        progressText: patch.progressText ?? tool.progressText,
        completedAt: patch.completedAt ?? tool.completedAt,
        success: patch.success ?? tool.success,
        result: patch.result ?? tool.result,
      }
    : tool);
}

/** Snapshots carry `contextSummary`; `context_update` events carry `summary`. */
function getStreamContextSummary(event: Record<string, unknown>): SessionContextSummary | null {
  const summary = event.contextSummary ?? event.summary;
  return isRecord(summary) ? (summary as unknown as SessionContextSummary) : null;
}

/** Keeps bridge-native text, and the ending turn's disk text until its history read lands. */
export function retireSegmentsAtTurnBoundary(
  segments: LiveAssistantSegment[],
  endingTurnInstanceId: string | undefined,
): LiveAssistantSegment[] {
  return segments.filter((segment) => (
    segment.bridgeNative === true
    || (endingTurnInstanceId !== undefined
      && segment.turnInstanceId === endingTurnInstanceId
      && segment.sourceEventId !== undefined)
  ));
}

function appendAssistantSegment(
  segments: LiveAssistantSegment[],
  next: LiveAssistantSegment,
): LiveAssistantSegment[] {
  const index = segments.findIndex((segment) => segment.id === next.id);
  if (index < 0) return [...segments, next];
  return segments.map((segment, segmentIndex) => segmentIndex === index ? next : segment);
}

export function useSessionStream(
  sessionId: string | null,
  onSettled: () => void,
  onTitleChanged: () => void,
  onMcpStatus?: (servers: McpServerStatus[]) => void,
) {
  const queryClient = useQueryClient();
  const [streamState, setStreamState] = useState<StreamState>(() => createState("idle"));
  const streamStateRef = useRef(streamState);
  streamStateRef.current = streamState;
  const sessionRef = useRef<string | null>(sessionId);
  const eventSourceRef = useRef<EventSource | null>(null);
  const generationRef = useRef(0);
  const lastRunIdRef = useRef<string | undefined>(undefined);
  const onSettledRef = useRef(onSettled);
  onSettledRef.current = onSettled;
  const onTitleChangedRef = useRef(onTitleChanged);
  onTitleChangedRef.current = onTitleChanged;
  const onMcpStatusRef = useRef(onMcpStatus);
  onMcpStatusRef.current = onMcpStatus;

  const closeStream = useCallback(() => {
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
  }, []);

  const connectStream = useCallback((
    sid: string,
    pendingOrigin: PendingOrigin = "reconnect",
    runMode?: SendMode,
  ) => {
    closeStream();
    const generation = ++generationRef.current;
    setStreamState((current) => createState("sending", {
      contextSummary: current.contextSummary,
      historyEpoch: current.historyEpoch,
      elicitationCancellation: pendingOrigin === "reconnect" ? current.elicitationCancellation : null,
      runNotice: pendingOrigin === "reconnect" ? current.runNotice : null,
      pendingUserInputs: pendingOrigin === "reconnect" ? current.pendingUserInputs : [],
      pendingElicitations: pendingOrigin === "reconnect" ? current.pendingElicitations : [],
      pendingShellAuths: pendingOrigin === "reconnect" ? current.pendingShellAuths : [],
      liveAssistantSegments: pendingOrigin === "reconnect" ? current.liveAssistantSegments : [],
      liveReasoning: pendingOrigin === "reconnect" ? current.liveReasoning : [],
      pendingUserMessages: pendingOrigin === "reconnect"
        ? current.pendingUserMessages
        : keepUndeliveredMessages(current.pendingUserMessages),
      streamingContent: pendingOrigin === "reconnect" ? current.streamingContent : "",
      hold: pendingOrigin === "reconnect" ? current.hold : null,
      holdStartedAt: pendingOrigin === "reconnect" ? current.holdStartedAt : undefined,
      compacting: pendingOrigin === "reconnect" ? current.compacting : false,
      compactionStartedAt: pendingOrigin === "reconnect" ? current.compactionStartedAt : undefined,
      pendingOrigin,
      runMode: runMode ?? current.runMode,
      customAutopilot: current.customAutopilot,
    }));

    const source = new EventSource(`${API_BASE}/api/sessions/${encodeURIComponent(sid)}/stream`);
    eventSourceRef.current = source;
    const isCurrent = () => generation === generationRef.current && sid === sessionRef.current;
    const closeCurrent = () => {
      if (eventSourceRef.current === source) eventSourceRef.current = null;
      source.close();
    };
    const report = (name: string, metadata?: Record<string, unknown>) => {
      void reportTiming(name, 0, { sessionId: sid, metadata });
    };

    source.onopen = () => {
      if (!isCurrent()) {
        source.close();
        return;
      }
      report("stream.connected", { pendingOrigin });
    };

    source.onerror = () => {
      if (!isCurrent()) return;
      report("stream.disconnected", { readyState: source.readyState });
      if (source.readyState === EventSource.CLOSED) {
        closeCurrent();
        setStreamState((current) => createState("idle", {
          contextSummary: current.contextSummary,
          elicitationCancellation: current.elicitationCancellation,
          runNotice: current.runNotice,
          liveAssistantSegments: current.liveAssistantSegments,
          liveReasoning: keepCommittedReasoning(current.liveReasoning),
          liveContextBoundaries: current.liveContextBoundaries,
          pendingUserMessages: current.pendingUserMessages,
          // Whatever the run committed after the stream died was never announced.
          historyEpoch: current.historyEpoch + 1,
        }));
        onSettledRef.current();
      }
    };

    source.onmessage = (message) => {
      if (!isCurrent()) return;
      let event: Record<string, unknown>;
      try {
        const parsed = JSON.parse(message.data);
        if (!isRecord(parsed) || typeof parsed.type !== "string") throw new Error("Invalid stream event");
        event = parsed;
      } catch (error) {
        report("stream.parse_error", {
          message: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      const eventType = event.type as string;
      if (eventType === "snapshot") {
        const snapshotRunId = optionalString(event.runId);
        const turnId = getEventTurnId(event);
        const turnInstanceId = getEventTurnInstanceId(event);
        const liveTools = normalizeLiveTools(event.liveTools, sid, turnId, turnInstanceId);
        const liveVisuals = normalizeLiveVisuals(event.liveVisuals);
        const liveCompletion = normalizeLiveCompletion(event.liveCompletion);
        const snapshotContextBoundaries = normalizeLiveContextBoundaries(event.liveContextBoundaries);
        const liveAssistantSegments = normalizeLiveAssistantSegments(event.liveAssistantSegments);
        const liveReasoning = normalizeLiveReasoning(event.liveReasoning);
        const pendingUserMessages = normalizePendingUserMessages(event.pendingUserMessages);
        const streamingContent = optionalString(event.streamingContent) ?? "";
        const contextSummary = getStreamContextSummary(event);
        if (Array.isArray(event.mcpServers)) {
          onMcpStatusRef.current?.(normalizeMcpServerStatuses(event.mcpServers));
        }
        const complete = event.complete === true;
        const previousRunId = lastRunIdRef.current;
        lastRunIdRef.current = snapshotRunId;
        const hasLiveOutput = liveAssistantSegments.length > 0
          || liveTools.length > 0
          || liveVisuals.length > 0
          || Boolean(streamingContent);
        if (complete) closeCurrent();
        setStreamState((current) => createState(
          complete ? "idle" : (hasLiveOutput ? "streaming" : "thinking"),
          {
            ...(snapshotRunId ? { runId: snapshotRunId } : {}),
            liveAssistantSegments,
            liveReasoning: complete ? keepCommittedReasoning(liveReasoning) : liveReasoning,
            pendingUserMessages: withKeptUndeliveredMessages(pendingUserMessages, current.pendingUserMessages),
            streamingContent: complete ? "" : streamingContent,
            // Completed items stay after a terminal snapshot until the disk read confirms them.
            liveTools,
            agentTurnInstanceIds: complete ? NO_AGENT_TURNS : normalizeAgentTurns(event.agentTurns),
            mainAgentIdle: !complete && event.mainAgentIdle === true,
            liveVisuals,
            liveCompletion,
            liveContextBoundaries: snapshotContextBoundaries.reduce(
              appendLiveContextBoundary,
              current.liveContextBoundaries,
            ),
            pendingUserInputs: complete ? [] : normalizePendingUserInputRequests(event.pendingUserInputs),
            pendingElicitations: complete
              ? []
              : normalizePendingElicitationRequests(event.pendingElicitations),
            pendingShellAuths: complete ? [] : normalizePendingShellAuthRequests(event.pendingShellAuths),
            intentText: complete ? "" : optionalString(event.intentText) ?? "",
            compacting: !complete && event.compacting === true,
            compactionStartedAt: !complete && event.compacting === true
              ? optionalString(event.compactionStartedAt)
              : undefined,
            hold: complete ? null : normalizeSessionHold(event.hold),
            holdStartedAt: !complete && normalizeSessionHold(event.hold)
              ? optionalString(event.holdStartedAt)
              : undefined,
            contextSummary: contextSummary ?? current.contextSummary,
            elicitationCancellation: current.elicitationCancellation,
            runNotice: normalizeRunNotice(event.runNotice) ?? (complete ? null : current.runNotice),
            providerRetry: complete ? undefined : normalizeProviderRetryState(event.providerRetry),
            hadVisibleOutput: hasLiveOutput,
            pendingOrigin: complete ? null : current.pendingOrigin,
            // Trust the server's run mode; a new run it cannot name is unknown.
            runMode: isSendMode(event.runMode)
              ? event.runMode
              : snapshotRunId === previousRunId ? current.runMode : undefined,
            customAutopilot: complete ? undefined : readCustomAutopilotProgress(event.customAutopilot),
            // A finished or different run means history moved while disconnected.
            historyEpoch: complete || snapshotRunId !== previousRunId
              ? current.historyEpoch + 1
              : current.historyEpoch,
            activeTurnId: turnId,
            activeTurnInstanceId: turnInstanceId,
          },
        ));
        if (complete) {
          report("stream.terminal", { terminalType: event.terminalType, source: "snapshot" });
          onSettledRef.current();
          if (event.terminalType === "done") onTitleChangedRef.current();
        }
        return;
      }

      if (eventType === "history_advanced") {
        setStreamState((current) => ({ ...current, historyEpoch: current.historyEpoch + 1 }));
        return;
      }

      if (eventType === "custom_autopilot") {
        const customAutopilot = readCustomAutopilotProgress(event.customAutopilot);
        setStreamState((current) => ({ ...current, customAutopilot }));
        return;
      }

      if (eventType === "run_mode") {
        const runMode = event.runMode;
        const runId = optionalString(event.runId);
        if (isSendMode(runMode)) setStreamState((current) => ({ ...current, runMode, ...(runId ? { runId } : {}) }));
        return;
      }

      if (eventType === "provider_retry") {
        const providerRetry = normalizeProviderRetryState(event.providerRetry);
        setStreamState((current) => ({
          ...current,
          providerRetry,
          ...(providerRetry ? {
            streamingContent: "",
            liveReasoning: current.liveReasoning.filter((block) => Boolean(block.sourceEventId)),
          } : {}),
        }));
        return;
      }

      if (eventType === "resync_required") {
        closeCurrent();
        setStreamState((current) => createState("idle", {
          contextSummary: current.contextSummary,
          elicitationCancellation: current.elicitationCancellation,
          runNotice: current.runNotice,
          historyEpoch: current.historyEpoch + 1,
        }));
        report("stream.resync_required");
        onSettledRef.current();
        return;
      }

      if (eventType === "thinking") {
        setStreamState((current) => {
          // The ending turn's disk items stay a turn while history loads (live-turn-retention.ts).
          const endingTurnInstanceId = current.activeTurnInstanceId;
          return {
            ...current,
            streamingContent: "",
            liveAssistantSegments: retireSegmentsAtTurnBoundary(current.liveAssistantSegments, endingTurnInstanceId),
            streamStatus: "thinking",
            isStreaming: true,
            runNotice: null,
            providerRetry: undefined,
            // The boundary is the main agent's; a sub-agent's calls are kept by its own turns.
            liveTools: keepToolsAtMainTurnBoundary(current.liveTools, endingTurnInstanceId),
            mainAgentIdle: false,
            liveVisuals: keepEndingTurnItems(current.liveVisuals, endingTurnInstanceId),
            liveCompletion: null,
            liveReasoning: keepEndingTurnItems(
              current.liveReasoning,
              endingTurnInstanceId,
              (block) => Boolean(block.sourceEventId),
            ),
            activeTurnId: getEventTurnId(event) ?? current.activeTurnId,
            activeTurnInstanceId: getEventTurnInstanceId(event) ?? current.activeTurnInstanceId,
          };
        });
        return;
      }
      if (eventType === "agent_turn") {
        // A sub-agent began a turn of its own: only that agent's calls move along.
        const agentToolCallId = optionalString(event.agentToolCallId);
        const turnInstanceId = getEventTurnInstanceId(event);
        if (!agentToolCallId || !turnInstanceId) return;
        setStreamState((current) => ({
          ...current,
          liveTools: keepToolsAtAgentTurnBoundary(
            current.liveTools,
            agentToolCallId,
            current.agentTurnInstanceIds[agentToolCallId],
          ),
          agentTurnInstanceIds: { ...current.agentTurnInstanceIds, [agentToolCallId]: turnInstanceId },
        }));
        return;
      }
      if (eventType === "main_idle") {
        setStreamState((current) => current.mainAgentIdle ? current : { ...current, mainAgentIdle: true });
        return;
      }
      if (eventType === "reasoning_delta" || eventType === "reasoning" || eventType === "reasoning_committed") {
        const content = typeof event.content === "string" ? event.content : "";
        if (!content) return;
        setStreamState((current) => {
          const scope = {
            ...(optionalString(event.timestamp) ? { timestamp: optionalString(event.timestamp) } : {}),
            turnId: getEventTurnId(event) ?? current.activeTurnId,
            turnInstanceId: getEventTurnInstanceId(event) ?? current.activeTurnInstanceId,
          };
          const reasoningId = optionalString(event.reasoningId);
          const liveReasoning = eventType === "reasoning_delta"
            ? appendReasoningDelta(current.liveReasoning, { ...scope, content, ...(reasoningId ? { reasoningId } : {}) })
            : eventType === "reasoning"
              ? completeReasoningBlock(current.liveReasoning, { ...scope, content, ...(reasoningId ? { reasoningId } : {}) })
              : commitReasoning(current.liveReasoning, {
                  ...scope,
                  content,
                  ...(optionalString(event.sourceEventId)
                    ? { sourceEventId: optionalString(event.sourceEventId) }
                    : {}),
                });
          if (liveReasoning === current.liveReasoning) return current;
          return {
            ...current,
            liveReasoning,
            isStreaming: true,
            streamStatus: current.streamStatus === "idle" || current.streamStatus === "sending"
              ? "thinking"
              : current.streamStatus,
          };
        });
        return;
      }
      if (eventType === "user_message" || eventType === "user_message_updated") {
        const message = normalizePendingUserMessage(event.userMessage);
        if (message) {
          setStreamState((current) => {
            const index = current.pendingUserMessages.findIndex((entry) => entry.id === message.id);
            return {
              ...current,
              pendingUserMessages: index < 0
                ? [...current.pendingUserMessages, message]
                : current.pendingUserMessages.map((entry, entryIndex) => (
                    entryIndex === index ? { ...entry, ...message } : entry
                  )),
              // A user message is not run output, so the status line stays put while it arrives.
            };
          });
        }
        return;
      }
      if (eventType === "user_message_committed") {
        const id = optionalString(event.id);
        if (!id) return;
        setStreamState((current) => ({
          ...current,
          pendingUserMessages: current.pendingUserMessages.map((entry) => entry.id === id
            ? {
                // Saved, so delivered after all (a send already on its way when Stop came).
                ...withoutUndelivered(entry),
                ...(optionalString(event.sourceEventId)
                  ? { sourceEventId: optionalString(event.sourceEventId) }
                  : {}),
                ...(optionalString(event.timestamp) ? { timestamp: optionalString(event.timestamp) } : {}),
              }
            : entry),
        }));
        return;
      }
      if (eventType === "user_message_discarded") {
        const id = optionalString(event.id);
        if (id) {
          setStreamState((current) => ({
            ...current,
            pendingUserMessages: current.pendingUserMessages.filter((entry) => entry.id !== id),
          }));
        }
        return;
      }
      if (eventType === "intent") {
        setStreamState((current) => ({ ...current, intentText: optionalString(event.intent) ?? "" }));
        return;
      }
      if (eventType === "compaction_state") {
        const compacting = event.compacting === true;
        const compactionStartedAt = compacting ? optionalString(event.compactionStartedAt) : undefined;
        setStreamState((current) => ({
          ...current,
          compacting,
          compactionStartedAt: compacting ? (compactionStartedAt ?? current.compactionStartedAt) : undefined,
          ...(compacting ? {
            isStreaming: true,
            streamStatus: current.streamStatus === "idle" || current.streamStatus === "sending"
              ? "thinking"
              : current.streamStatus,
          } : {}),
        }));
        return;
      }
      if (eventType === "delta") {
        const content = optionalString(event.content) ?? "";
        setStreamState((current) => ({
          ...current,
          streamingContent: event.restart === true ? content : current.streamingContent + content,
          // Visible text means the model has finished thinking for now.
          liveReasoning: closeOpenReasoning(current.liveReasoning),
          streamStatus: "streaming",
          isStreaming: true,
          hadVisibleOutput: true,
          activeTurnId: getEventTurnId(event) ?? current.activeTurnId,
          activeTurnInstanceId: getEventTurnInstanceId(event) ?? current.activeTurnInstanceId,
        }));
        return;
      }
      if (eventType === "assistant_partial") {
        setStreamState((current) => {
          const eventContent = typeof event.content === "string" ? event.content : "";
          // Empty messages get no disk entry, so never stamp their id on text that must retire.
          if (!eventContent && current.streamingContent) return current;
          const content = eventContent || current.streamingContent;
          if (!content) return { ...current, streamingContent: "" };
          const sourceEventId = optionalString(event.sourceEventId);
          return {
            ...current,
            liveAssistantSegments: appendAssistantSegment(current.liveAssistantSegments, {
              id: sourceEventId ?? `segment-${current.liveAssistantSegments.length}-${content.length}`,
              content,
              ...(sourceEventId ? { sourceEventId } : {}),
              ...(event.bridgeNative === true ? { bridgeNative: true } : {}),
              ...(event.progressUpdate === true ? { progressUpdate: true } : {}),
              ...(getEventTurnId(event) ? { turnId: getEventTurnId(event) } : {}),
              ...(getEventTurnInstanceId(event)
                ? { turnInstanceId: getEventTurnInstanceId(event) }
                : {}),
              ...(optionalString(event.timestamp) ? { timestamp: optionalString(event.timestamp) } : {}),
            }),
            streamingContent: "",
            hadVisibleOutput: true,
            activeTurnId: getEventTurnId(event) ?? current.activeTurnId,
            activeTurnInstanceId: getEventTurnInstanceId(event) ?? current.activeTurnInstanceId,
          };
        });
        return;
      }
      if (
        eventType === "tool_start"
        || eventType === "tool_progress"
        || eventType === "tool_output"
        || eventType === "tool_update"
      ) {
        const toolCallId = optionalString(event.toolCallId);
        if (!toolCallId) return;
        setStreamState((current) => {
          const progressText = optionalString(
            eventType === "tool_output" ? event.content : event.message,
          );
          const patch: PendingTool = {
            toolCallId,
            name: getKnownToolName(event.name) ?? "unknown",
            turnId: getEventTurnId(event),
            turnInstanceId: getEventTurnInstanceId(event),
            sourceEventId: optionalString(event.sourceEventId),
            args: event.args as ToolArgs | undefined,
            parentToolCallId: optionalString(event.parentToolCallId),
            isSubAgent: optionalBoolean(event.isSubAgent),
            agentInstructions: normalizeAgentInstructions(event.agentInstructions),
            completedAt: optionalString(event.completedAt),
            success: optionalBoolean(event.success),
            result: optionalString(event.result),
            ...(eventType === "tool_start" ? { startedAt: optionalString(event.timestamp) } : {}),
            ...(progressText ? { progressText } : {}),
          };
          const existing = current.liveTools.find((tool) => tool.toolCallId === toolCallId);
          const resolvedName = getKnownToolName(patch.name) ?? existing?.name ?? "unknown";
          if (isHiddenTool(resolvedName, patch.args ?? existing?.args, sid)) return current;
          // Progress for a tool that already completed must not resurrect it.
          if (!existing && eventType !== "tool_start" && eventType !== "tool_update") return current;
          return {
            ...current,
            liveTools: upsertLiveTool(current.liveTools, patch),
            liveReasoning: eventType === "tool_start"
              ? closeOpenReasoning(current.liveReasoning, optionalString(event.timestamp))
              : current.liveReasoning,
            streamStatus: "streaming",
            isStreaming: true,
            hadVisibleOutput: true,
          };
        });
        return;
      }
      if (eventType === "tool_done") {
        const toolCallId = optionalString(event.toolCallId);
        if (!toolCallId) return;
        setStreamState((current) => {
          const existing = current.liveTools.find((tool) => tool.toolCallId === toolCallId);
          const name = getKnownToolName(event.name) ?? existing?.name ?? "unknown";
          if (isHiddenTool(name, existing?.args, sid)) {
            return {
              ...current,
              liveTools: current.liveTools.filter((tool) => tool.toolCallId !== toolCallId),
            };
          }
          // Keep the finished tool so it renders now; the view drops it once disk history has it.
          return {
            ...current,
            liveTools: upsertLiveTool(current.liveTools, {
              toolCallId,
              name,
              turnId: getEventTurnId(event),
              turnInstanceId: getEventTurnInstanceId(event),
              sourceEventId: optionalString(event.sourceEventId),
              parentToolCallId: optionalString(event.parentToolCallId),
              isSubAgent: optionalBoolean(event.isSubAgent),
              agentInstructions: normalizeAgentInstructions(event.agentInstructions),
              completedAt: optionalString(event.timestamp) ?? new Date().toISOString(),
              success: optionalBoolean(event.success),
              result: optionalString(event.result),
            }),
            hadVisibleOutput: true,
          };
        });
        return;
      }
      if (eventType === "visual_published") {
        const visual = normalizeLiveVisual(event);
        if (visual) {
          setStreamState((current) => ({
            ...current,
            liveVisuals: [
              ...current.liveVisuals.filter((candidate) => candidate.artifactId !== visual.artifactId),
              visual,
            ],
            hadVisibleOutput: true,
          }));
        }
        return;
      }
      if (eventType === "user_input_requested") {
        const request = normalizePendingUserInputRequest(event, optionalString(event.timestamp));
        // A new question in the chat you are watching is felt, so you can look away while it works.
        if (request && !streamStateRef.current.pendingUserInputs.some((entry) => entry.requestId === request.requestId)) {
          haptic("warning");
        }
        if (request) setStreamState((current) => ({
          ...current,
          pendingUserInputs: upsertByRequestId(current.pendingUserInputs, request),
          streamStatus: current.streamingContent || current.liveTools.length > 0 ? "streaming" : "thinking",
          isStreaming: true,
        }));
        return;
      }
      if (eventType === "user_input_answered" || eventType === "user_input_canceled") {
        const requestId = optionalString(event.requestId);
        if (requestId) setStreamState((current) => ({
          ...current,
          pendingUserInputs: removeByRequestId(current.pendingUserInputs, requestId),
        }));
        return;
      }
      if (eventType === "elicitation_requested") {
        const request = normalizePendingElicitationRequest(event, optionalString(event.timestamp));
        if (request && !streamStateRef.current.pendingElicitations.some((entry) => entry.requestId === request.requestId)) {
          haptic("warning");
        }
        if (request) setStreamState((current) => ({
          ...current,
          pendingElicitations: upsertByRequestId(current.pendingElicitations, request),
          elicitationCancellation: null,
          streamStatus: current.streamingContent || current.liveTools.length > 0 ? "streaming" : "thinking",
          isStreaming: true,
        }));
        return;
      }
      if (eventType === "elicitation_resolved") {
        const requestId = optionalString(event.requestId);
        if (requestId) setStreamState((current) => ({
          ...current,
          pendingElicitations: removeByRequestId(current.pendingElicitations, requestId),
        }));
        return;
      }
      if (eventType === "elicitation_canceled") {
        const requestId = optionalString(event.requestId);
        if (requestId) setStreamState((current) => {
          const request = current.pendingElicitations.find((candidate) => candidate.requestId === requestId);
          if (!request) return current;
          return {
            ...current,
            pendingElicitations: removeByRequestId(current.pendingElicitations, requestId),
            elicitationCancellation: {
              requestId,
              ...(request?.message ? { question: request.message } : {}),
              detail: getElicitationCancellationDetail(event),
              ...(optionalString(event.timestamp) ? { timestamp: optionalString(event.timestamp) } : {}),
            },
          };
        });
        return;
      }
      if (eventType === "shell_auth_requested") {
        const request = normalizePendingShellAuthRequest(event, optionalString(event.timestamp));
        if (request && !streamStateRef.current.pendingShellAuths.some((entry) => entry.requestId === request.requestId)) {
          haptic("warning");
        }
        if (request) setStreamState((current) => ({
          ...current,
          pendingShellAuths: upsertByRequestId(current.pendingShellAuths, request),
          streamStatus: current.streamingContent || current.liveTools.length > 0 ? "streaming" : "thinking",
          isStreaming: true,
        }));
        return;
      }
      if (eventType === "shell_auth_resolved" || eventType === "shell_auth_canceled") {
        const requestId = optionalString(event.requestId);
        if (requestId) setStreamState((current) => ({
          ...current,
          pendingShellAuths: removeByRequestId(current.pendingShellAuths, requestId),
        }));
        return;
      }
      if (eventType === "title_changed") {
        onTitleChangedRef.current();
        return;
      }
      if (eventType === "mcp_status") {
        onMcpStatusRef.current?.(normalizeMcpServerStatuses(event.servers));
        return;
      }
      if (eventType === "context_update") {
        const summary = getStreamContextSummary(event);
        if (summary) setStreamState((current) => ({ ...current, contextSummary: summary }));
        return;
      }
      if (eventType === "context_boundary") {
        const boundary = normalizeLiveContextBoundary(event);
        if (boundary) {
          setStreamState((current) => ({
            ...current,
            liveContextBoundaries: appendLiveContextBoundary(current.liveContextBoundaries, boundary),
            historyEpoch: current.historyEpoch + 1,
          }));
        }
        return;
      }
      if (eventType === "history_truncated") {
        setStreamState((current) => ({
          ...current,
          liveAssistantSegments: [],
          liveReasoning: [],
          liveContextBoundaries: [],
          historyEpoch: current.historyEpoch + 1,
        }));
        onSettledRef.current();
        return;
      }
      if (eventType === "done" || eventType === "error" || eventType === "aborted" || eventType === "shutdown") {
        closeCurrent();
        setStreamState((current) => {
          const canceledElicitation = eventType === "done"
            ? undefined
            : current.pendingElicitations[0];
          return createState("idle", {
            liveAssistantSegments: current.liveAssistantSegments,
            // Thinking that never reached an assistant message has no disk copy; it ends here.
            liveReasoning: keepCommittedReasoning(current.liveReasoning),
            pendingUserMessages: current.pendingUserMessages,
            // Results and completion cards remain the freshest copy until the final disk read.
            liveTools: current.liveTools.map((tool) => tool.completedAt
              ? tool
              : { ...tool, completedAt: optionalString(event.timestamp) ?? new Date().toISOString(), success: eventType === "done" }),
            liveVisuals: current.liveVisuals,
            liveCompletion: normalizeLiveCompletion(event.liveCompletion) ?? current.liveCompletion,
            liveContextBoundaries: current.liveContextBoundaries,
            contextSummary: current.contextSummary,
            runNotice: normalizeRunNotice(event.runNotice),
            historyEpoch: current.historyEpoch + 1,
            elicitationCancellation: current.elicitationCancellation
              ?? (canceledElicitation
                ? {
                    requestId: canceledElicitation.requestId,
                    question: canceledElicitation.message,
                    detail: eventType === "error"
                      ? optionalString(event.message) ?? "The request was canceled because the session failed."
                      : "The request was canceled because the session ended.",
                    ...(optionalString(event.timestamp) ? { timestamp: optionalString(event.timestamp) } : {}),
                  }
                : null),
            hadVisibleOutput: current.hadVisibleOutput,
            activeTurnId: getEventTurnId(event) ?? current.activeTurnId,
            activeTurnInstanceId: getEventTurnInstanceId(event) ?? current.activeTurnInstanceId,
          });
        });
        report("stream.terminal", { terminalType: eventType, source: "event" });
        // Haptics for done and error only: a stop was felt on its button; a shutdown isn't ours.
        if (eventType === "done") haptic("success");
        else if (eventType === "error") haptic("error");
        onSettledRef.current();
        if (eventType === "done") onTitleChangedRef.current();
      }
    };
  }, [closeStream]);

  useEffect(() => {
    sessionRef.current = sessionId;
    generationRef.current += 1;
    closeStream();
    lastRunIdRef.current = undefined;
    setStreamState(createState("idle"));
    return closeStream;
  }, [closeStream, sessionId]);

  const { mutateAsync: sendMessageRequest } = useMutation({
    mutationKey: queryKeys.sessionSend(sessionId),
    mutationFn: async ([prompt, attachments, mode, clientMessageId, resendOf]: SendMessageArgs) => {
      if (!sessionId) return;
      const startedFromIdle = streamStateRef.current.streamStatus === "idle";
      if (startedFromIdle) {
        setStreamState((current) => createState("sending", {
          contextSummary: current.contextSummary,
          historyEpoch: current.historyEpoch,
          pendingUserMessages: keepUndeliveredMessages(current.pendingUserMessages),
          pendingOrigin: "message",
          runMode: mode ?? current.runMode,
        }));
      }
      try {
        const response = resendOf && clientMessageId
          ? await resendUnsentMessage(sessionId, resendOf, clientMessageId)
          : await sendChatMessage(sessionId, prompt, attachments, mode, { clientMessageId });
        if (
          response.mode === "steered" || response.mode === "queued"
          || response.mode === "command" || response.mode === "stopped"
        ) {
          if (startedFromIdle && sessionRef.current === sessionId) connectStream(sessionId, "reconnect");
          return response;
        }
        if (sessionRef.current === sessionId) {
          connectStream(sessionId, "message", mode);
        }
        return response;
      } catch (error) {
        if (startedFromIdle && sessionRef.current === sessionId) {
          setStreamState((current) => createState("idle", {
            contextSummary: current.contextSummary,
            historyEpoch: current.historyEpoch,
          }));
        }
        throw error;
      }
    },
    // Refresh the chat list without making the send wait for it.
    onSettled: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.sessions({ includeArchived: false }), exact: true,
      });
    },
  });
  const sendMessage = useCallback((...args: SendMessageArgs) => sendMessageRequest(args), [sendMessageRequest]);

  const { runId, isStreaming } = streamState;
  const abortSession = useCallback(async () => {
    if (!sessionId || !isStreaming) throw new Error("No run to stop.");
    if (!runId) {
      if (sessionRef.current === sessionId && !streamStateRef.current.runId) connectStream(sessionId, "reconnect");
      throw new Error("Connecting to the run. Try Stop again.");
    }
    const response = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}/abort`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId }),
    });
    if (response.status === 409) {
      if (sessionRef.current === sessionId && streamStateRef.current.runId === runId) {
        connectStream(sessionId, "reconnect");
      }
      throw new Error("That run ended. Check the chat before stopping again.");
    }
    if (!response.ok) throw new Error(`Stop failed (${response.status}). Check the chat.`);
  }, [sessionId, isStreaming, runId, connectStream]);

  const { mutateAsync: retryFailedRun } = useMutation({
    mutationKey: queryKeys.sessionSend(sessionId),
    mutationFn: async (runId: string) => {
      if (!sessionId) throw new Error("Open a saved chat before retrying.");
      const previous = streamStateRef.current;
      if (previous.isStreaming) throw new Error("This chat is already working.");
      const runMode = previous.runNotice?.kind === "interrupted" ? PERSISTENT_MODE : "interactive";
      setStreamState(createState("sending", {
        contextSummary: previous.contextSummary,
        historyEpoch: previous.historyEpoch,
        runNotice: previous.runNotice,
        pendingOrigin: "message",
        runMode,
      }));
      try {
        await retrySessionRun(sessionId, runId);
        if (sessionRef.current === sessionId) connectStream(sessionId, "message", runMode);
      } catch (error) {
        if (sessionRef.current === sessionId) {
          setStreamState((current) => createState("idle", {
            contextSummary: current.contextSummary,
            historyEpoch: current.historyEpoch,
            runNotice: previous.runNotice,
          }));
        }
        throw error;
      }
    },
    onSettled: () => {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.sessions({ includeArchived: false }), exact: true,
      });
    },
  });

  const restoreRunNotice = useCallback((sid: string, notice: RunNotice | undefined, observedEpoch: number) => {
    setStreamState((current) => {
      // A history response started before a new run ended must not replace its newer notice.
      if (sessionRef.current !== sid || current.isStreaming || current.historyEpoch !== observedEpoch) return current;
      return { ...current, runNotice: normalizeRunNotice(notice) };
    });
  }, []);

  const reconnect = useCallback((sid: string) => {
    connectStream(sid, "reconnect");
  }, [connectStream]);

  /** Skip if attached: a reconnect resets the overlay to sending and flickers mid-run. */
  const ensureConnected = useCallback((sid: string) => {
    const source = eventSourceRef.current;
    if (source && sessionRef.current === sid && source.readyState !== EventSource.CLOSED) return;
    connectStream(sid, "reconnect");
  }, [connectStream]);

  /** Drops a finished run's leftovers, which history cut back by an undo will never show. */
  const dropFinishedRunOutput = useCallback(() => {
    setStreamState((current) => current.isStreaming
      ? current
      : createState("idle", { contextSummary: current.contextSummary, historyEpoch: current.historyEpoch }));
  }, []);

  return { ...streamState, sendMessage, retryFailedRun, restoreRunNotice, abortSession, reconnect, ensureConnected, dropFinishedRunOutput };
}
