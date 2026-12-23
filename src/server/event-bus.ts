import { randomUUID } from "node:crypto";

// Event bus for session streaming: keeps the in-flight turn's snapshot and streams live events.

import type {
  NativeUserInputResponse,
  PendingUserInputRequestView,
  UserInputCancelReason,
  UserInputRequestId,
} from "./user-input-types.js";
import type {
  ElicitationAction,
  ElicitationCancelReason,
  ElicitationRequestId,
  PendingElicitationRequestView,
} from "./elicitation-types.js";
import type {
  PendingShellAuthRequestView,
  ShellAuthAction,
  ShellAuthCancelReason,
  ShellAuthRequestId,
} from "./shell-auth-types.js";
import type { SessionContextSummary } from "../shared/session-context.js";
import {
  advancePendingToolCompletion,
  getTranscriptCompletion,
  isRootTerminalEvent,
  type PendingToolCompletion,
  type TranscriptCompletion,
} from "./event-transform.js";
import type { AgentInstruction } from "../shared/subagent.js";
import {
  appendReasoningDelta,
  closeOpenReasoning,
  commitReasoning,
  completeReasoningBlock,
  keepCommittedReasoning,
  type LiveReasoningBlock,
} from "../shared/live-reasoning.js";
import { keepEndingTurnItems, keepToolsAtAgentTurnBoundary, keepToolsAtMainTurnBoundary } from "../shared/live-turn-retention.js";
import type { TerminalCompletion } from "../shared/terminal-completion.js";
import type { StartWorkAttachment } from "./session-attachment-routing.js";
import type { CustomAutopilotProgress, SendMode } from "../shared/send-mode.js";
import type { UnsentMessageState } from "../shared/unsent-message.js";
import { isValidImageDimensions } from "../shared/image-dimensions.js";
import { normalizeProviderRetryState, type ProviderRetryState, type RunNotice } from "../shared/session-stream.js";
export type { RunNotice, RunNoticeKind } from "../shared/session-stream.js";

export type {
  NativeUserInputRequest,
  NativeUserInputResponse,
  UserInputCancelReason,
  UserInputAnsweredStreamEvent,
  UserInputCanceledStreamEvent,
  PendingUserInputRequestView,
  UserInputAnswerEndpointPayload,
  UserInputChoice,
  UserInputRequestedStreamEvent,
  UserInputRequestId,
  UserInputSnapshotState,
  UserInputStreamEvent,
} from "./user-input-types.js";
export type {
  ElicitationAction,
  ElicitationCanceledStreamEvent,
  ElicitationMode,
  ElicitationRequestId,
  ElicitationResolvedStreamEvent,
  ElicitationResponseEndpointPayload,
  ElicitationSchema,
  ElicitationSchemaField,
  ElicitationSnapshotState,
  ElicitationStreamEvent,
  NativeElicitationRequest,
  NativeElicitationResult,
  PendingElicitationRequestView,
  SubmittedElicitationResponse,
} from "./elicitation-types.js";

export interface StreamEvent {
  type: string;
  content?: string;
  /** On a delta: this text replaces what has streamed, because the reply started over. */
  restart?: boolean;
  name?: string;
  message?: string;
  intent?: string;
  turnId?: string;
  turnInstanceId?: string;
  width?: number;
  height?: number;
  summary?: SessionContextSummary;
  [key: string]: unknown;
}

/** Includes recent completions; the client overlays them on the disk entry, never appends. */
export interface LiveTool {
  toolCallId: string;
  name: string;
  turnId?: string;
  turnInstanceId?: string;
  sourceEventId?: string;
  args?: unknown;
  startedAt?: string;
  progressText?: string;
  parentToolCallId?: string;
  isSubAgent?: boolean;
  agentInstructions?: AgentInstruction[];
  completedAt?: string;
  success?: boolean;
  result?: unknown;
}

/** A visual published this run, retired once its `artifactId` appears in disk history. */
export interface LiveVisual {
  artifactId: string;
  kind?: string;
  title?: string;
  displayName?: string;
  mimeType?: string;
  size?: number;
  width?: number;
  height?: number;
  url?: string;
  downloadUrl?: string;
  source?: string;
  caption?: string;
  altText?: string;
  timestamp?: string;
  turnId?: string;
  turnInstanceId?: string;
}

/** A context clear or compaction boundary emitted this run, retired once disk loads it. */
export interface LiveContextBoundary {
  id: string;
  kind: "cleared" | "compacted";
  messagesCleared?: number;
  tokensRemoved?: number;
  sourceEventId?: string;
  timestamp?: string;
  turnId?: string;
  turnInstanceId?: string;
}

/** A completion card for the current run, retired once its source event appears in disk history. */
export interface LiveCompletion {
  completion: TerminalCompletion;
  sourceEventId?: string;
  timestamp?: string;
  turnId?: string;
  turnInstanceId?: string;
}

/** Assistant text held until events.jsonl catches up; client drops it once sourceEventId loads. */
export interface LiveAssistantSegment {
  id: string;
  content: string;
  sourceEventId?: string;
  /** Bridge-made text with no events.jsonl copy: never handed to disk history, survives turns. */
  bridgeNative?: boolean;
  /** Emitted alongside non-interactive tool calls rather than as a standalone reply. */
  progressUpdate?: boolean;
  turnId?: string;
  turnInstanceId?: string;
  timestamp?: string;
}

/** Ephemeral run state only; the transcript comes from events.jsonl via /messages-fast. */
export interface BusSnapshot {
  type: "snapshot";
  runId: string;
  complete: boolean;
  /** Assistant text streamed since the last persisted assistant message. */
  streamingContent: string;
  liveAssistantSegments: LiveAssistantSegment[];
  /** Model thinking this turn; each block retires once its `sourceEventId` reaches disk history. */
  liveReasoning: LiveReasoningBlock[];
  /** Prompts accepted by the bridge; each clears once its `sourceEventId` reaches disk history. */
  pendingUserMessages: ProjectedUserMessage[];
  /** In-flight and recently-completed tool calls, keyed by `toolCallId`. */
  liveTools: LiveTool[];
  /** Each working sub-agent's [launch call, turn], so a reconnect splits turns correctly. */
  agentTurns: Array<[string, string]>;
  /** The main agent stopped; background agents or commands hold the run until its next turn. */
  mainAgentIdle: boolean;
  /** Visuals published this run that disk history may not have surfaced yet. */
  liveVisuals: LiveVisual[];
  /** Context clear or compaction dividers emitted this run before disk history catches up. */
  liveContextBoundaries: LiveContextBoundary[];
  /** Completion card for this run, if one was produced. */
  liveCompletion?: LiveCompletion;
  /** True while main-agent runtime compaction is in flight during this run. */
  compacting?: boolean;
  compactionStartedAt?: string;
  intentText: string;
  turnId?: string;
  turnInstanceId?: string;
  contextSummary: SessionContextSummary | null;
  /** Pending native user input requests only; answered/canceled requests are omitted. */
  pendingUserInputs: PendingUserInputRequestView[];
  /** Pending native elicitation requests only; resolved/canceled requests are omitted. */
  pendingElicitations: PendingElicitationRequestView[];
  /** Shell commands waiting for a password or answer; resolved/canceled requests are omitted. */
  pendingShellAuths: PendingShellAuthRequestView[];
  runNotice?: RunNotice;
  providerRetry?: ProviderRetryState;
  /** The CLI mode this run is in, when Bridge knows it. */
  runMode?: SendMode;
  /** When a Custom Autopilot run started and how often Bridge has kept it going. */
  customAutopilot?: CustomAutopilotProgress;
  terminalType?: "done" | "error" | "aborted" | "shutdown";
  terminalTimestamp?: string;
  [key: string]: unknown;
}

/** Server-only terminal detail retained for abort fallback and terminal-overlay persistence. */
export interface BusTerminalState {
  runId: string;
  complete: boolean;
  terminalType?: "done" | "error" | "aborted" | "shutdown";
  terminalTimestamp?: string;
  terminalEventId?: string;
  terminalAssistantEventId?: string;
  finalContent?: string;
  errorMessage?: string;
  terminalCompletion?: TerminalCompletion;
  turnId?: string;
  turnInstanceId?: string;
  runNotice?: RunNotice;
}

/** A point-in-time listing of the interaction requests still awaiting a response. */
export interface PendingInteractionSnapshot {
  pendingUserInputs: PendingUserInputRequestView[];
  pendingElicitations: PendingElicitationRequestView[];
  pendingShellAuths: PendingShellAuthRequestView[];
}

export function emptyPendingInteractions(): PendingInteractionSnapshot {
  return { pendingUserInputs: [], pendingElicitations: [], pendingShellAuths: [] };
}

export interface ProjectedUserMessage {
  id: string;
  content: string;
  attachments?: StartWorkAttachment[];
  pending: boolean;
  /** The runtime's id for the message, from `session.send` and saved on its `user.message`. */
  messageId?: string;
  sourceEventId?: string;
  timestamp?: string;
  /** The run ended before the agent got it; the chat keeps it as not sent. */
  undelivered?: { state: UnsentMessageState; error?: string };
}

/** A saved `user.message` whose runtime message id no projected entry has claimed yet. */
interface SavedUserMessage {
  sourceEventId?: string;
  timestamp?: string;
}

/** Cap on saved user messages awaiting session.send; hidden and runtime turns are never claimed. */
const MAX_UNCLAIMED_SAVED_USER_MESSAGES = 32;


type Listener = (event: StreamEvent) => void;

const CLEANUP_DELAY = 5 * 60_000;
/** Recheck history this long after an agent starts or stops; the runtime may still be writing. */
const AGENT_CHANGE_RECHECK_MS = 1_000;

interface UserInputCanceledOptions {
  reason?: UserInputCancelReason;
  message?: string;
  timestamp?: string;
}

interface ElicitationCanceledOptions {
  reason?: ElicitationCancelReason;
  message?: string;
  timestamp?: string;
}

interface ShellAuthCanceledOptions {
  reason?: ShellAuthCancelReason;
  timestamp?: string;
}



export interface TerminalNoticeOptions {
  persistentInterrupted?: boolean;
  terminalType: "done" | "error" | "aborted" | "shutdown";
  runId?: string;
  terminalSourceEventId?: string;
  assistantSourceEventId?: string;
  content?: string;
  message?: string;
  timestamp?: string;
  terminalCompletion?: TerminalCompletion;
}

/** Only for what events.jsonl lacks; disk-backed replies and completion cards get no notice. */
export function createRunNotice(options: TerminalNoticeOptions): RunNotice | undefined {
  const timestamp = options.timestamp ? { timestamp: options.timestamp } : {};
  if (options.terminalType === "error") {
    return {
      kind: options.persistentInterrupted ? "interrupted" : "error",
      message: options.message || "Unknown session error",
      ...timestamp,
      ...(options.runId && (options.persistentInterrupted || options.terminalSourceEventId)
        ? { retryRunId: options.runId } : {}),
    };
  }
  if (options.terminalType === "aborted" || options.terminalType === "shutdown") {
    const kind = options.terminalType === "aborted" ? "stopped" : "interrupted";
    // With no persisted assistant message the stream has the only copy, so carry it on the notice.
    const unpersistedContent = options.assistantSourceEventId ? undefined : options.content;
    return {
      kind,
      ...(unpersistedContent ? { content: unpersistedContent } : {}),
      ...timestamp,
    };
  }
  // A `done` run with no SDK terminal event (a local slash command) has its output only here.
  if (options.terminalSourceEventId || options.terminalCompletion) return undefined;
  if (!options.content) return undefined;
  return { kind: "command", content: options.content, ...timestamp };
}

function getStreamTurnId(event: StreamEvent): string | undefined {
  return typeof event.turnId === "string" && event.turnId ? event.turnId : undefined;
}

function getStreamTurnInstanceId(event: StreamEvent): string | undefined {
  return typeof event.turnInstanceId === "string" && event.turnInstanceId
    ? event.turnInstanceId
    : undefined;
}

function isTerminalStreamEvent(event: StreamEvent): boolean {
  return event.type === "done"
    || event.type === "error"
    || event.type === "aborted"
    || event.type === "shutdown";
}

/** Events the SDK also writes to events.jsonl as visible entries; one means history advanced. */
function isCommittedHistoryEvent(event: StreamEvent): boolean {
  if (
    event.type === "tool_start"
    || event.type === "tool_done"
    || event.type === "visual_published"
    || event.type === "context_boundary"
  ) {
    return true;
  }
  if (event.type === "assistant_partial" || event.type === "reasoning_committed") {
    return typeof event.sourceEventId === "string";
  }
  return isTerminalStreamEvent(event);
}

function isTurnScopedStreamEvent(event: StreamEvent): boolean {
  return event.type === "delta"
    || event.type === "reasoning_delta"
    || event.type === "reasoning"
    || event.type === "reasoning_committed"
    || event.type === "intent"
    || event.type === "assistant_partial"
    || event.type === "tool_start"
    || event.type === "tool_update"
    || event.type === "tool_progress"
    || event.type === "tool_output"
    || event.type === "tool_done"
    || event.type === "done"
    || event.type === "aborted"
    || event.type === "shutdown"
    || event.type === "error";
}

function getToolCallId(event: StreamEvent): string {
  return typeof event.toolCallId === "string" ? event.toolCallId : "";
}

function isToolStreamEvent(event: StreamEvent): boolean {
  return event.type === "tool_start"
    || event.type === "tool_update"
    || event.type === "tool_progress"
    || event.type === "tool_output"
    || event.type === "tool_done";
}

function optionalTimestamp(event: StreamEvent): string | undefined {
  return typeof event.timestamp === "string" && event.timestamp ? event.timestamp : undefined;
}

function buildLiveTool(event: StreamEvent): LiveTool {
  const turnId = getStreamTurnId(event);
  const turnInstanceId = getStreamTurnInstanceId(event);
  return {
    toolCallId: getToolCallId(event),
    name: event.name ?? "unknown",
    ...(turnId ? { turnId } : {}),
    ...(turnInstanceId ? { turnInstanceId } : {}),
    ...(typeof event.sourceEventId === "string" ? { sourceEventId: event.sourceEventId } : {}),
    args: event.args,
    startedAt: event.timestamp as string | undefined,
    parentToolCallId: event.parentToolCallId as string | undefined,
    isSubAgent: event.isSubAgent as boolean | undefined,
    agentInstructions: event.agentInstructions as AgentInstruction[] | undefined,
  };
}

function mergeLiveTool(existing: LiveTool, patch: Partial<LiveTool>): LiveTool {
  const merged: LiveTool = {
    ...existing,
    name: patch.name ?? existing.name,
  };
  if (patch.turnId !== undefined) merged.turnId = patch.turnId;
  if (patch.turnInstanceId !== undefined) merged.turnInstanceId = patch.turnInstanceId;
  if (existing.sourceEventId === undefined && patch.sourceEventId !== undefined) {
    merged.sourceEventId = patch.sourceEventId;
  }
  if (patch.args !== undefined) merged.args = patch.args;
  if (patch.startedAt !== undefined) merged.startedAt = patch.startedAt;
  if (patch.progressText !== undefined) merged.progressText = patch.progressText;
  if (patch.parentToolCallId !== undefined) merged.parentToolCallId = patch.parentToolCallId;
  if (patch.isSubAgent !== undefined) merged.isSubAgent = patch.isSubAgent;
  if (patch.agentInstructions !== undefined) merged.agentInstructions = patch.agentInstructions;
  if (patch.completedAt !== undefined) merged.completedAt = patch.completedAt;
  if (patch.success !== undefined) merged.success = patch.success;
  if (patch.result !== undefined) merged.result = patch.result;
  return merged;
}


function upsertLiveTool(tools: LiveTool[], nextTool: LiveTool): LiveTool[] {
  const existingIndex = tools.findIndex((tool) => tool.toolCallId === nextTool.toolCallId);
  if (existingIndex < 0) return [...tools, nextTool];
  return tools.map((tool, index) => index === existingIndex ? mergeLiveTool(tool, nextTool) : tool);
}


function patchLiveTools(tools: LiveTool[], toolCallId: string, patch: Partial<LiveTool>): LiveTool[] {
  return tools.map((tool) => tool.toolCallId === toolCallId ? mergeLiveTool(tool, patch) : tool);
}


export class SessionEventBus {
  private listeners = new Set<Listener>();
  private _complete = false;
  private cleanupTimer: ReturnType<typeof setTimeout> | null = null;

  // Ephemeral run state only — committed transcript content comes from events.jsonl.
  private runId = randomUUID();
  private streamingContent = "";
  private userMessages: ProjectedUserMessage[] = [];
  /** The run ended before the agent got its message; that message says so, so add no notice. */
  private promptUndelivered = false;
  /** Saved user messages by runtime message id, until the entry they belong to is known. */
  private unclaimedSavedUserMessages = new Map<string, SavedUserMessage>();
  private liveAssistantSegments: LiveAssistantSegment[] = [];
  private liveReasoning: LiveReasoningBlock[] = [];
  private liveTools: LiveTool[] = [];
  /** The turn each working sub-agent is in, by the call that launched it. */
  private agentTurnInstanceIds = new Map<string, string>();
  private agentChangeTimer: ReturnType<typeof setTimeout> | null = null;
  /** The main agent has stopped while background work keeps the run open. */
  private mainAgentIdle = false;
  private liveVisuals: LiveVisual[] = [];
  private liveContextBoundaries: LiveContextBoundary[] = [];
  private liveCompletion?: LiveCompletion;
  private activeCompactionAttempts = new Set<string>();
  private unkeyedCompactions = 0;
  private compactionStartedAt?: string;
  private intentText = "";
  private providerRetry?: ProviderRetryState;
  private runNotice?: RunNotice;
  private runMode?: SendMode;
  private customAutopilot?: CustomAutopilotProgress;
  /** Not reset per turn: ask_user blocks inside its tool call while the run keeps streaming. */
  private pendingUserInputIndex = new Map<UserInputRequestId, PendingUserInputRequestView>();
  private pendingElicitationIndex = new Map<ElicitationRequestId, PendingElicitationRequestView>();
  /** Bridge holds these itself (shell-auth-requests.ts); this lists them for the stream. */
  private pendingShellAuthIndex = new Map<ShellAuthRequestId, PendingShellAuthRequestView>();
  /** Server-only: last assistant text observed this run, used for abort/shutdown fallback. */
  private lastAssistantSegment?: LiveAssistantSegment;
  private finalContent?: string;
  private terminalCompletion?: TerminalCompletion;
  /** From a hidden task_complete; put on the terminal event so abnormal ends keep the summary. */
  private pendingTerminalCompletion?: PendingToolCompletion;
  /** The latest completion an event put in the transcript, kept so the card hands off to disk. */
  private transcriptCompletion?: TranscriptCompletion;
  private errorMessage?: string;
  private terminalType?: "done" | "error" | "aborted" | "shutdown";
  private terminalTimestamp?: string;
  private terminalEventId?: string;
  private terminalAssistantEventId?: string;
  private mcpServers: unknown[] = [];
  private currentTurnId?: string;
  private terminalTurnId?: string;
  private currentTurnInstanceId?: string;
  private terminalTurnInstanceId?: string;
  private contextSummary: SessionContextSummary | null = null;

  constructor(
    private sessionId: string,
    private onCleanup?: (sessionId: string) => void,
  ) {}

  getIntentText(): string {
    return this.intentText;
  }

  isCompacting(): boolean {
    return this.activeCompactionAttempts.size > 0 || this.unkeyedCompactions > 0;
  }

  /** Clears abandoned compaction attempts when a run replaces its underlying session feed. */
  clearCompaction(): void {
    if (!this.isCompacting() && !this.compactionStartedAt) return;
    this.activeCompactionAttempts.clear();
    this.unkeyedCompactions = 0;
    this.compactionStartedAt = undefined;
    if (!this._complete) this.broadcast({ type: "compaction_state", compacting: false });
  }

  getRunMode(): SendMode | undefined {
    return this.runMode;
  }

  /** Records the CLI mode of the current run and tells connected clients when it changes. */
  setRunMode(mode: SendMode | undefined): void {
    if (this.runMode === mode) return;
    this.runMode = mode;
    if (mode) this.broadcast({ type: "run_mode", runMode: mode, runId: this.runId });
  }

  /** Records a Custom Autopilot run's progress for connected clients. */
  setCustomAutopilotProgress(progress: CustomAutopilotProgress | undefined): void {
    if (!progress && !this.customAutopilot) return;
    this.customAutopilot = progress;
    this.broadcast({ type: "custom_autopilot", ...(progress ? { customAutopilot: progress } : {}) });
  }

  getPendingTerminalCompletion(): TerminalCompletion | undefined {
    return this.pendingTerminalCompletion?.completion;
  }

  /** A rejected root completion consumes the fallback even when it produces no card. */
  observeTranscriptCompletion(event: unknown): TerminalCompletion | undefined {
    if (!isRootTerminalEvent(event)) return undefined;
    const recorded = getTranscriptCompletion(event, this.getPendingTerminalCompletion());
    this.pendingTerminalCompletion = undefined;
    if (recorded) this.transcriptCompletion = recorded;
    return recorded?.completion;
  }

  getLastAssistantSegment(): LiveAssistantSegment | undefined {
    return this.lastAssistantSegment ? { ...this.lastAssistantSegment } : undefined;
  }

  /** Streamed assistant text that has not yet been finalized into an assistant message. */
  getStreamingContent(): string {
    return this.streamingContent;
  }

  getTerminalState(): BusTerminalState {
    return {
      runId: this.runId,
      complete: this._complete,
      ...(this.terminalType ? { terminalType: this.terminalType } : {}),
      ...(this.terminalTimestamp ? { terminalTimestamp: this.terminalTimestamp } : {}),
      ...(this.terminalEventId ? { terminalEventId: this.terminalEventId } : {}),
      ...(this.terminalAssistantEventId
        ? { terminalAssistantEventId: this.terminalAssistantEventId }
        : {}),
      ...(this.finalContent ? { finalContent: this.finalContent } : {}),
      ...(this.errorMessage ? { errorMessage: this.errorMessage } : {}),
      ...(this.terminalCompletion ? { terminalCompletion: this.terminalCompletion } : {}),
      ...(this.currentTurnId ?? this.terminalTurnId
        ? { turnId: this.currentTurnId ?? this.terminalTurnId }
        : {}),
      ...(this.currentTurnInstanceId ?? this.terminalTurnInstanceId
        ? { turnInstanceId: this.currentTurnInstanceId ?? this.terminalTurnInstanceId }
        : {}),
      ...(this.runNotice ? { runNotice: { ...this.runNotice } } : {}),
    };
  }

  /** Subscribers refetch disk history instead of getting a duplicate live projection. */
  private advanceHistory(): void {
    this.broadcast({ type: "history_advanced" });
  }

  /** History changed outside a run (a not-sent message was resent or discarded). */
  announceHistoryChange(): void {
    this.advanceHistory();
  }

  /** Recheck shortly after: the runtime may still be writing the event the first time. */
  announceAgentChange(): void {
    this.advanceHistory();
    if (this.agentChangeTimer) return;
    this.agentChangeTimer = setTimeout(() => {
      this.agentChangeTimer = null;
      this.advanceHistory();
    }, AGENT_CHANGE_RECHECK_MS);
    this.agentChangeTimer.unref?.();
  }

  /** The sub-agent owning a tool event, by its launching call; undefined for the main agent. */
  private getOwningAgent(event: StreamEvent): string | undefined {
    if (!isToolStreamEvent(event)) return undefined;
    if (typeof event.parentToolCallId === "string" && event.parentToolCallId) return event.parentToolCallId;
    const toolCallId = getToolCallId(event);
    return toolCallId
      ? this.liveTools.find((tool) => tool.toolCallId === toolCallId)?.parentToolCallId
      : undefined;
  }

  /** Add a server-owned user entry before the SDK persists it. */
  setPendingPrompt(prompt: string, attachments?: StartWorkAttachment[], messageId?: string): string {
    const userMessage: ProjectedUserMessage = {
      id: messageId ?? randomUUID(),
      content: prompt,
      pending: true,
      ...(attachments?.length ? { attachments: structuredClone(attachments) } : {}),
    };
    this.userMessages = [...this.userMessages, userMessage];
    this.broadcast({ type: "user_message", userMessage: structuredClone(userMessage) });
    return userMessage.id;
  }

  /** Replaces the newest uncommitted prompt, keeping its live identity; returns the entry id. */
  replacePendingPrompt(prompt: string, attachments?: StartWorkAttachment[]): string {
    const index = this.findPendingPromptIndex(undefined, true);
    if (index < 0) return this.setPendingPrompt(prompt, attachments);
    const current = this.userMessages[index]!;
    const next: ProjectedUserMessage = {
      ...current,
      content: prompt,
      ...(attachments?.length
        ? { attachments: structuredClone(attachments) }
        : current.attachments
          ? { attachments: current.attachments }
          : {}),
    };
    this.userMessages = this.userMessages.map((entry, entryIndex) => entryIndex === index ? next : entry);
    this.broadcast({ type: "user_message_updated", userMessage: structuredClone(next) });
    return next.id;
  }

  /** Fallback when user.message has no id: commit the oldest pending prompt with the same text. */
  commitPendingPrompt(expectedPrompt?: string, sourceEventId?: string, timestamp?: string): void {
    const index = this.findPendingPromptIndex(expectedPrompt, false);
    if (index < 0) return;
    this.commitUserMessageAt(index, sourceEventId, timestamp);
  }

  /** Commits once both this id and its saved user.message are seen, in either order. */
  assignUserMessageId(entryId: string, messageId: string): void {
    const index = this.userMessages.findIndex((message) => message.id === entryId);
    if (index < 0) return;
    const current = this.userMessages[index]!;
    if (current.messageId === messageId) return;
    const next: ProjectedUserMessage = { ...current, messageId };
    this.userMessages = this.userMessages.map((entry, entryIndex) => entryIndex === index ? next : entry);
    const saved = this.unclaimedSavedUserMessages.get(messageId);
    if (saved) {
      this.commitUserMessageAt(index, saved.sourceEventId, saved.timestamp);
      return;
    }
    if (next.sourceEventId === undefined) {
      this.broadcast({ type: "user_message_updated", userMessage: structuredClone(next) });
    }
  }

  /** Commits the entry assigned this saved message id, or holds it until assignUserMessageId. */
  recordSavedUserMessage(messageId: string, sourceEventId?: string, timestamp?: string): void {
    const index = this.userMessages.findIndex((message) => message.messageId === messageId);
    if (index >= 0) {
      this.commitUserMessageAt(index, sourceEventId, timestamp);
      return;
    }
    this.unclaimedSavedUserMessages.delete(messageId);
    this.unclaimedSavedUserMessages.set(messageId, {
      ...(sourceEventId ? { sourceEventId } : {}),
      ...(timestamp ? { timestamp } : {}),
    });
    while (this.unclaimedSavedUserMessages.size > MAX_UNCLAIMED_SAVED_USER_MESSAGES) {
      const oldest = this.unclaimedSavedUserMessages.keys().next().value;
      if (oldest === undefined) break;
      this.unclaimedSavedUserMessages.delete(oldest);
    }
  }

  /** The live entry with this id (a browser message's clientMessageId), if this run shows one. */
  findUserMessage(entryId: string): ProjectedUserMessage | undefined {
    const message = this.userMessages.find((entry) => entry.id === entryId);
    return message ? structuredClone(message) : undefined;
  }

  /** The agent never got this prompt. Shown as not sent until the chat's history takes it over. */
  markPromptUndelivered(entryId: string, state: UnsentMessageState, error?: string): void {
    const index = this.userMessages.findIndex((message) => message.id === entryId);
    if (index < 0) return;
    const current = this.userMessages[index]!;
    if (current.sourceEventId !== undefined) return;
    const next: ProjectedUserMessage = {
      ...current,
      pending: false,
      undelivered: { state, ...(error ? { error } : {}) },
    };
    this.userMessages = this.userMessages.map((entry, entryIndex) => entryIndex === index ? next : entry);
    this.promptUndelivered = true;
    this.broadcast({ type: "user_message_updated", userMessage: structuredClone(next) });
  }

  /** Remove a projected prompt that was never saved, when its delivery fails. */
  discardPendingPrompt(entryId: string): void {
    const removed = this.userMessages.find((message) => message.id === entryId);
    if (!removed || removed.sourceEventId !== undefined) return;
    this.userMessages = this.userMessages.filter((message) => message !== removed);
    this.broadcast({ type: "user_message_discarded", id: removed.id });
  }

  private commitUserMessageAt(index: number, sourceEventId?: string, timestamp?: string): void {
    const current = this.userMessages[index]!;
    if (current.sourceEventId !== undefined) return;
    if (current.messageId) this.unclaimedSavedUserMessages.delete(current.messageId);
    // Saved after all (a send that was already on its way when the run stopped): it was delivered.
    const { undelivered: _undelivered, ...saved } = current;
    const next: ProjectedUserMessage = {
      ...saved,
      pending: false,
      ...(sourceEventId ? { sourceEventId } : {}),
      ...(timestamp ? { timestamp } : {}),
    };
    this.userMessages = this.userMessages.map((entry, entryIndex) => entryIndex === index ? next : entry);
    this.broadcast({
      type: "user_message_committed",
      id: next.id,
      pending: false,
      ...(next.messageId ? { messageId: next.messageId } : {}),
      sourceEventId,
      timestamp,
    });
    if (sourceEventId) this.advanceHistory();
  }

  setContextSummary(summary: SessionContextSummary | null): void {
    this.contextSummary = summary;
  }

  emitUserInputRequested(request: PendingUserInputRequestView, timestamp?: string): void {
    const requestedAt = request.requestedAt ?? timestamp;
    this.pendingUserInputIndex.set(request.requestId, {
      ...structuredClone(request),
      allowFreeform: request.allowFreeform ?? true,
      ...(requestedAt ? { requestedAt } : {}),
    });
    this.emit({
      type: "user_input_requested",
      ...request,
      allowFreeform: request.allowFreeform ?? true,
      requestedAt: request.requestedAt ?? timestamp,
      timestamp,
    });
  }

  emitUserInputAnswered(
    requestId: UserInputRequestId,
    response: NativeUserInputResponse,
    timestamp?: string,
  ): void {
    this.pendingUserInputIndex.delete(requestId);
    this.emit({
      type: "user_input_answered",
      requestId,
      ...response,
      timestamp,
    });
  }

  emitUserInputCanceled(requestId: UserInputRequestId, options: UserInputCanceledOptions = {}): void {
    this.pendingUserInputIndex.delete(requestId);
    this.emit({
      type: "user_input_canceled",
      requestId,
      reason: options.reason,
      message: options.message,
      timestamp: options.timestamp,
    });
  }

  emitElicitationRequested(request: PendingElicitationRequestView, timestamp?: string): void {
    const requestedAt = request.requestedAt ?? timestamp;
    this.pendingElicitationIndex.set(request.requestId, {
      ...structuredClone(request),
      ...(requestedAt ? { requestedAt } : {}),
    });
    this.emit({
      type: "elicitation_requested",
      ...structuredClone(request),
      requestedAt: request.requestedAt ?? timestamp,
      timestamp,
    });
  }

  emitElicitationResolved(
    requestId: ElicitationRequestId,
    action: ElicitationAction,
    timestamp?: string,
  ): void {
    this.pendingElicitationIndex.delete(requestId);
    this.emit({
      type: "elicitation_resolved",
      requestId,
      action,
      timestamp,
    });
  }

  emitElicitationCanceled(
    requestId: ElicitationRequestId,
    options: ElicitationCanceledOptions = {},
  ): void {
    this.pendingElicitationIndex.delete(requestId);
    this.emit({
      type: "elicitation_canceled",
      requestId,
      reason: options.reason,
      message: options.message,
      timestamp: options.timestamp,
    });
  }

  emitShellAuthRequested(request: PendingShellAuthRequestView, timestamp?: string): void {
    const requestedAt = request.requestedAt ?? timestamp;
    const view = { ...request, ...(requestedAt ? { requestedAt } : {}) };
    this.pendingShellAuthIndex.set(request.requestId, view);
    this.emit({ type: "shell_auth_requested", ...view, timestamp });
  }

  /** Takes the action alone: the answer never reaches the bus. */
  emitShellAuthResolved(requestId: ShellAuthRequestId, action: ShellAuthAction, timestamp?: string): void {
    this.pendingShellAuthIndex.delete(requestId);
    this.emit({ type: "shell_auth_resolved", requestId, action, timestamp });
  }

  emitShellAuthCanceled(requestId: ShellAuthRequestId, options: ShellAuthCanceledOptions = {}): void {
    this.pendingShellAuthIndex.delete(requestId);
    this.emit({
      type: "shell_auth_canceled",
      requestId,
      reason: options.reason,
      timestamp: options.timestamp,
    });
  }

  /** Pending prompts to re-show on reconnect; the runtime judges liveness but cannot list them. */
  getPendingInteractionIndex(): PendingInteractionSnapshot {
    return {
      pendingUserInputs: [...this.pendingUserInputIndex.values()]
        .map((request) => structuredClone(request)),
      pendingElicitations: [...this.pendingElicitationIndex.values()]
        .map((request) => structuredClone(request)),
      pendingShellAuths: [...this.pendingShellAuthIndex.values()]
        .map((request) => ({ ...request })),
    };
  }

  /** Drops every entry; take the ids to cancel first, as requests stay pending until answered. */
  clearPendingInteractionIndex(): void {
    this.pendingUserInputIndex.clear();
    this.pendingElicitationIndex.clear();
    this.pendingShellAuthIndex.clear();
  }

  emit(event: StreamEvent): void {
    if (event.type === "agent_turn") {
      // A sub-agent began a turn of its own. Only that agent's calls are affected.
      const agentToolCallId = typeof event.agentToolCallId === "string" ? event.agentToolCallId : "";
      const turnInstanceId = getStreamTurnInstanceId(event);
      if (!agentToolCallId || !turnInstanceId) return;
      this.liveTools = keepToolsAtAgentTurnBoundary(
        this.liveTools,
        agentToolCallId,
        this.agentTurnInstanceIds.get(agentToolCallId),
      );
      this.agentTurnInstanceIds.set(agentToolCallId, turnInstanceId);
      this.broadcast({ type: "agent_turn", agentToolCallId, turnInstanceId });
      return;
    }
    if (event.type === "main_idle") {
      // The main agent has nothing left to do; whatever keeps the run open is background work.
      if (this.mainAgentIdle || this._complete) return;
      this.mainAgentIdle = true;
      this.broadcast({ type: "main_idle" });
      return;
    }
    if (event.type === "compaction_start") {
      if (this._complete) return;
      const attemptId = typeof event.attemptId === "string" && event.attemptId ? event.attemptId : undefined;
      if (!this.isCompacting()) {
        this.compactionStartedAt = optionalTimestamp(event) ?? new Date().toISOString();
      }
      if (attemptId) this.activeCompactionAttempts.add(attemptId);
      else this.unkeyedCompactions += 1;
      this.broadcast({
        type: "compaction_state",
        compacting: true,
        ...(this.compactionStartedAt ? { compactionStartedAt: this.compactionStartedAt } : {}),
      });
      return;
    }
    if (event.type === "compaction_complete") {
      if (this._complete) return;
      const attemptId = typeof event.attemptId === "string" && event.attemptId ? event.attemptId : undefined;
      if (attemptId) {
        this.activeCompactionAttempts.delete(attemptId);
      } else if (this.unkeyedCompactions > 0) {
        this.unkeyedCompactions -= 1;
      }
      const compacting = this.isCompacting();
      if (!compacting) this.compactionStartedAt = undefined;
      this.broadcast({
        type: "compaction_state",
        compacting,
        ...(compacting && this.compactionStartedAt ? { compactionStartedAt: this.compactionStartedAt } : {}),
      });
      return;
    }
    const owningAgent = this.getOwningAgent(event);
    if (event.type === "thinking") {
      const turnId = getStreamTurnId(event) ?? `turn-${randomUUID()}`;
      const turnInstanceId = getStreamTurnInstanceId(event) ?? `turn-instance-${randomUUID()}`;
      this.startTurn();
      this.currentTurnId = turnId;
      this.currentTurnInstanceId = turnInstanceId;
      event = { ...event, turnId, turnInstanceId };
    } else if (owningAgent !== undefined) {
      // An agent's call belongs to the agent's turn, never to whichever turn the main agent is in.
      const { turnId: _turnId, turnInstanceId: _turnInstanceId, ...unstamped } = event;
      const agentTurnInstanceId = this.agentTurnInstanceIds.get(owningAgent);
      event = {
        ...unstamped,
        ...(agentTurnInstanceId ? { turnInstanceId: agentTurnInstanceId } : {}),
      } as StreamEvent;
    } else if (isTurnScopedStreamEvent(event)) {
      const turnId = getStreamTurnId(event) ?? this.currentTurnId;
      const turnInstanceId = getStreamTurnInstanceId(event) ?? this.currentTurnInstanceId;
      if (turnId || turnInstanceId) {
        event = {
          ...event,
          ...(turnId ? { turnId } : {}),
          ...(turnInstanceId ? { turnInstanceId } : {}),
        };
      }
    }
    if (isTerminalStreamEvent(event)) {
      this.finalizePendingUserMessages();
    }

    // Ephemeral state only; what lands in events.jsonl is announced via `history_advanced`.
    switch (event.type) {
      case "provider_retry":
        this.providerRetry = normalizeProviderRetryState(event.providerRetry);
        if (this.providerRetry) {
          this.streamingContent = "";
          this.liveReasoning = this.liveReasoning.filter((block) => Boolean(block.sourceEventId));
        }
        break;
      case "delta":
        this.streamingContent = (event.restart ? "" : this.streamingContent) + (event.content ?? "");
        // Visible text means the model has finished thinking for now.
        this.liveReasoning = closeOpenReasoning(this.liveReasoning, optionalTimestamp(event));
        break;
      case "reasoning_delta":
        this.liveReasoning = appendReasoningDelta(this.liveReasoning, {
          content: event.content ?? "",
          ...(typeof event.reasoningId === "string" ? { reasoningId: event.reasoningId } : {}),
          ...(optionalTimestamp(event) ? { timestamp: optionalTimestamp(event) } : {}),
          ...(this.currentTurnId ? { turnId: this.currentTurnId } : {}),
          ...(this.currentTurnInstanceId ? { turnInstanceId: this.currentTurnInstanceId } : {}),
        });
        break;
      case "reasoning": {
        const next = completeReasoningBlock(this.liveReasoning, {
          content: event.content ?? "",
          ...(typeof event.reasoningId === "string" ? { reasoningId: event.reasoningId } : {}),
          ...(optionalTimestamp(event) ? { timestamp: optionalTimestamp(event) } : {}),
          ...(this.currentTurnId ? { turnId: this.currentTurnId } : {}),
          ...(this.currentTurnInstanceId ? { turnInstanceId: this.currentTurnInstanceId } : {}),
        });
        // The complete block nearly always changes nothing; don't resend the text.
        if (next === this.liveReasoning) return;
        this.liveReasoning = next;
        break;
      }
      case "reasoning_committed":
        this.liveReasoning = commitReasoning(this.liveReasoning, {
          content: event.content ?? "",
          ...(typeof event.sourceEventId === "string" ? { sourceEventId: event.sourceEventId } : {}),
          ...(optionalTimestamp(event) ? { timestamp: optionalTimestamp(event) } : {}),
          ...(this.currentTurnId ? { turnId: this.currentTurnId } : {}),
          ...(this.currentTurnInstanceId ? { turnInstanceId: this.currentTurnInstanceId } : {}),
        });
        break;
      case "intent":
        this.intentText = event.intent ?? "";
        break;
      case "tool_start":
        {
          const tool = buildLiveTool(event);
          this.liveTools = upsertLiveTool(this.liveTools, tool);
          this.liveReasoning = closeOpenReasoning(this.liveReasoning, optionalTimestamp(event));
          this.pendingTerminalCompletion = advancePendingToolCompletion(event, this.pendingTerminalCompletion);
        }
        break;
      case "tool_update":
        // Update an active tool's metadata (e.g. subagent.started upgrading a "task" tool).
        {
          const toolCallId = getToolCallId(event);
          const patch: Partial<LiveTool> = {
            name: event.name,
            turnId: getStreamTurnId(event),
            turnInstanceId: getStreamTurnInstanceId(event),
            sourceEventId: typeof event.sourceEventId === "string" ? event.sourceEventId : undefined,
            args: event.args,
            parentToolCallId: event.parentToolCallId as string | undefined,
            isSubAgent: event.isSubAgent as boolean | undefined,
            agentInstructions: event.agentInstructions as AgentInstruction[] | undefined,
            completedAt: event.completedAt as string | undefined,
            success: event.success as boolean | undefined,
            result: event.result,
          };
          this.liveTools = this.liveTools.some((tool) => tool.toolCallId === toolCallId)
            ? patchLiveTools(this.liveTools, toolCallId, patch)
            : upsertLiveTool(this.liveTools, { ...buildLiveTool(event), ...patch });
        }
        break;
      case "tool_progress":
        this.liveTools = patchLiveTools(this.liveTools, getToolCallId(event), {
          name: event.name,
          turnId: getStreamTurnId(event),
          turnInstanceId: getStreamTurnInstanceId(event),
          args: event.args,
          progressText: event.message as string | undefined,
          parentToolCallId: event.parentToolCallId as string | undefined,
          isSubAgent: event.isSubAgent as boolean | undefined,
          agentInstructions: event.agentInstructions as AgentInstruction[] | undefined,
        });
        break;
      case "tool_output":
        this.liveTools = patchLiveTools(this.liveTools, getToolCallId(event), {
          name: event.name,
          turnId: getStreamTurnId(event),
          turnInstanceId: getStreamTurnInstanceId(event),
          args: event.args,
          progressText: event.content as string | undefined,
          parentToolCallId: event.parentToolCallId as string | undefined,
          isSubAgent: event.isSubAgent as boolean | undefined,
          agentInstructions: event.agentInstructions as AgentInstruction[] | undefined,
        });
        break;
      case "tool_done":
        {
          this.pendingTerminalCompletion = advancePendingToolCompletion(event, this.pendingTerminalCompletion);
          const toolCallId = getToolCallId(event);
          const patch: Partial<LiveTool> = {
            name: event.name,
            turnId: getStreamTurnId(event),
            turnInstanceId: getStreamTurnInstanceId(event),
            parentToolCallId: event.parentToolCallId as string | undefined,
            isSubAgent: event.isSubAgent as boolean | undefined,
            agentInstructions: event.agentInstructions as AgentInstruction[] | undefined,
            completedAt: (event.timestamp as string | undefined) ?? new Date().toISOString(),
            success: event.success as boolean | undefined,
            result: event.result,
          };
          this.liveTools = this.liveTools.some((tool) => tool.toolCallId === toolCallId)
            ? patchLiveTools(this.liveTools, toolCallId, patch)
            : upsertLiveTool(this.liveTools, { ...buildLiveTool(event), ...patch });
        }
        break;
      case "assistant_partial":
        {
          const eventContent = typeof event.content === "string" ? event.content : "";
          // Empty messages aren't saved; their id never hits disk, so the text would never retire.
          if (!eventContent && this.streamingContent) break;
          const content = eventContent || this.streamingContent;
          if (content) {
            const sourceEventId = typeof event.sourceEventId === "string"
              ? event.sourceEventId
              : undefined;
            const bridgeNative = event.bridgeNative === true;
            const progressUpdate = event.progressUpdate === true;
            const id = sourceEventId ?? `assistant-${randomUUID()}`;
            const prior = this.liveAssistantSegments[this.liveAssistantSegments.length - 1];
            if (!prior || prior.id !== id) {
              const segment: LiveAssistantSegment = {
                id,
                content,
                ...(sourceEventId ? { sourceEventId } : {}),
                ...(bridgeNative ? { bridgeNative: true } : {}),
                ...(progressUpdate ? { progressUpdate: true } : {}),
                ...(this.currentTurnId ? { turnId: this.currentTurnId } : {}),
                ...(this.currentTurnInstanceId
                  ? { turnInstanceId: this.currentTurnInstanceId }
                  : {}),
                ...(typeof event.timestamp === "string" ? { timestamp: event.timestamp } : {}),
              };
              this.liveAssistantSegments = [...this.liveAssistantSegments, segment];
              this.lastAssistantSegment = segment;
            }
          }
        }
        this.streamingContent = "";
        break;
      case "visual_published": {
        if (typeof event.artifactId !== "string") break;
        const visual: LiveVisual = {
          artifactId: event.artifactId,
          ...(typeof event.kind === "string" ? { kind: event.kind } : {}),
          ...(typeof event.title === "string" ? { title: event.title } : {}),
          ...(typeof event.displayName === "string" ? { displayName: event.displayName } : {}),
          ...(typeof event.mimeType === "string" ? { mimeType: event.mimeType } : {}),
          ...(typeof event.size === "number" ? { size: event.size } : {}),
          ...(isValidImageDimensions(event.width, event.height) ? { width: event.width, height: event.height } : {}),
          ...(typeof event.url === "string" ? { url: event.url } : {}),
          ...(typeof event.downloadUrl === "string" ? { downloadUrl: event.downloadUrl } : {}),
          ...(typeof event.source === "string" ? { source: event.source } : {}),
          ...(typeof event.caption === "string" ? { caption: event.caption } : {}),
          ...(typeof event.altText === "string" ? { altText: event.altText } : {}),
          ...(typeof event.timestamp === "string" ? { timestamp: event.timestamp } : {}),
          ...(this.currentTurnId ? { turnId: this.currentTurnId } : {}),
          ...(this.currentTurnInstanceId ? { turnInstanceId: this.currentTurnInstanceId } : {}),
        };
        this.liveVisuals = [
          ...this.liveVisuals.filter((candidate) => candidate.artifactId !== visual.artifactId),
          visual,
        ];
        break;
      }
      case "context_boundary": {
        const kind = event.kind === "cleared" || event.kind === "compacted" ? event.kind : undefined;
        if (!kind) break;
        const sourceEventId = typeof event.sourceEventId === "string" ? event.sourceEventId : undefined;
        const id = typeof event.id === "string" && event.id
          ? event.id
          : (sourceEventId ?? `live-boundary-${randomUUID()}`);
        const boundary: LiveContextBoundary = {
          id,
          kind,
          ...(typeof event.messagesCleared === "number" ? { messagesCleared: event.messagesCleared } : {}),
          ...(typeof event.tokensRemoved === "number" ? { tokensRemoved: event.tokensRemoved } : {}),
          ...(sourceEventId ? { sourceEventId } : {}),
          ...(typeof event.timestamp === "string" ? { timestamp: event.timestamp } : {}),
          ...(this.currentTurnId ? { turnId: this.currentTurnId } : {}),
          ...(this.currentTurnInstanceId ? { turnInstanceId: this.currentTurnInstanceId } : {}),
        };
        this.liveContextBoundaries = [
          ...this.liveContextBoundaries.filter((candidate) => candidate.id !== boundary.id),
          boundary,
        ];
        event = { ...event, id };
        break;
      }
      case "mcp_status":
        this.mcpServers = (event.servers as unknown[]) ?? [];
        break;
      case "context_update":
        this.contextSummary = event.summary ?? null;
        break;
    }

    if (isTerminalStreamEvent(event)) {
      const recorded = this.transcriptCompletion;
      // A pending call is newer than the recorded one: recording clears it.
      const resolved = (event.terminalCompletion as TerminalCompletion | undefined)
        ?? this.getPendingTerminalCompletion()
        ?? recorded?.completion;
      const identity = recorded && resolved === recorded.completion ? recorded : undefined;
      if (resolved && event.terminalCompletion !== resolved) {
        event = { ...event, terminalCompletion: resolved };
      }
      const terminalType = event.type as "done" | "error" | "aborted" | "shutdown";
      this.terminalTurnId = getStreamTurnId(event);
      this.terminalTurnInstanceId = getStreamTurnInstanceId(event);
      this.terminalType = terminalType;
      this.terminalTimestamp = event.timestamp as string | undefined;
      this.terminalEventId = typeof event.sourceEventId === "string" ? event.sourceEventId : undefined;
      this.terminalAssistantEventId = terminalType === "error"
        ? undefined
        : typeof event.assistantSourceEventId === "string"
          ? event.assistantSourceEventId
          : undefined;
      this.finalContent = terminalType === "error" ? undefined : event.content;
      this.errorMessage = terminalType === "error" ? event.message : undefined;
      this.terminalCompletion = resolved;
      this.pendingTerminalCompletion = undefined;
      this.transcriptCompletion = undefined;
      this._complete = true;
      this.cancelAgentChangeRecheck();
      this.streamingContent = "";
      this.intentText = "";
      this.activeCompactionAttempts.clear();
      this.unkeyedCompactions = 0;
      this.compactionStartedAt = undefined;
      this.providerRetry = undefined;
      // Thinking that never reached an assistant message has no disk copy and ends with the run.
      this.liveReasoning = keepCommittedReasoning(this.liveReasoning);
      // Open tools got no result; mark them finished so they don't show as running until reload.
      this.liveTools = this.liveTools.map((tool) => tool.completedAt
        ? tool
        : {
            ...tool,
            completedAt: this.terminalTimestamp ?? new Date().toISOString(),
            success: terminalType === "done",
          });
      if (resolved) {
        // Autopilot's run ends on the unpersisted session.idle, after session.task_complete.
        const sourceEventId = identity ? identity.sourceEventId : this.terminalEventId;
        const timestamp = identity?.timestamp ?? this.terminalTimestamp;
        this.liveCompletion = {
          completion: resolved,
          ...(sourceEventId ? { sourceEventId } : {}),
          ...(timestamp ? { timestamp } : {}),
          ...(this.terminalTurnId ? { turnId: this.terminalTurnId } : {}),
          ...(this.terminalTurnInstanceId ? { turnInstanceId: this.terminalTurnInstanceId } : {}),
        };
      }
      this.currentTurnId = undefined;
      this.currentTurnInstanceId = undefined;
      this.runNotice = this.promptUndelivered ? undefined : createRunNotice({
        terminalType,
        persistentInterrupted: event.persistentInterrupted === true,
        runId: this.runId,
        ...(this.terminalEventId ? { terminalSourceEventId: this.terminalEventId } : {}),
        ...(this.terminalAssistantEventId
          ? { assistantSourceEventId: this.terminalAssistantEventId }
          : {}),
        ...(this.finalContent ? { content: this.finalContent } : {}),
        ...(this.errorMessage ? { message: this.errorMessage } : {}),
        ...(this.terminalTimestamp ? { timestamp: this.terminalTimestamp } : {}),
        ...(this.terminalCompletion ? { terminalCompletion: this.terminalCompletion } : {}),
      });
      if (this.runNotice) event = { ...event, runNotice: { ...this.runNotice } };
      if (this.liveCompletion) event = { ...event, liveCompletion: { ...this.liveCompletion } };
      this.scheduleCleanup();
    }

    this.broadcast(event);
    if (isCommittedHistoryEvent(event)) this.advanceHistory();
  }

  private broadcast(event: StreamEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch { /* don't let one listener break others */ }
    }
  }

  getSnapshot(pendingInteractions?: PendingInteractionSnapshot): BusSnapshot {
    const turnId = this.currentTurnId ?? this.terminalTurnId;
    const turnInstanceId = this.currentTurnInstanceId ?? this.terminalTurnInstanceId;
    // A completed run has nothing in flight, so never replay the index past terminal.
    const pending = pendingInteractions
      ?? (this._complete
        ? emptyPendingInteractions()
        : this.getPendingInteractionIndex());
    return {
      type: "snapshot",
      runId: this.runId,
      complete: this._complete,
      streamingContent: this.streamingContent,
      liveAssistantSegments: this.liveAssistantSegments.map((segment) => ({ ...segment })),
      liveReasoning: this.liveReasoning.map((block) => ({ ...block })),
      pendingUserMessages: this.userMessages.map((message) => structuredClone(message)),
      liveTools: this.liveTools.map((tool) => ({ ...tool })),
      agentTurns: [...this.agentTurnInstanceIds],
      mainAgentIdle: this.mainAgentIdle && !this._complete,
      liveVisuals: this.liveVisuals.map((visual) => ({ ...visual })),
      liveContextBoundaries: this.liveContextBoundaries.map((boundary) => ({ ...boundary })),
      ...(this.liveCompletion ? { liveCompletion: { ...this.liveCompletion } } : {}),
      ...(this.isCompacting() && !this._complete
        ? {
            compacting: true,
            ...(this.compactionStartedAt ? { compactionStartedAt: this.compactionStartedAt } : {}),
          }
        : {}),
      intentText: this.intentText,
      mcpServers: [...this.mcpServers],
      contextSummary: this.contextSummary,
      pendingUserInputs: pending.pendingUserInputs.map((request) => structuredClone(request)),
      pendingElicitations: pending.pendingElicitations.map((request) => structuredClone(request)),
      pendingShellAuths: pending.pendingShellAuths.map((request) => ({ ...request })),
      ...(this.runNotice ? { runNotice: { ...this.runNotice } } : {}),
      ...(this.providerRetry ? { providerRetry: { ...this.providerRetry } } : {}),
      ...(this.runMode ? { runMode: this.runMode } : {}),
      ...(this.customAutopilot ? { customAutopilot: { ...this.customAutopilot } } : {}),
      ...(this.terminalType ? { terminalType: this.terminalType } : {}),
      ...(this.terminalTimestamp ? { terminalTimestamp: this.terminalTimestamp } : {}),
      ...(turnId ? { turnId } : {}),
      ...(turnInstanceId ? { turnInstanceId } : {}),
    };
  }

  // Send snapshot then subscribe for live events
  subscribe(listener: Listener): () => void {
    // Send current snapshot as a single catch-up event
    try {
      listener(this.getSnapshot());
    } catch { /* skip */ }

    // If already complete, no need to subscribe for live events
    if (this._complete) return () => {};

    this.listeners.add(listener);
    if (this.cleanupTimer) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = null;
    }

    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeWithSnapshot(listener: Listener): { snapshot: BusSnapshot; unsubscribe: () => void } {
    if (!this._complete) {
      this.listeners.add(listener);
      if (this.cleanupTimer) {
        clearTimeout(this.cleanupTimer);
        this.cleanupTimer = null;
      }
    }
    return {
      snapshot: this.getSnapshot(),
      unsubscribe: () => {
        this.listeners.delete(listener);
      },
    };
  }

  get complete(): boolean {
    return this._complete;
  }

  /** Reset ephemeral state for a new turn (defense-in-depth) */
  reset(): void {
    this.runId = randomUUID();
    this.runMode = undefined;
    this.customAutopilot = undefined;
    this.resetLiveTurnState();
    this.agentTurnInstanceIds.clear();
    this.cancelAgentChangeRecheck();
    this.clearPendingInteractionIndex();
    this.userMessages = [];
    this.promptUndelivered = false;
    this.unclaimedSavedUserMessages.clear();
    this.liveAssistantSegments = [];
    this.liveContextBoundaries = [];
    this.lastAssistantSegment = undefined;
    this.activeCompactionAttempts.clear();
    this.unkeyedCompactions = 0;
    this.compactionStartedAt = undefined;
  }

  private resetLiveTurnState(): void {
    this._complete = false;
    this.streamingContent = "";
    this.liveReasoning = [];
    this.liveTools = [];
    this.liveVisuals = [];
    this.liveCompletion = undefined;
    this.intentText = "";
    this.providerRetry = undefined;
    this.terminalType = undefined;
    this.terminalTimestamp = undefined;
    this.terminalEventId = undefined;
    this.terminalAssistantEventId = undefined;
    this.runNotice = undefined;
    this.finalContent = undefined;
    this.terminalCompletion = undefined;
    this.pendingTerminalCompletion = undefined;
    this.transcriptCompletion = undefined;
    this.errorMessage = undefined;
    this.currentTurnId = undefined;
    this.terminalTurnId = undefined;
    this.currentTurnInstanceId = undefined;
    this.terminalTurnInstanceId = undefined;
    // Also where a main-agent turn begins, which is what ends the wait.
    this.mainAgentIdle = false;
    this.cancelCleanup();
  }

  private startTurn(): void {
    // Keep the ending turn's disk-backed items one more turn: the client may still be reading.
    const endingTurnInstanceId = this.currentTurnInstanceId;
    const segments = this.liveAssistantSegments.filter((segment) => (
      segment.bridgeNative === true
      || (endingTurnInstanceId !== undefined
        && segment.turnInstanceId === endingTurnInstanceId
        && segment.sourceEventId !== undefined)
    ));
    // A boundary only speaks for the main agent's calls; a sub-agent's are kept by its own turns.
    const tools = keepToolsAtMainTurnBoundary(this.liveTools, endingTurnInstanceId);
    const visuals = keepEndingTurnItems(this.liveVisuals, endingTurnInstanceId);
    const reasoning = keepEndingTurnItems(
      this.liveReasoning,
      endingTurnInstanceId,
      (block) => Boolean(block.sourceEventId),
    );
    // A recorded completion belongs to the run, not the turn that recorded it.
    const transcriptCompletion = this.transcriptCompletion;
    this.resetLiveTurnState();
    this.transcriptCompletion = transcriptCompletion;
    this.liveAssistantSegments = segments;
    this.liveTools = tools;
    this.liveVisuals = visuals;
    this.liveReasoning = reasoning;
  }

  private findPendingPromptIndex(expectedPrompt: string | undefined, reverse: boolean): number {
    if (reverse) {
      for (let index = this.userMessages.length - 1; index >= 0; index -= 1) {
        const message = this.userMessages[index]!;
        if (message.pending && (expectedPrompt === undefined || message.content === expectedPrompt)) return index;
      }
      return -1;
    }
    return this.userMessages.findIndex((message) => (
      message.pending && (expectedPrompt === undefined || message.content === expectedPrompt)
    ));
  }

  private finalizePendingUserMessages(): void {
    this.userMessages = this.userMessages.map((message) => (
      message.pending ? { ...message, pending: false } : message
    ));
  }

  cancelCleanup(): void {
    if (this.cleanupTimer) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  private cancelAgentChangeRecheck(): void {
    if (this.agentChangeTimer) {
      clearTimeout(this.agentChangeTimer);
      this.agentChangeTimer = null;
    }
  }

  dispose(): void {
    this.cancelCleanup();
    this.cancelAgentChangeRecheck();
    this.clearPendingInteractionIndex();
    const event: StreamEvent = { type: "resync_required" };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch { /* don't let one listener break disposal */ }
    }
    this.listeners.clear();
    this.onCleanup?.(this.sessionId);
  }

  private scheduleCleanup(): void {
    this.cleanupTimer = setTimeout(() => {
      this.onCleanup?.(this.sessionId);
    }, CLEANUP_DELAY);
  }

}

// ── Factory ───────────────────────────────────────────────────────

export function createEventBusRegistry() {
  const eventBusMap = new Map<string, SessionEventBus>();

  function getOrCreateBus(sessionId: string): SessionEventBus {
    let bus = eventBusMap.get(sessionId);
    if (!bus || bus.complete) {
      if (bus) bus.cancelCleanup();
      bus = new SessionEventBus(sessionId, (id) => eventBusMap.delete(id));
      eventBusMap.set(sessionId, bus);
    }
    return bus;
  }

  function getBus(sessionId: string): SessionEventBus | undefined {
    return eventBusMap.get(sessionId);
  }

  function hasBus(sessionId: string): boolean {
    return eventBusMap.has(sessionId);
  }

  function deleteBus(sessionId: string): void {
    eventBusMap.get(sessionId)?.dispose();
    eventBusMap.delete(sessionId);
  }

  return { getOrCreateBus, getBus, hasBus, deleteBus };
}

export type EventBusRegistry = ReturnType<typeof createEventBusRegistry>;
