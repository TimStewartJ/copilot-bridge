import type { TaskStartersResponse } from "../shared/task-starters.js";
import type { TriggerDecisionResult, TriggerDecisionSpec } from "../shared/trigger-decision.js";
import type { TriggerDeliveryStatus, TriggerDeliveryView } from "../shared/trigger-delivery.js";
import type { ModelRoles, ModelRolesView } from "../shared/model-roles.js";
import type {
  ModelAbTestRejudgeProgress,
  ModelAbTestReport,
  ModelAbTestSettings,
  ModelComparisonSide,
  ModelComparisonView,
} from "../shared/model-ab-test.js";
import type { BestModels } from "../shared/best-models.js";
import type { ChatGradesFilters, ChatGradesRunStatus, ChatGradesView } from "../shared/chat-grades.js";
import { createTelemetryBatcher } from "./telemetry-batcher";
import type { ImageBudgetSettings } from "../shared/image-budget.js";
import { isValidImageDimensions, type ImageDimensions } from "../shared/image-dimensions.js";
import { seedImageDimensions } from "./lib/image-dimensions";
import { WEB_CLIENT_HEADER, WEB_CLIENT_HEADER_VALUE } from "../shared/web-client.js";
import type { DeployGuardSettings } from "../shared/deploy-guards.js";
import type {
  SessionModelMoveJob,
  SessionModelMoveRequest,
  SessionModelMoveRetry,
  SessionModelMoveState,
  SessionModelUsage,
  SessionModelUsageOptions,
} from "../shared/session-model-move.js";
import type { HelmBriefMode, UnifiedHelmSettings } from "../shared/helm-settings.js";
import type { SpeechCoverage, VoiceReviewReason } from "../shared/chat-mic.js";
import type { ChatTurnDetails } from "../shared/chat-turn-details.js";
import type { Coordination } from "../shared/coordination.js";
import { maxIsoTime } from "../shared/session-activity.js";
import { isRecord } from "../shared/is-record.js";
import { ConditionalGetCache, readEtagHeader } from "./conditional-get-cache";
import type { McpServerConfig } from "../mcp-config";
import type { CopilotPricingModelResolutionStatus } from "../shared/copilot-pricing.js";
import type { CopilotUsageRangeKey } from "../shared/copilot-usage-range.js";
import type { CopilotAccountsStatus } from "../shared/copilot-accounts.js";
export type { CopilotAccount, CopilotAccountsStatus } from "../shared/copilot-accounts.js";
import type {
  CopilotContextTier,
  CopilotModelContextMetadata,
} from "../shared/copilot-context.js";
import type { TerminalCompletion } from "../shared/terminal-completion.js";
import type { UnsentMessageState, UnsentMessageView } from "../shared/unsent-message.js";
import type { RunNotice } from "../shared/session-stream.js";
import type { ModelPresetSlot } from "../shared/model-presets.js";
import type { ResponseStyleSettings } from "../shared/response-style.js";
import type { DeferCheckpoint } from "../shared/defer-checkpoint.js";
import type {
  AuthenticatedServiceCheck,
  BrowserDiagnosticsResponse,
  BrowserProbeResponse,
  PublicBrowserResetResponse,
} from "../shared/browser-diagnostics.js";
import { BROWSER_LIVE_FILES_PATH, type BrowserLiveTicket, type BrowserSavedLogin } from "../shared/browser-live.js";
export type {
  AuthenticatedServiceCheck,
  BrowserBuildDiagnostics,
  BrowserBuildKind,
  BrowserDiagnosticsIssue,
  BrowserDiagnosticsResponse,
  BrowserDiagnosticsSummary,
  BrowserDiagnosticsTone,
  BrowserExecutableSource,
  BrowserLaunchDiagnostics,
  BrowserProbeResponse,
  PublicBrowserResetResponse,
} from "../shared/browser-diagnostics.js";
export type { BrowserHandoffView, BrowserLiveTicket, BrowserSavedLogin } from "../shared/browser-live.js";
import { encodeSendMode, type CustomAutopilot, type SendMode } from "../shared/send-mode.js";
import type { BridgeSearchRequest, BridgeSearchResponse } from "../shared/search.js";
import type { AgentInstruction } from "../shared/subagent.js";
import type {
  SessionAttachmentItem,
  SessionAttachmentKind,
  SessionAttachmentOrigin,
  SessionAttachmentSource,
  SessionAttachmentsResponse,
} from "../shared/session-attachments.js";
export type {
  SessionAttachmentItem,
  SessionAttachmentKind,
  SessionAttachmentOrigin,
  SessionAttachmentSource,
  SessionAttachmentsResponse,
} from "../shared/session-attachments.js";
import type { SessionContextResponse } from "../shared/session-context.js";
import type { ContextHygieneSettings } from "../shared/context-hygiene.js";
import type { SessionHistoryCoverage } from "../shared/session-stream.js";
import type {
  AgentCountsSource,
  AgentExecutionMode,
  AgentTaskStatus,
  BackgroundAgentsSummary,
  SessionAgentTask,
} from "../shared/session-agents.js";
import type { TranscriptAgent } from "../shared/transcript-agents.js";
import type { TaskGitStatusResponse, GitWorktreeHead } from "../server/git-worktree-status.js";
import type {
  NativeUserInputResponse as NativeUserInputResponseType,
  UserInputAnswerEndpointPayload as UserInputAnswerEndpointPayloadType,
  UserInputRequestId as UserInputRequestIdType,
} from "../server/user-input-types.js";
import type {
  ElicitationRequestId as ElicitationRequestIdType,
  ElicitationResponseEndpointPayload as ElicitationResponseEndpointPayloadType,
  SubmittedElicitationResponse as SubmittedElicitationResponseType,
} from "../server/elicitation-types.js";
import type {
  ShellAuthResponseEndpointPayload as ShellAuthResponseEndpointPayloadType,
  SubmittedShellAuthResponse as SubmittedShellAuthResponseType,
} from "../server/shell-auth-types.js";
import {
  isSessionForkJobTerminal,
  type SessionForkJob,
  type StartSessionForkResponse,
} from "../shared/session-fork.js";
import {
  isSessionResetJobTerminal,
  type ListSessionResetsResponse,
  type SessionResetJob,
  type SessionResetJobStatus,
  type SessionResetJobSummary,
  type SessionResetMode,
  type StartSessionResetResponse,
} from "../shared/session-reset.js";
import type { SessionHoldReason } from "../server/session-holds.js";
import type { ExternalSessionUseSnapshot } from "../shared/external-session-use.js";
import type { PlaybookFamily, PlaybookInfo, SessionPlaybookView, SkillKind } from "../shared/workflow-vocabulary.js";
import type { SkillPackConfig, SkillPackStatus } from "../shared/skill-packs.js";
import type { WorkMapData, WorkMapProgress } from "../shared/work-map.js";
export type { ExternalSessionUseSnapshot } from "../shared/external-session-use.js";
export type { SessionForkJob, SessionForkJobStatus, StartSessionForkResponse } from "../shared/session-fork.js";
export { isSessionResetJobTerminal };
export type {
  ListSessionResetsResponse,
  SessionResetJob,
  SessionResetJobStatus,
  SessionResetJobSummary,
  SessionResetMode,
  StartSessionResetResponse,
};
export type { SessionHoldReason };
export type { McpServerConfig };
export type { AgentInstruction } from "../shared/subagent.js";
export type {
  AgentCountsSource,
  AgentExecutionMode,
  AgentTaskStatus,
  BackgroundAgentsSummary,
  SessionAgentTask,
} from "../shared/session-agents.js";
export type { TranscriptAgent, TranscriptAgentStatus } from "../shared/transcript-agents.js";
export type {
  SessionContextCapabilities,
  SessionContextEvent,
  SessionContextResponse,
  SessionContextSummary,
  SessionContextTokenUsage,
  SessionContextTurn,
} from "../shared/session-context.js";
export type {
  NativeUserInputRequest,
  NativeUserInputResponse,
  PendingUserInputRequestView,
  UserInputAnswerEndpointPayload,
  UserInputChoice,
  UserInputRequestId,
  UserInputSnapshotState,
  UserInputStreamEvent,
} from "../server/user-input-types.js";
export type {
  ElicitationAction,
  ElicitationBooleanField,
  ElicitationEnumField,
  ElicitationFieldValue,
  ElicitationMode,
  ElicitationMultiSelectField,
  ElicitationNumberField,
  ElicitationRequestId,
  ElicitationResponseEndpointPayload,
  ElicitationSchema,
  ElicitationSchemaField,
  ElicitationTextField,
  ElicitationTitledEnumField,
  ElicitationSnapshotState,
  ElicitationStreamEvent,
  NativeElicitationRequest,
  NativeElicitationResult,
  PendingElicitationRequestView,
  SubmittedElicitationResponse,
} from "../server/elicitation-types.js";
export type {
  PendingShellAuthRequestView,
  ShellAuthInputKind,
  ShellAuthResponseEndpointPayload,
  SubmittedShellAuthResponse,
} from "../server/shell-auth-types.js";

export interface SessionWorkspaceOverride {
  cwd: string;
  updatedAt: string;
}

export interface SessionWorkspaceSummary {
  effectiveCwd?: string;
  taskCwd?: string;
  sessionOverride?: SessionWorkspaceOverride;
  overridesTaskWorkspace: boolean;
  warnings?: SessionWorkspaceWarning[];
}

export type SessionWorkspaceSource = "session_workspace" | "workspace_yaml" | "task" | "bridge_workspace" | "none";
export type SessionWorkspacePathState = "available" | "missing" | "unconfigured";
export type SessionWorkspaceWarningCode = "missing_workspace" | "missing_pinned_workspace" | "cleared_pinned_workspace";

export interface SessionWorkspaceWarning {
  code: SessionWorkspaceWarningCode;
  message: string;
}

export interface SessionWorkspaceWorktree {
  cwd: string;
  workspaceKind: "main" | "linked";
  head: GitWorktreeHead;
  selected: boolean;
}

export interface SessionWorkspaceDetails extends SessionWorkspaceSummary {
  sessionId: string;
  taskId?: string;
  source: SessionWorkspaceSource;
  pathState: SessionWorkspacePathState;
  warnings: SessionWorkspaceWarning[];
  availableWorktrees: SessionWorkspaceWorktree[];
  canResetToTask: boolean;
  runState: SessionRunState;
  gitStatus: TaskGitStatus;
}

/** Content-free indicator data for a chat's triggers. */
export interface TriggerSummary {
  count: number;
  runningCount: number;
  nextRunAt: string | null;
}

/** On firing: wake its chat (worker, message), start a chat/task, or wake Helm. */
export type TriggerThen = "worker" | "message" | "new_chat" | "new_task" | "helm";
export type TriggerStatus = "active" | "running" | "paused" | "completed" | "cancelled" | "expired" | "failed";
export type TriggerWhen =
  | { kind: "at"; at: string }
  | { kind: "every"; seconds: number }
  | { kind: "cron"; cron: string; timezone: string };
export type TriggerCheckFireOn = "change" | "exit_code";
export type TriggerCheckOutcome = "baseline" | "unchanged" | "changed" | "quiet" | "fired";

export interface TriggerCheckTestResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  outcome: TriggerCheckOutcome;
  wouldFire: boolean;
  stop?: boolean;
  durationMs: number;
}

export interface TriggerCheckSpec {
  /** Executable then arguments, run without a shell. */
  command: string[];
  cwd?: string;
  timeoutSeconds: number;
  fireOn: TriggerCheckFireOn;
  fireOnFirstRun?: boolean;
}

export interface TriggerView {
  id: string;
  name?: string;
  prompt: string;
  then: TriggerThen;
  sessionId?: string;
  taskId?: string;
  when: TriggerWhen;
  whenLabel: string;
  check?: TriggerCheckSpec;
  decision?: TriggerDecisionSpec;
  lastCheck?: { outcome: TriggerCheckOutcome; at: string; exitCode?: number; actionPending?: boolean; decision?: TriggerDecisionResult };
  status: TriggerStatus;
  nextRunAt?: string;
  runNow: boolean;
  runCount: number;
  fireCount: number;
  maxRuns?: number;
  expiresAt?: string;
  attempts: number;
  lastError?: string;
  lastRunAt?: string;
  lastFiredAt?: string;
  lastSessionId?: string;
  lastTaskId?: string;
  title?: string;
  modelTier?: ModelPresetSlot;
  playbook?: string;
  keepChats?: number;
  /** Private JSON state a worker hands to its next occurrence. */
  checkpoint?: DeferCheckpoint;
  createdAt: string;
  updatedAt: string;
  canRun: boolean;
  canPause: boolean;
  canResume: boolean;
  canCancel: boolean;
  /** Restart it, or (with failedDelivery) send its last undelivered result again. */
  canReactivate: boolean;
  failedDelivery?: boolean;
}

export type { TriggerDeliveryStatus, TriggerDeliveryView };

export interface TriggerWorkerRun {
  id: number;
  triggerId: string;
  action: "continue" | "notify" | "finish" | "return" | "expired" | "error";
  durationMs: number;
  completedAt: string;
  model?: string;
  reasoningEffort?: string;
  contextTier?: string;
  runCount?: number;
  error?: string;
  deliveryId?: string;
  deliveryStatus?: TriggerDeliveryStatus;
  deliveryError?: string;
  usageCaptured?: boolean;
  totalTokens?: number;
  meteredAiCredits?: number;
  estimatedAiCredits?: number;
}

export interface SessionTriggers {
  sessionId: string;
  triggers: TriggerView[];
  recentRuns: TriggerWorkerRun[];
  recentDeliveries: TriggerDeliveryView[];
}

export interface TaskTriggers {
  taskId: string;
  triggers: TriggerView[];
  recentRuns?: TriggerWorkerRun[];
}

export interface HelmTriggers {
  scope: "helm";
  triggers: TriggerView[];
  recentRuns: TriggerWorkerRun[];
}

/** Exactly one of delaySeconds, runAt, intervalSeconds or cron; timezone only with cron. */
export interface TriggerTimingInput {
  delaySeconds?: number;
  runAt?: string;
  intervalSeconds?: number;
  cron?: string;
  timezone?: string;
}

export interface TriggerCreateInput extends TriggerTimingInput {
  name?: string;
  prompt: string;
  then: TriggerThen;
  sessionId?: string;
  taskId?: string;
  title?: string;
  modelTier?: ModelPresetSlot;
  playbook?: string;
  keepChats?: number;
  check?: TriggerCheckSpec;
  decision?: TriggerDecisionSpec;
  maxRuns?: number;
  expiresAt?: string;
}

export interface TriggerUpdateInput extends TriggerTimingInput {
  name?: string;
  prompt?: string;
  title?: string;
  modelTier?: ModelPresetSlot | null;
  playbook?: string | null;
  keepChats?: number | null;
  /** null removes the check. */
  check?: TriggerCheckSpec | null;
  decision?: TriggerDecisionSpec | null;
  maxRuns?: number | null;
  expiresAt?: string | null;
  /** false pauses; true resumes a paused trigger or restarts a stopped one. */
  active?: boolean;
}

export interface Session {
  annexName?: string;
  sessionId: string;
  summary?: string;
  intentText?: string | null;
  startTime?: string;
  modifiedTime?: string;
  lastVisibleActivityAt?: string;
  lastAttentionAt?: string;
  lastActivityAt?: string;
  diskSizeBytes?: number;
  storageWarning?: SessionStorageWarning;
  eventLogSizeBytes?: number;
  runState?: SessionRunState;
  backgroundAgents?: BackgroundAgentsSummary;
  /** Set while the session is loaded and its runs use Autopilot. */
  agentMode?: "autopilot" | null;
  pendingUserInputCount?: number;
  needsUserInput?: boolean;
  hasPlan?: boolean;
  archived?: boolean;
  archivedAt?: string;
  linkedTaskIds?: string[];
  /** "schedule" means a trigger started the chat. */
  triggeredBy?: "user" | "schedule";
  triggerId?: string;
  triggerName?: string;
  triggerActive?: boolean;
  triggerSummary: TriggerSummary;
  context?: {
    cwd?: string;
    gitRoot?: string;
    branch?: string;
  };
  workspace?: SessionWorkspaceSummary;
  externallyInUse?: boolean;
  isOptimistic?: boolean;
  optimisticUntil?: number;
  /** Client only: intentText is this client's dictation placeholder, not an agent's intent. */
  voiceIntent?: boolean;
}

export type SessionRunState = "busy" | "stalled" | "idle";

/** Client-constructed optimistic sessions may omit runState; the server always sends it. */
export function getSessionRunState(session: Pick<Session, "runState">): SessionRunState {
  return session.runState ?? "idle";
}

export function isSessionActive(session: Pick<Session, "runState">): boolean {
  return getSessionRunState(session) !== "idle";
}


export function getSessionActivityTime(
  session: Pick<Session, "lastActivityAt" | "lastVisibleActivityAt" | "lastAttentionAt" | "modifiedTime" | "startTime">,
): string | undefined {
  return session.lastActivityAt
    ?? maxIsoTime(session.lastVisibleActivityAt, session.lastAttentionAt)
    ?? session.modifiedTime
    ?? session.startTime;
}

export function getSessionReadThroughActivityTime(
  session: Pick<Session, "lastAttentionAt"> | null | undefined,
  renderedReadThroughActivityAt?: string,
): string | undefined {
  return maxIsoTime(renderedReadThroughActivityAt, session?.lastAttentionAt);
}

export interface ToolCall {
  toolCallId: string;
  name: string;
  turnId?: string;
  turnInstanceId?: string;
  sourceEventId?: string;
  args?: ToolArgs;
  result?: string;
  /** Latest non-final progress or partial output surfaced while the tool is running */
  progressText?: string;
  success?: boolean;
  parentToolCallId?: string;
  /** Set on sub-agent pseudo-tool entries (the group header) */
  isSubAgent?: boolean;
  agentInstructions?: AgentInstruction[];
  /** Client-only: the launched agent; a background launch call returns at once. */
  agent?: TranscriptAgent;
  childToolCalls?: ToolCall[];
  /** ISO timestamp when the tool call started */
  startedAt?: string;
  /** ISO timestamp when the tool call completed */
  completedAt?: string;
}

export type ToolArgs =
  | string
  | number
  | boolean
  | null
  | ToolArgs[]
  | { [key: string]: ToolArgs };

export interface BlobAttachment {
  type: "blob";
  /** Base64-encoded content (no data-URI prefix) */
  data: string;
  mimeType: string;
  displayName?: string;
  width?: number;
  height?: number;
}

export interface UploadedAttachment {
  type: "uploaded";
  displayName: string;
  mimeType: string;
  size: number;
  width?: number;
  height?: number;
  /** Client-only: object URL for preview (not persisted) */
  previewUrl?: string;
}

/** A file attachment as recorded by the CLI in events.jsonl */
export interface FileRefAttachment {
  type: "file";
  path: string;
  displayName?: string;
  width?: number;
  height?: number;
}

export type Attachment = BlobAttachment | UploadedAttachment | FileRefAttachment;

export interface ChatMessageDelivery {
  failed: boolean;
  mode?: SendMode;
  error?: string;
  /** The server kept the message and sends it once the session is free. */
  queued?: boolean;
}

export interface ChatMessage {
  id?: string;
  turnId?: string;
  turnInstanceId?: string;
  sourceEventId?: string;
  /** Raw exclusive SDK event boundary for safe "fork from here" actions. */
  forkBoundaryEventId?: string;
  /** Raw user-message event that starts this turn and can be used to rewind history. */
  undoEventId?: string;
  /** User messages: the runtime's id for the saved message. */
  messageId?: string;
  /** User messages: the id the browser sent this message with, when the server recorded it. */
  clientMessageId?: string;
  role: "user" | "assistant";
  content: string;
  /** Emitted alongside non-interactive tool calls rather than as a standalone reply. */
  progressUpdate?: boolean;
  /** Model and usage for a completed assistant turn, when the event log has enough attribution. */
  model?: string;
  turnDetails?: ChatTurnDetails;
  timestamp?: string;
  toolCalls?: ToolCall[];
  attachments?: Attachment[];
  /** A user message sent with Autopilot. */
  agentMode?: "autopilot";
  /** Client-only state for optimistic messages awaiting server acceptance. */
  delivery?: ChatMessageDelivery;
  /** A user message the agent never got, kept in the chat as not sent. */
  unsent?: { state: UnsentMessageState; error?: string };
}

/** A tool call rendered as its own entry in the chronological chat list */
export interface ChatToolEntry {
  id?: string;
  type: "tool";
  turnId?: string;
  turnInstanceId?: string;
  sourceEventId?: string;
  toolCall: ToolCall;
}

/** A published visual artifact rendered as an inline card */
export interface VisualArtifact {
  artifactId: string;
  kind: "image" | "mermaid" | "vega-lite" | "html";
  title: string;
  displayName: string;
  mimeType: string;
  size: number;
  /** URL for inline rendering (image/html) or source retrieval (mermaid/vega-lite/html) */
  url: string;
  downloadUrl: string;
  caption?: string;
  altText?: string;
  width?: number;
  height?: number;
  /** Optional live-stream source text; history replay fetches source from url. */
  source?: string;
}

/** A visual artifact entry in the chronological chat list */
export interface ChatVisualEntry {
  id?: string;
  type: "visual";
  turnId?: string;
  turnInstanceId?: string;
  sourceEventId?: string;
  visual: VisualArtifact;
  timestamp?: string;
}

/** A terminal completion summary rendered as a first-class transcript entry */
export interface ChatCompletionEntry {
  id?: string;
  type: "completion";
  turnId?: string;
  turnInstanceId?: string;
  sourceEventId?: string;
  content: string;
  timestamp?: string;
  completion: TerminalCompletion;
}

/** A turn the Copilot CLI started on its own to keep an autopilot run going. */
export interface ChatContinuationEntry {
  id?: string;
  type: "continuation";
  turnId?: string;
  turnInstanceId?: string;
  sourceEventId?: string;
  timestamp?: string;
}

/** A boundary where the model's context was cleared or compacted while history remained visible. */
export interface ChatContextBoundary {
  kind: "cleared" | "compacted";
  messagesCleared?: number;
  tokensRemoved?: number;
}

export interface ChatContextBoundaryEntry {
  id: string;
  type: "context_boundary";
  sourceEventId?: string;
  timestamp?: string;
  contextBoundary: ChatContextBoundary;
}

/** An agent-injected skill context, rendered as a collapsed/labeled card */
export interface ChatSkillEntry {
  id?: string;
  type: "skill";
  turnId?: string;
  turnInstanceId?: string;
  sourceEventId?: string;
  skill: { id: string; label: string };
  content: string;
  timestamp?: string;
}

/** No own sourceEventId: live blocks match reasoning.messageEventId via their sourceEventId. */
export interface ChatReasoningEntry {
  id?: string;
  type: "reasoning";
  turnId?: string;
  turnInstanceId?: string;
  sourceEventId?: undefined;
  content: string;
  timestamp?: string;
  reasoning: {
    messageEventId?: string;
    /** When the model call began; absent when the turn started above the loaded window. */
    startedAt?: string;
    /** Client-only: set while a live block is still receiving text. */
    streaming?: boolean;
  };
}

export interface ChatCoordinationEntry {
  id: string;
  type: "coordination";
  turnId?: string;
  turnInstanceId?: string;
  sourceEventId?: string;
  timestamp?: string;
  role: "agent" | "automation";
  coordination: Coordination;
  content: string;
}

/** Union type for chronological chat rendering */
export type ChatEntry =
  | (ChatMessage & { type?: "message" })
  | ChatCoordinationEntry
  | ChatToolEntry
  | ChatVisualEntry
  | ChatCompletionEntry
  | ChatSkillEntry
  | ChatReasoningEntry
  | ChatContinuationEntry
  | ChatContextBoundaryEntry;

export type ProviderName = "ado" | "github" | "linear";

export interface WorkItemRef {
  id: string;
  provider: ProviderName;
}

export interface PRRef {
  repoId: string;
  repoName?: string;
  prId: number;
  provider: ProviderName;
}

export interface Task {
  id: string;
  title: string;
  kind: "task" | "ongoing";
  muted: boolean;
  deferred: boolean;
  status: "active" | "archived";
  groupId?: string;
  cwd?: string;
  /** Standing rules every agent session for this task follows. */
  instructions?: string;
  notes: string;
  doneWhen?: string;
  /** A playbook every chat of this task follows unless the chat picks its own. */
  playbook?: string;
  nextAction?: string;
  waitingOn?: string;
  nextTouchAt?: string;
  priority: number;
  order: number;
  createdAt: string;
  completedAt?: string;
  updatedAt: string;
  /** Linked sessions not archived; archived ones are only counted, page them from the task. */
  activeSessionIds: string[];
  /** Every linked session, archived ones included. */
  sessionCount: number;
  archivedSessionCount: number;
  /** Changes when a session is linked or unlinked; key task-scoped session queries on it. */
  sessionLinksRevision: string;
  workItems: WorkItemRef[];
  pullRequests: PRRef[];
  tags?: Tag[];
}

export type TaskCompletionAction = "complete-and-archive";

export interface TaskPatch {
  title?: Task["title"];
  kind?: Task["kind"];
  muted?: Task["muted"];
  deferred?: Task["deferred"];
  status?: Task["status"];
  notes?: Task["notes"];
  instructions?: string;
  priority?: Task["priority"];
  cwd?: Task["cwd"];
  groupId?: Task["groupId"];
  doneWhen?: Task["doneWhen"] | null;
  playbook?: string | null;
  nextAction?: Task["nextAction"] | null;
  waitingOn?: Task["waitingOn"] | null;
  nextTouchAt?: Task["nextTouchAt"] | null;
  completionAction?: TaskCompletionAction;
}

export interface TaskGroup {
  id: string;
  name: string;
  color: string;
  notes: string;
  order: number;
  collapsed: boolean;
  createdAt: string;
  updatedAt: string;
  tags?: Tag[];
}

// ── Tag types ─────────────────────────────────────────────────────

export interface Tag {
  id: string;
  name: string;
  color: string;
  instructions: string;
  order: number;
  createdAt: string;
  updatedAt: string;
}

export interface TagMcpServer {
  id: string;
  serverId: string;
  serverName: string;
  config: McpServerConfig;
}

export interface McpServer {
  id: string;
  name: string;
  config: McpServerConfig;
  enabledByDefault: boolean;
  enabledForHelm: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateMcpServerInput {
  name: string;
  config: McpServerConfig;
  enabledByDefault?: boolean;
  enabledForHelm?: boolean;
}

export type UpdateMcpServerInput = Partial<Pick<McpServer, "name" | "config" | "enabledByDefault" | "enabledForHelm">>;

// ── Checklist item types ──────────────────────────────────────────

export interface ChecklistItem {
  id: string;
  taskId: string | null;
  text: string;
  done: boolean;
  order: number;
  createdAt: string;
  completedAt?: string;
  deadline?: string; // YYYY-MM-DD
  stableKey?: string;
  sourceUrl?: string;
  originalTaskId?: string;
  originalTaskTitle?: string;
  orphanedAt?: string;
}

// ── Enriched types ────────────────────────────────────────────────

export interface EnrichedWorkItem {
  id: string;
  provider: ProviderName;
  title: string | null;
  state: string | null;
  type: string | null;
  assignedTo: string | null;
  areaPath: string | null;
  url: string;
}

export interface EnrichedPR {
  repoId: string;
  repoName: string | null;
  prId: number;
  provider: ProviderName;
  title: string | null;
  status: "active" | "completed" | "abandoned" | null;
  createdBy: string | null;
  reviewerCount: number;
  url: string;
}

export interface EnrichedTaskData {
  task: Task;
  workItems: EnrichedWorkItem[];
  pullRequests: EnrichedPR[];
}

export type WorkReferencePreview =
  | { kind: "workItem"; workItem: EnrichedWorkItem }
  | { kind: "pullRequest"; pullRequest: EnrichedPR };

export type {
  WorkMapContextWorkItem,
  WorkMapData,
  WorkMapProgress,
  WorkMapPullRequest,
  WorkMapRelation,
  WorkMapTask,
  WorkMapWorkItem,
} from "../shared/work-map.js";

export interface SessionStorageWarning {
  code: "missing" | "partial";
  message: string;
}

export interface TaskSessionStorageEntry {
  sessionId: string;
  diskSizeBytes: number;
  storageWarning?: SessionStorageWarning;
}

export interface TaskSessionStorage {
  taskId: string;
  totalDiskSizeBytes: number;
  sessions: TaskSessionStorageEntry[];
}

export type TaskGitStatus = TaskGitStatusResponse;

/** `waiting`: a restart is asked for and happens once the Bridge is idle. It blocks nothing. */
export type RestartStatusPhase = "idle" | "waiting" | "restarting";

export interface RestartStatus {
  pending: boolean;
  phase: RestartStatusPhase;
  requestedAt: string | null;
  /** What the restart is waiting for, as of this response. */
  waitingOn: { sessions: number; jobs: number; operations?: number; sessionIds: string[] };
  /** Changes when the server process does, which is how a finished restart shows. */
  serverInstanceId: string;
}

// Derive API base from Vite's BASE_URL — enables staging previews at /staging/<prefix>/
const API_BASE = (import.meta.env.BASE_URL || "/").replace(/\/+$/, "");
export { API_BASE };
const telemetryBatcher = createTelemetryBatcher({ apiBase: API_BASE });

export class ApiError extends Error {
  readonly details?: unknown;

  constructor(message: string, readonly status: number, details?: unknown) {
    super(message);
    this.name = "ApiError";
    if (details !== undefined) this.details = details;
  }
}

/** Raised when a draft attachment upload fails before `/api/chat` is sent. */
export class AttachmentUploadError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AttachmentUploadError";
  }
}

/** Rejects with an `ApiError` on any non-OK response, so a 4xx/5xx never counts as removed. */
async function requestDelete(path: string): Promise<void> {
  const res = await fetch(`${API_BASE}${path}`, { method: "DELETE" });
  if (res.ok) return;
  const err = await res.json().catch(() => ({ error: res.statusText }));
  const message = err && typeof err === "object" && "error" in err && typeof err.error === "string"
    ? err.error
    : res.statusText;
  const details = err && typeof err === "object" && "details" in err ? err.details : undefined;
  throw new ApiError(message || res.statusText, res.status, details);
}

export async function uploadFile(
  sessionId: string,
  file: File | Blob,
  filename?: string,
): Promise<UploadedAttachment> {
  const form = new FormData();
  form.append("sessionId", sessionId);
  if (filename !== undefined) {
    form.append("file", file, filename);
  } else {
    form.append("file", file);
  }
  const res = await fetch(`${API_BASE}/api/upload`, { method: "POST", body: form });
  if (!res.ok) {
    const err = await res.json().catch(() => null);
    const message = err && typeof err === "object" && "error" in err && typeof err.error === "string"
      ? err.error
      : res.statusText || "Upload failed";
    const details = err && typeof err === "object" && "details" in err ? err.details : undefined;
    throw new ApiError(message, res.status, details);
  }
  const data = await res.json() as Omit<UploadedAttachment, "type" | "previewUrl">;
  return {
    type: "uploaded",
    displayName: data.displayName,
    mimeType: data.mimeType,
    size: data.size,
    ...(isValidImageDimensions(data.width, data.height) ? { width: data.width, height: data.height } : {}),
  };
}

function base64ToBlob(data: string, mimeType: string): Blob {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType || "application/octet-stream" });
}

// Reuses successful uploads per session so retrying a failed message does not create duplicates.
const uploadedBlobCache = new WeakMap<BlobAttachment, Map<string, UploadedAttachment>>();

async function prepareChatAttachments(
  sessionId: string,
  attachments?: Attachment[],
): Promise<Attachment[] | undefined> {
  if (!attachments?.length) return undefined;

  const prepared: Attachment[] = [];
  for (const att of attachments) {
    if (att.type === "blob") {
      let bySession = uploadedBlobCache.get(att);
      const cached = bySession?.get(sessionId);
      if (cached) {
        prepared.push(cached);
        continue;
      }
      const blob = base64ToBlob(att.data, att.mimeType);
      let uploaded: UploadedAttachment;
      try {
        uploaded = await uploadFile(sessionId, blob, att.displayName || "attachment");
      } catch (error) {
        if (error instanceof ApiError) throw error;
        const message = error instanceof Error ? error.message : "Upload failed";
        throw new AttachmentUploadError(message, { cause: error });
      }
      if (!bySession) {
        bySession = new Map();
        uploadedBlobCache.set(att, bySession);
      }
      bySession.set(sessionId, uploaded);
      prepared.push(uploaded);
    } else if (att.type === "uploaded") {
      prepared.push({
        type: "uploaded",
        displayName: att.displayName,
        mimeType: att.mimeType,
        size: att.size,
      });
    } else {
      prepared.push(att);
    }
  }
  return prepared;
}

const conditionalGetCache = new ConditionalGetCache();

/** Test hook: drop remembered ETags so a fresh fetch never sends If-None-Match. */
export function resetConditionalGetCacheForTests(): void {
  conditionalGetCache.clear();
}

/** Marks a chat the user starts here as an ordinary one; see src/server/scratch-sessions.ts. */
const WEB_CLIENT_HEADERS = { [WEB_CLIENT_HEADER]: WEB_CLIENT_HEADER_VALUE };

async function apiFetch<T>(
  path: string,
  body?: unknown,
  options?: { signal?: AbortSignal; reportTelemetry?: boolean; method?: "POST" | "PATCH" | "PUT"; headers?: Record<string, string> },
): Promise<T> {
  const t0 = performance.now();
  const conditionalKey = body ? null : path;
  const revalidation = conditionalKey ? conditionalGetCache.prepare(conditionalKey) : undefined;
  const opts: RequestInit = body
    ? {
        method: options?.method ?? "POST",
        headers: { "Content-Type": "application/json", ...options?.headers },
        body: JSON.stringify(body),
        signal: options?.signal,
      }
    : {
        headers: revalidation?.headers ?? {},
        signal: options?.signal,
      };
  const res = await fetch(`${API_BASE}${path}`, opts);
  const notModified = revalidation?.reuseIfNotModified(res.status);
  if (!notModified && !res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    const errorMessage = err && typeof err === "object" && "error" in err && typeof err.error === "string"
      ? err.error
      : res.statusText;
    const details = err && typeof err === "object" && "details" in err ? err.details : undefined;
    throw new ApiError(errorMessage || res.statusText, res.status, details);
  }
  const result = notModified ? notModified.result : await res.json();
  if (conditionalKey && !notModified) {
    conditionalGetCache.remember(conditionalKey, readEtagHeader(res), result);
  }
  // Fire-and-forget client timing report (skip telemetry endpoint to avoid recursion)
  if (options?.reportTelemetry !== false && !path.startsWith("/api/telemetry")) {
    const duration = Math.round(performance.now() - t0);
    reportTiming(`api${path.replace(/\/api/, "")}`, duration, {
      ...(conditionalKey ? { metadata: { notModified: Boolean(notModified) } } : {}),
    }).catch(() => {});
  }
  return result as T;
}

// ── Client telemetry ──────────────────────────────────────────────

export function fetchHome(section: import("../shared/home").HomeSection = "overview", offset = 0, signal?: AbortSignal): Promise<import("../shared/home").HomeSnapshot> {
  return apiFetch(`/api/home?${new URLSearchParams({ section, offset: String(offset) })}`, undefined, { signal });
}
export function fetchTaskOverview(signal?: AbortSignal): Promise<import("../shared/task-overview").TaskOverview> {
  return apiFetch("/api/tasks/overview", undefined, { signal });
}
export function fetchHomeInput(input: import("../shared/home").HomeInputSummary, signal?: AbortSignal): Promise<import("../shared/home").HomeInput> {
  return apiFetch(`/api/home/inputs/${encodeURIComponent(input.sessionId)}/${input.kind}/${encodeURIComponent(input.requestId)}`, undefined, { signal });
}
export function fetchReviewFindings(signal?: AbortSignal): Promise<{ findings: import("../shared/home").HomeReviewFinding[] }> {
  return apiFetch("/api/home/review-findings", undefined, { signal });
}
export async function acknowledgeReviewFinding({ reportId, evidenceIndex }: import("../shared/home").HomeReviewFinding): Promise<void> {
  await apiFetch(`/api/home/review-findings/${encodeURIComponent(reportId)}/${evidenceIndex}/acknowledge`, {});
}
/** A chat where a trigger ran turns since the user last wrote in it. */
export interface UnattendedRun {
  sessionId: string;
  turnCount: number;
  firstAt: string;
  lastAt: string;
  /** "defer" for a chat trigger, "schedule" for a task trigger. */
  origins: Array<"defer" | "schedule">;
  taskId?: string;
  taskTitle?: string;
  title?: string;
}
export function fetchUnattendedRuns(signal?: AbortSignal): Promise<{ runs: UnattendedRun[] }> {
  return apiFetch("/api/unattended-runs", undefined, { signal });
}
export async function reviewUnattendedRun(sessionId: string): Promise<void> {
  await apiFetch(`/api/unattended-runs/${encodeURIComponent(sessionId)}/review`, {});
}
export function dismissUnattendedRun(sessionId: string): Promise<void> {
  return requestDelete(`/api/unattended-runs/${encodeURIComponent(sessionId)}`);
}
/** Fire-and-forget: report a client-side timing span to the server */
export async function reportTiming(
  name: string,
  duration: number,
  opts?: { sessionId?: string; metadata?: Record<string, unknown> },
): Promise<void> {
  telemetryBatcher.enqueue({ name, duration, sessionId: opts?.sessionId, metadata: opts?.metadata });
}

export async function fetchRestartStatus(): Promise<RestartStatus> {
  return apiFetch<RestartStatus>("/api/restart-status");
}

export async function fetchSessions(includeArchived = false): Promise<Session[]> {
  const params = new URLSearchParams();
  if (includeArchived) params.set("includeArchived", "true");
  const qs = params.toString() ? `?${params}` : "";
  const data = await apiFetch<{ sessions: Session[] }>(`/api/sessions${qs}`);
  return data.sessions;
}

export async function lookupSession(id: string, signal: AbortSignal): Promise<Session[]> {
  const data = await apiFetch<{ sessions: Session[] }>(`/api/sessions/${encodeURIComponent(id)}/summary`, undefined, { signal });
  return data.sessions;
}

export interface TaskArchivedSessionsResponse {
  sessions: Session[];
  total: number;
  offset: number;
}

export async function fetchTaskArchivedSessions(
  taskId: string,
  opts: { limit?: number; offset?: number; signal?: AbortSignal } = {},
): Promise<TaskArchivedSessionsResponse> {
  const params = new URLSearchParams();
  if (opts.limit) params.set("limit", String(opts.limit));
  if (opts.offset) params.set("offset", String(opts.offset));
  const qs = params.toString();
  return apiFetch<TaskArchivedSessionsResponse>(
    `/api/tasks/${encodeURIComponent(taskId)}/archived-sessions${qs ? `?${qs}` : ""}`,
    undefined,
    { signal: opts.signal },
  );
}

export async function fetchExternalSessionUse(
  sessionIds: readonly string[],
  options?: { signal?: AbortSignal },
): Promise<ExternalSessionUseSnapshot> {
  const batchSize = 500;
  const snapshots: ExternalSessionUseSnapshot[] = [];
  for (let offset = 0; offset < sessionIds.length; offset += batchSize) {
    snapshots.push(await apiFetch<ExternalSessionUseSnapshot>("/api/sessions/external-use", {
      sessionIds: sessionIds.slice(offset, offset + batchSize),
    }, options));
  }
  if (snapshots.length === 0) {
    return { status: "available", inUse: [], checkedAt: new Date().toISOString() };
  }
  if (snapshots.some((snapshot) => snapshot.status === "unavailable")) {
    return { status: "unavailable", inUse: [], checkedAt: snapshots.at(-1)!.checkedAt };
  }
  if (snapshots.some((snapshot) => snapshot.status === "unsupported")) {
    return { status: "unsupported", inUse: [], checkedAt: snapshots.at(-1)!.checkedAt };
  }
  return {
    status: "available",
    inUse: [...new Set(snapshots.flatMap((snapshot) => snapshot.inUse))],
    checkedAt: snapshots.at(-1)!.checkedAt,
  };
}

export async function fetchTaskSessionStorage(
  taskId: string,
  options?: { signal?: AbortSignal },
): Promise<TaskSessionStorage> {
  return apiFetch<TaskSessionStorage>(
    `/api/tasks/${encodeURIComponent(taskId)}/session-storage`,
    undefined,
    options,
  );
}

export type TaskMomentumField = "nextAction" | "waitingOn" | "nextTouchAt" | "deferred" | "doneWhen";

export interface TaskMomentumChange {
  field: TaskMomentumField;
  before: string | boolean | null;
  after: string | boolean | null;
  beforeLength?: number;
  afterLength?: number;
}

export interface TaskMomentumEvent {
  id: number;
  taskId: string;
  at: string;
  source: "agent" | "user" | "system";
  sessionId?: string;
  scheduleId?: string;
  scheduleName?: string;
  changes: TaskMomentumChange[];
}

export async function fetchTaskMomentumEvents(
  taskId: string,
  options?: { signal?: AbortSignal; limit?: number },
): Promise<TaskMomentumEvent[]> {
  const limit = options?.limit ?? 20;
  const result = await apiFetch<{ events: TaskMomentumEvent[] }>(
    `/api/tasks/${encodeURIComponent(taskId)}/momentum-events?limit=${limit}`,
    undefined,
    { signal: options?.signal },
  );
  return result.events;
}

export interface TaskHistoryEntry {
  id: number;
  taskId: string;
  at: string;
  source: "agent" | "user" | "system";
  sessionId?: string;
  scheduleId?: string;
  scheduleName?: string;
  text: string;
}

export async function fetchTaskHistory(
  taskId: string,
  options?: { signal?: AbortSignal; limit?: number; before?: number },
): Promise<{ entries: TaskHistoryEntry[]; total: number }> {
  const limit = options?.limit ?? 50;
  const before = options?.before ? `&before=${options.before}` : "";
  return apiFetch<{ entries: TaskHistoryEntry[]; total: number }>(
    `/api/tasks/${encodeURIComponent(taskId)}/history?limit=${limit}${before}`,
    undefined,
    { signal: options?.signal },
  );
}

export async function addTaskHistoryEntry(taskId: string, text: string): Promise<TaskHistoryEntry> {
  const data = await apiFetch<{ entry: TaskHistoryEntry }>(`/api/tasks/${encodeURIComponent(taskId)}/history`, { text });
  return data.entry;
}

export async function deleteTaskHistoryEntry(taskId: string, entryId: number): Promise<void> {
  await requestDelete(`/api/tasks/${encodeURIComponent(taskId)}/history/${entryId}`);
}

export const getAnnex = () => apiFetch<import("../shared/annex").AnnexStatus>("/api/annex");
export const getAnnexSession = (id: string) => apiFetch<import("../shared/annex").AnnexDevice>(`/api/annex/session/${id}`);
export const inviteAnnex = () => apiFetch<{ code: string; expires: number; port: number }>("/api/annex/invite", {});
export const updateAnnex = (id: string, action: "approve" | "revoke") => apiFetch(`/api/annex/${id}/${action}`, action === "approve" ? { grant: "execution" } : {});

export interface CreateSessionOptions {
  worker?: string;
  /** false: no model comparison for this chat (Custom Autopilot runs past its time limit). */
  compare?: false;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  contextTier?: CopilotContextTier;
  /** A playbook id or "none" for the direct path; unset lets the agent choose. */
  playbook?: string;
}

export async function createSession(options: CreateSessionOptions = {}): Promise<string> {
  const data = await apiFetch<{ sessionId: string }>("/api/sessions", {
    ...(options.worker ? { worker: options.worker } : {}),
    ...(options.compare === false ? { compare: false } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    ...(options.contextTier ? { contextTier: options.contextTier } : {}),
    ...(options.playbook ? { playbook: options.playbook } : {}),
  }, { headers: WEB_CLIENT_HEADERS });
  return data.sessionId;
}

export async function patchSession(id: string, updates: { archived: boolean }): Promise<void> {
  const res = await fetch(`${API_BASE}/api/sessions/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updates),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
}

/** "starting": the browser's own guess for a chat it just created, until the server answers. */
export type SessionModelSource = "live" | "events" | "unknown" | "starting";
export type { CopilotContextTier };

export interface SessionModelState {
  model?: string;
  reasoningEffort?: string;
  contextTier?: CopilotContextTier;
  /** The chat's active playbook, when one is set. */
  playbook?: SessionPlaybookView;
  source: SessionModelSource;
}

export interface SessionModelSwitchConfirmation {
  targetModelDisplayName: string;
  currentTokens: number;
  targetLimit: number;
}

export type SessionModelCompactionDecision = "compact" | "cancel";

/** `confirmation_required`: too long for the target model; retry with a compaction decision. */
export type SessionModelSwitchResult =
  | {
      status?: "applied";
      model: string;
      reasoningEffort?: string;
      contextTier?: CopilotContextTier;
      modelId?: string;
    }
  | { status: "confirmation_required"; model: string; confirmation: SessionModelSwitchConfirmation }
  | { status: "cancelled"; model: string; warning?: string };

export type { PlaybookInfo, SessionPlaybookView, SkillPackConfig, SkillPackStatus };

export async function fetchPlaybooks(): Promise<PlaybookInfo[]> {
  const data = await apiFetch<{ playbooks: PlaybookInfo[] }>("/api/playbooks");
  return data.playbooks;
}

export async function fetchSessionPlaybook(sessionId: string): Promise<SessionPlaybookView | null> {
  const data = await apiFetch<{ playbook: SessionPlaybookView | null }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/playbook`,
  );
  return data.playbook;
}

/** Picks the chat's playbook ("none" for the direct path); null returns to the task's pin. */
export async function putSessionPlaybook(sessionId: string, playbook: string | null): Promise<SessionPlaybookView> {
  const res = await fetch(`${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}/playbook`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ playbook }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new ApiError(err.error || res.statusText, res.status);
  }
  const data = await res.json() as { playbook: SessionPlaybookView };
  return data.playbook;
}

/** Derive the current model / reasoning effort for a session on demand. */
export async function fetchSessionModelState(sessionId: string): Promise<SessionModelState> {
  return apiFetch<SessionModelState>(`/api/sessions/${sessionId}/model`);
}

/** Omit reasoningEffort to keep the current one; compactionDecision answers a confirmation. */
export async function patchSessionModel(
  sessionId: string,
  model: string,
  reasoningEffort?: string,
  contextTier?: CopilotContextTier,
  options?: { compactionDecision?: SessionModelCompactionDecision },
): Promise<SessionModelSwitchResult> {
  const res = await fetch(`${API_BASE}/api/sessions/${sessionId}/model`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(contextTier !== undefined ? { contextTier } : {}),
      ...(options?.compactionDecision ? { compactionDecision: options.compactionDecision } : {}),
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  return res.json();
}

export function fetchSessionModelUsage(options: SessionModelUsageOptions = {}): Promise<SessionModelUsage> {
  const query = new URLSearchParams();
  if (options.includeArchived) query.set("includeArchived", "true");
  if (options.refresh) query.set("refresh", "true");
  return apiFetch<SessionModelUsage>(
    `/api/session-model-move/models${query.size ? `?${query}` : ""}`,
    undefined,
    { reportTelemetry: false },
  );
}

/** The running move, or the last one since the server started. */
export function fetchSessionModelMove(): Promise<SessionModelMoveState> {
  return apiFetch<SessionModelMoveState>("/api/session-model-move", undefined, { reportTelemetry: false });
}

/** Starts a move or retries a subset of the last move. */
export async function startSessionModelMove(request: SessionModelMoveRequest | SessionModelMoveRetry): Promise<SessionModelMoveJob> {
  const result = await apiFetch<{ job: SessionModelMoveJob }>("/api/session-model-move", request);
  return result.job;
}

export function cancelSessionModelMove(jobId: string): Promise<SessionModelMoveState> {
  return apiFetch<SessionModelMoveState>("/api/session-model-move/cancel", { jobId });
}

export async function deleteSession(id: string): Promise<void> {
  const res = await fetch(`${API_BASE}/api/sessions/${id}`, { method: "DELETE" });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
}

/** Hides a message the agent never got. Resolves when it is gone, including when it already was. */
export async function discardUnsentMessage(sessionId: string, messageId: string): Promise<void> {
  const res = await fetch(
    `${API_BASE}/api/sessions/${encodeURIComponent(sessionId)}/unsent-messages/${encodeURIComponent(messageId)}`,
    { method: "DELETE" },
  );
  if (!res.ok && res.status !== 404) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new ApiError(err.error || res.statusText, res.status);
  }
}

/** Resends a message the agent never got as a new one (`clientMessageId`) at the chat's end. */
export function resendUnsentMessage(
  sessionId: string,
  messageId: string,
  clientMessageId: string,
): Promise<ChatMessageAcceptedResponse> {
  return apiFetch<ChatMessageAcceptedResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/unsent-messages/${encodeURIComponent(messageId)}/resend`,
    { clientMessageId },
  );
}

export type BatchAction = "archive" | "unarchive" | "delete" | "markRead";

export async function batchSessionAction(
  action: BatchAction,
  sessionIds: string[],
): Promise<{ ok: boolean; errors: Record<string, string> }> {
  return apiFetch<{ ok: boolean; errors: Record<string, string> }>("/api/sessions/batch", {
    action,
    sessionIds,
  });
}

export interface ForkSessionOptions {
  toEventId?: string;
  targetTaskId?: string | null;
  pinInMultiview?: boolean;
}

export interface SetSessionContextResponse {
  sessionId: string;
  taskId: string | null;
  taskTitle: string | null;
  cwd?: string;
  promotedFromHelm: boolean;
  deferredReload: boolean;
}

export type ResetSessionResponse =
  | {
      mode: "compact";
      sessionId: string;
      summary?: string;
      tokensRemoved?: number;
      messagesRemoved?: number;
    }
  | {
      mode: "fresh";
      previousSessionId: string;
      sessionId: string;
      taskId: string | null;
      handoffSummary?: string;
      triggersRemainOnPrevious: boolean;
    };

/** Atomically switch or clear a session's task context (and optional working directory). */
export async function setSessionContext(
  sessionId: string,
  body: { taskId: string | null; cwd?: string },
): Promise<SetSessionContextResponse> {
  return apiFetch<SetSessionContextResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/context`,
    body,
    { method: "PUT" },
  );
}

/** Queue context compaction or a fresh summary-handoff chat asynchronously (202 Accepted). */
export async function startSessionReset(
  sessionId: string,
  body: { mode: SessionResetMode; customInstructions?: string; carryForward?: boolean },
): Promise<StartSessionResetResponse> {
  return apiFetch<StartSessionResetResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/reset`,
    body,
  );
}

/** List active and recently finished reset jobs (metadata only) for hydration on load/reconnect. */
export async function listSessionResets(sessionId?: string): Promise<ListSessionResetsResponse> {
  const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
  return apiFetch<ListSessionResetsResponse>(`/api/session-resets${qs}`, undefined, { reportTelemetry: false });
}

/** Fetch full details for one reset job, including any generated summary text. */
export async function fetchSessionReset(jobId: string): Promise<SessionResetJob> {
  return apiFetch<SessionResetJob>(`/api/session-resets/${encodeURIComponent(jobId)}`, undefined, {
    reportTelemetry: false,
  });
}

export async function startSessionFork(
  id: string,
  opts?: ForkSessionOptions,
): Promise<StartSessionForkResponse> {
  const payload: ForkSessionOptions = {};
  if (opts?.toEventId !== undefined) payload.toEventId = opts.toEventId;
  if (opts?.targetTaskId !== undefined) payload.targetTaskId = opts.targetTaskId;
  if (opts?.pinInMultiview !== undefined) payload.pinInMultiview = opts.pinInMultiview;
  return apiFetch<StartSessionForkResponse>(
    `/api/sessions/${encodeURIComponent(id)}/fork`,
    payload,
  );
}

export async function fetchSessionFork(jobId: string): Promise<SessionForkJob> {
  return apiFetch<SessionForkJob>(
    `/api/session-forks/${encodeURIComponent(jobId)}`,
    undefined,
    { reportTelemetry: false },
  );
}

export async function waitForSessionFork(jobId: string, initialJob?: SessionForkJob): Promise<SessionForkJob> {
  let job = initialJob ?? await fetchSessionFork(jobId);
  while (!isSessionForkJobTerminal(job.status)) {
    await new Promise((resolve) => setTimeout(resolve, 750));
    try {
      job = await fetchSessionFork(jobId);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) throw error;
    }
  }
  return job;
}

export async function forkSession(id: string, opts?: ForkSessionOptions): Promise<string> {
  const accepted = await startSessionFork(id, opts);
  const completed = await waitForSessionFork(accepted.job.id, accepted.job);
  if (completed.status === "failed" || !completed.sessionId) {
    throw new Error(completed.error ?? "Session fork failed");
  }
  return completed.sessionId;
}

export interface UndoSessionTurnResult {
  eventsRemoved: number;
  lastVisibleActivityAt?: string;
}

export async function undoSessionTurn(
  sessionId: string,
  eventId: string,
): Promise<UndoSessionTurnResult> {
  return apiFetch<UndoSessionTurnResult>(
    `/api/sessions/${encodeURIComponent(sessionId)}/undo`,
    { eventId },
  );
}

export interface ChatMessageAcceptedResponse {
  status: "accepted";
  /** queued: sent when it can; hands-free: also answered aloud; stopped: kept as not sent. */
  mode?: "steered" | "queued" | "command" | "hands-free" | "stopped";
}

export function applyCustomAutopilot(sessionId: string, runId: string, mode: CustomAutopilot): Promise<{ runMode: CustomAutopilot }> {
  return apiFetch<{ runMode: CustomAutopilot }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/custom-autopilot`,
    { runId, mode },
  );
}

export function retrySessionRun(sessionId: string, runId: string): Promise<ChatMessageAcceptedResponse> {
  return apiFetch<ChatMessageAcceptedResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/retry`,
    { runId },
  );
}

export interface ChatMessageSendOptions {
  waitForDelivery?: boolean;
  clientMessageId?: string;
}

export interface SlashCommandInput {
  hint: string;
  required?: boolean;
  completion?: string;
  preserveMultilineInput?: boolean;
}

export interface SlashCommandInfo {
  name: string;
  aliases?: string[];
  description: string;
  kind: string;
  input?: SlashCommandInput;
  allowDuringAgentExecution: boolean;
  experimental?: boolean;
}

export interface SlashCommandListResponse {
  supported: boolean;
  commands: SlashCommandInfo[];
}

export async function sendChatMessage(
  sessionId: string,
  prompt: string,
  attachments?: Attachment[],
  mode?: SendMode,
  options?: ChatMessageSendOptions,
): Promise<ChatMessageAcceptedResponse> {
  const preparedAttachments = await prepareChatAttachments(sessionId, attachments);
  return apiFetch<ChatMessageAcceptedResponse>("/api/chat", {
    sessionId,
    prompt,
    ...(preparedAttachments?.length ? { attachments: preparedAttachments } : {}),
    ...(mode ? { mode } : {}),
    ...(options?.waitForDelivery ? { waitForDelivery: true } : {}),
    ...(options?.clientMessageId ? { clientMessageId: options.clientMessageId } : {}),
  });
}

export async function fetchSlashCommands(sessionId: string): Promise<SlashCommandListResponse> {
  return apiFetch<SlashCommandListResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/slash-commands`);
}

/** Fast message loading — reads from disk, no SDK resume needed */
export interface MessagesFastResponse {
  messages: ChatEntry[];
  imageDimensions?: Record<string, ImageDimensions>;
  /** Messages the agent never got, oldest first, wherever they sit in the chat. */
  unsentMessages?: UnsentMessageView[];
  /** Carry-forward summary waiting to attach to the first message of a fresh successor chat. */
  pendingHandoffSummary?: string;
  runState: SessionRunState;
  hold?: SessionHoldReason;
  runNotice?: RunNotice;
  total: number;
  hasMore: boolean;
  startOffset?: number;
  targetOffset?: number;
  endOffset?: number;
  hasNewer?: boolean;
  warm: boolean;
  lastVisibleActivityAt?: string;
  coverage: SessionHistoryCoverage;
  /** Every sub-agent the session ran; a step's `parentToolCallId` is an agent's `toolCallId`. */
  agents?: TranscriptAgent[];
}

export async function fetchMessagesFast(
  sessionId: string,
  opts?: { limit?: number; before?: number; after?: number; aroundEventId?: string },
): Promise<MessagesFastResponse> {
  const params = new URLSearchParams();
  if (opts?.limit != null) params.set("limit", String(opts.limit));
  if (opts?.before != null) params.set("before", String(opts.before));
  if (opts?.after != null) params.set("after", String(opts.after));
  if (opts?.aroundEventId) params.set("aroundEventId", opts.aroundEventId);
  const qs = params.toString();
  const res = await apiFetch<MessagesFastResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/messages-fast${qs ? `?${qs}` : ""}`,
  );
  seedImageDimensions(res.imageDimensions, res.messages);
  return res;
}

export async function searchBridge(
  request: BridgeSearchRequest,
  options?: { signal?: AbortSignal },
): Promise<BridgeSearchResponse> {
  const params = new URLSearchParams();
  params.set("q", request.q);
  if (request.scope) params.set("scope", request.scope);
  if (request.taskId) params.set("taskId", request.taskId);
  if (request.sessionId) params.set("sessionId", request.sessionId);
  if (request.kind) params.set("kind", request.kind);
  if (request.limit != null) params.set("limit", String(request.limit));
  if (request.offset != null) params.set("offset", String(request.offset));
  if (request.refreshOnly) params.set("refreshOnly", "true");
  if (request.after) params.set("after", request.after);
  if (request.before) params.set("before", request.before);
  return apiFetch<BridgeSearchResponse>(`/api/search?${params.toString()}`, undefined, options);
}

export async function fetchSessionContext(
  sessionId: string,
  options?: { signal?: AbortSignal },
): Promise<SessionContextResponse> {
  return apiFetch<SessionContextResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/context`,
    undefined,
    options,
  );
}

export interface SessionUsageMetrics {
  available: boolean;
  totalNanoAiu: number | null;
  aiCredits: number | null;
  costUsd: number | null;
  totalPremiumRequestCost: number | null;
  totalUserRequests: number | null;
  /** Model API calls across every model and agent in the session. */
  modelRequests?: number;
  /** Session-wide token totals summed over models; input includes cache reads and writes. */
  tokens?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    reasoningTokens: number;
  };
  apiDurationMs?: number;
  codeChanges?: { linesAdded: number; linesRemoved: number; filesModified: number };
  /** The runtime's current split of the context window, for a loaded session. */
  contextInfo?: {
    systemTokens: number;
    conversationTokens: number;
    toolDefinitionsTokens: number;
    mcpToolsTokens?: number;
    /** What each MCP server's loaded tool definitions cost, largest first. */
    mcpServerTools?: Array<{ serverName: string; tokens: number }>;
    totalTokens: number;
    limit?: number;
    promptTokenLimit?: number;
    compactionThreshold?: number;
    bufferTokens?: number;
  };
  /** ISO time the chat's context budget last changed size (a model switch, the Fusion limit). */
  budgetChangedAt?: string;
}

export async function fetchSessionUsageMetrics(
  sessionId: string,
  options?: { signal?: AbortSignal },
): Promise<SessionUsageMetrics> {
  return apiFetch<SessionUsageMetrics>(
    `/api/sessions/${encodeURIComponent(sessionId)}/usage-metrics`,
    undefined,
    options,
  );
}

/** Warm a session — triggers SDK resume, returns when ready */
export async function warmSession(sessionId: string): Promise<void> {
  await apiFetch<{ ready: boolean }>(`/api/sessions/${sessionId}/warm`, {});
}

export interface ReloadSessionResult {
  ready: boolean;
  servers: McpServerStatus[];
}

/** Force a cached session to re-resume with fresh config */
export async function reloadSession(sessionId: string): Promise<ReloadSessionResult> {
  return apiFetch<ReloadSessionResult>(`/api/sessions/${sessionId}/reload`, {});
}

// ── User Input API ─────────────────────────────────────────────────

export async function submitUserInputResponse(
  sessionId: string,
  requestId: UserInputRequestIdType,
  payload: UserInputAnswerEndpointPayloadType,
): Promise<NativeUserInputResponseType> {
  return apiFetch<NativeUserInputResponseType>(
    `/api/sessions/${encodeURIComponent(sessionId)}/user-input/${encodeURIComponent(requestId)}/respond`,
    payload,
  );
}

export async function submitElicitationResponse(
  sessionId: string,
  requestId: ElicitationRequestIdType,
  payload: ElicitationResponseEndpointPayloadType,
): Promise<SubmittedElicitationResponseType> {
  return apiFetch<SubmittedElicitationResponseType>(
    `/api/sessions/${encodeURIComponent(sessionId)}/elicitation/${encodeURIComponent(requestId)}/respond`,
    payload,
  );
}

export async function submitShellAuthResponse(
  sessionId: string,
  requestId: string,
  payload: ShellAuthResponseEndpointPayloadType,
): Promise<SubmittedShellAuthResponseType> {
  return apiFetch<SubmittedShellAuthResponseType>(
    `/api/sessions/${encodeURIComponent(sessionId)}/shell-auth/${encodeURIComponent(requestId)}/respond`,
    payload,
  );
}

function buildSessionWorkspaceQuery(taskId?: string): string {
  if (!taskId) return "";
  const params = new URLSearchParams();
  params.set("taskId", taskId);
  return `?${params.toString()}`;
}

async function parseApiResponse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  return res.json();
}

export async function fetchSessionWorkspace(
  sessionId: string,
  options?: { taskId?: string; signal?: AbortSignal },
): Promise<SessionWorkspaceDetails> {
  const qs = buildSessionWorkspaceQuery(options?.taskId);
  return apiFetch<SessionWorkspaceDetails>(`/api/sessions/${sessionId}/workspace${qs}`, undefined, { signal: options?.signal });
}

export async function setSessionWorkspacePath(
  sessionId: string,
  cwd: string,
  options?: { taskId?: string },
): Promise<SessionWorkspaceDetails> {
  const qs = buildSessionWorkspaceQuery(options?.taskId);
  const res = await fetch(`${API_BASE}/api/sessions/${sessionId}/workspace/path${qs}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd }),
  });
  return parseApiResponse<SessionWorkspaceDetails>(res);
}

export async function selectSessionWorkspace(
  sessionId: string,
  cwd: string,
  options?: { taskId?: string },
): Promise<SessionWorkspaceDetails> {
  const qs = buildSessionWorkspaceQuery(options?.taskId);
  const res = await fetch(`${API_BASE}/api/sessions/${sessionId}/workspace/worktree${qs}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd }),
  });
  return parseApiResponse<SessionWorkspaceDetails>(res);
}

export async function resetSessionWorkspace(
  sessionId: string,
  options?: { taskId?: string },
): Promise<SessionWorkspaceDetails> {
  const qs = buildSessionWorkspaceQuery(options?.taskId);
  const res = await fetch(`${API_BASE}/api/sessions/${sessionId}/workspace${qs}`, {
    method: "DELETE",
  });
  return parseApiResponse<SessionWorkspaceDetails>(res);
}

// ── Task API ──────────────────────────────────────────────────────

export async function fetchTasks(): Promise<Task[]> {
  const data = await apiFetch<{ tasks: Task[] }>("/api/tasks");
  return data.tasks;
}

export async function createTask(
  title: string,
  options: {
    groupId?: string;
    kind?: Task["kind"];
    workItem?: { workItemId: string; provider?: ProviderName };
    /** Links the new task to each of these work items. */
    workItems?: Array<{ workItemId: string; provider?: ProviderName }>;
  } = {},
): Promise<Task> {
  const data = await apiFetch<{ task: Task }>("/api/tasks", { title, ...options });
  return data.task;
}

export async function fetchTask(id: string): Promise<Task> {
  const data = await apiFetch<{ task: Task }>(`/api/tasks/${id}`);
  return data.task;
}

export async function fetchTaskGitStatus(
  id: string,
  options?: { signal?: AbortSignal; refresh?: boolean },
): Promise<TaskGitStatus> {
  const suffix = options?.refresh ? "?refresh=1" : "";
  return apiFetch<TaskGitStatus>(`/api/tasks/${id}/git-status${suffix}`, undefined, options);
}

export async function fetchTaskStarters(taskId: string, options?: { signal?: AbortSignal }): Promise<TaskStartersResponse> {
  return apiFetch<TaskStartersResponse>(`/api/tasks/${encodeURIComponent(taskId)}/starters`, undefined, options);
}

/** Asks Helm for new suggested chats for this task; the response says it is refreshing. */
export async function refreshTaskStarters(taskId: string): Promise<TaskStartersResponse> {
  return apiFetch<TaskStartersResponse>(`/api/tasks/${encodeURIComponent(taskId)}/starters/refresh`, {});
}

export async function markTaskStarterUsed(taskId: string, starterId: string): Promise<void> {
  await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}/starters/${encodeURIComponent(starterId)}/use`, {});
}

export async function dismissTaskStarter(taskId: string, starterId: string): Promise<void> {
  await requestDelete(`/api/tasks/${encodeURIComponent(taskId)}/starters/${encodeURIComponent(starterId)}`);
}

export async function patchTask(
  id: string,
  updates: TaskPatch,
): Promise<Task> {
  const res = await fetch(`${API_BASE}/api/tasks/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updates),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  const data = await res.json();
  return data.task;
}

/** Server-computed: the client's session list is filtered and lacks archived sessions. */
export interface TaskDeletionPreview {
  sessionCount: number;
  archivedCount: number;
  unarchivedCount: number;
  sharedSessionCount: number;
  busySessionIds: string[];
  triggerCount: number;
  fingerprint: string;
}

export type SessionDisposition = "archive" | "delete";

export interface TaskDeletionErrorBody {
  error?: string;
  message?: string;
  preview?: TaskDeletionPreview;
  sessionErrors?: Record<string, string>;
  deletedSessionIds?: string[];
}

export async function getTaskDeletionPreview(id: string): Promise<TaskDeletionPreview> {
  const data = await apiFetch<{ preview: TaskDeletionPreview }>(
    `/api/tasks/${encodeURIComponent(id)}/deletion-preview`,
  );
  return data.preview;
}

/** No sessionDisposition: 409 if sessions are linked; ifUntouched: also if edited or attached. */
export async function deleteTask(
  id: string,
  opts?: { sessionDisposition?: SessionDisposition; fingerprint?: string; ifUntouched?: boolean },
): Promise<void> {
  const params = new URLSearchParams();
  if (opts?.sessionDisposition) params.set("sessionDisposition", opts.sessionDisposition);
  if (opts?.fingerprint) params.set("fingerprint", opts.fingerprint);
  if (opts?.ifUntouched) params.set("ifUntouched", "true");
  const suffix = params.toString() ? `?${params}` : "";

  const res = await fetch(`${API_BASE}/api/tasks/${encodeURIComponent(id)}${suffix}`, {
    method: "DELETE",
  });
  if (res.ok) return;
  const body = await res.json().catch(() => null) as TaskDeletionErrorBody | null;
  const message = typeof body?.error === "string" ? body.error : res.statusText;
  throw new ApiError(message || res.statusText, res.status, body ?? undefined);
}

export async function reorderTasks(taskIds: string[]): Promise<Task[]> {
  const res = await fetch(`${API_BASE}/api/tasks/reorder`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ taskIds }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  const data = await res.json();
  return data.tasks;
}

export async function linkResource(
  taskId: string,
  resource: { type: "session"; sessionId: string } | { type: "workItem"; workItemId: string; provider?: ProviderName } | { type: "pr"; repoId: string; repoName?: string; prId: number; provider?: ProviderName },
): Promise<Task> {
  const data = await apiFetch<{ task: Task }>(`/api/tasks/${taskId}/link`, resource);
  return data.task;
}

export async function unlinkResource(
  taskId: string,
  resource: { type: "session"; sessionId: string } | { type: "workItem"; workItemId: string; provider?: ProviderName } | { type: "pr"; repoId: string; prId: number; provider?: ProviderName },
): Promise<Task> {
  const res = await fetch(`${API_BASE}/api/tasks/${taskId}/link`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(resource),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  const data = await res.json();
  return data.task;
}

export async function createTaskSession(
  taskId: string,
  options: CreateSessionOptions & { waitForCreation?: true } = {},
): Promise<string> {
  const data = await apiFetch<{ sessionId: string }>(
    `/api/tasks/${taskId}/session`,
    {
      ...(options.waitForCreation ? { waitForCreation: true } : {}),
      ...(options.worker ? { worker: options.worker } : {}),
      ...(options.compare === false ? { compare: false } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(options.contextTier ? { contextTier: options.contextTier } : {}),
      ...(options.playbook ? { playbook: options.playbook } : {}),
    },
    { headers: WEB_CLIENT_HEADERS },
  );
  return data.sessionId;
}

// ── Task pages ────────────────────────────────────────────────────

export interface TaskPageInfo {
  taskId: string;
  updatedAt: string;
  sessionId?: string;
  size: number;
}

export async function fetchTaskPage(taskId: string, options?: { signal?: AbortSignal }): Promise<TaskPageInfo | null> {
  const data = await apiFetch<{ page: TaskPageInfo | null }>(`/api/tasks/${encodeURIComponent(taskId)}/page`, undefined, { signal: options?.signal });
  return data.page;
}

export async function removeTaskPage(taskId: string): Promise<void> {
  await requestDelete(`/api/tasks/${encodeURIComponent(taskId)}/page`);
}

/** Where the page itself is served, sandboxed like any agent-written HTML. */
export function taskPageUrl(taskId: string): string {
  return `${API_BASE}/api/tasks/${encodeURIComponent(taskId)}/page.html`;
}

/** Starts a chat that proposes tidying the task's instructions and notes; returns its id. */
export async function startTaskTidy(taskId: string): Promise<{ sessionId: string; error?: string }> {
  return apiFetch<{ sessionId: string; error?: string }>(`/api/tasks/${encodeURIComponent(taskId)}/tidy`, {});
}

/** Starts a chat on the task that makes its page; resolves once the chat has its first message. */
export async function startTaskPageChat(taskId: string): Promise<{ sessionId: string; error?: string }> {
  return apiFetch<{ sessionId: string; error?: string }>(`/api/tasks/${encodeURIComponent(taskId)}/page/start`, {});
}

// ── Task Group API ────────────────────────────────────────────────

export async function fetchTaskGroups(): Promise<TaskGroup[]> {
  const data = await apiFetch<{ groups: TaskGroup[] }>("/api/task-groups");
  return data.groups;
}

export async function createTaskGroup(name: string, color?: string): Promise<TaskGroup> {
  const data = await apiFetch<{ group: TaskGroup }>("/api/task-groups", { name, color });
  return data.group;
}

export async function patchTaskGroup(
  id: string,
  updates: Partial<Pick<TaskGroup, "name" | "color" | "collapsed" | "notes">>,
): Promise<TaskGroup> {
  const res = await fetch(`${API_BASE}/api/task-groups/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updates),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  const data = await res.json();
  return data.group;
}

export async function deleteTaskGroup(id: string): Promise<void> {
  await requestDelete(`/api/task-groups/${id}`);
}

export async function reorderTaskGroups(groupIds: string[]): Promise<TaskGroup[]> {
  const res = await fetch(`${API_BASE}/api/task-groups/reorder`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ groupIds }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  const data = await res.json();
  return data.groups;
}

// ── MCP Server Registry API ───────────────────────────────────────

export async function fetchMcpServers(): Promise<McpServer[]> {
  const data = await apiFetch<{ servers: McpServer[] }>("/api/mcp-servers");
  return data.servers;
}

export async function createMcpServer(input: CreateMcpServerInput): Promise<McpServer> {
  const data = await apiFetch<{ server: McpServer }>("/api/mcp-servers", input);
  return data.server;
}

export async function updateMcpServer(id: string, updates: UpdateMcpServerInput): Promise<McpServer> {
  const res = await fetch(`${API_BASE}/api/mcp-servers/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updates),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  const data = await res.json();
  return data.server;
}

export async function deleteMcpServer(id: string): Promise<void> {
  const res = await fetch(`${API_BASE}/api/mcp-servers/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
}

// ── Skill API ─────────────────────────────────────────────────────

export type SkillSource = "home" | "pack" | "bundled";

export interface Skill {
  id: string;
  name: string;
  description: string;
  allowedTools: string[];
  source: SkillSource;
  packId?: string;
  packName?: string;
  skillsDir: string;
  lastModified: string | null;
  editable: boolean;
  /** Lower-precedence sources this skill hides, such as a customized bundled playbook. */
  overrides: SkillSource[];
  kind?: SkillKind;
  family?: PlaybookFamily;
  label?: string;
  evidence: string[];
  comparePrevious: boolean;
  roles: string[];
  extends: string[];
  useCount?: number;
  lastUsedAt?: string;
}

export interface SkillDetail extends Skill {
  body: string;
  raw: string;
}

export interface SkillHistoryCommit {
  hash: string;
  at: string;
  subject: string;
}

export interface SkillHistory {
  commits: SkillHistoryCommit[];
  /** False when the skill's folder is not a git repository. */
  tracked: boolean;
}

async function sendSkillJson<T>(path: string, method: "PUT" | "POST", body?: unknown): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new ApiError(err.error || res.statusText, res.status);
  }
  return res.json() as Promise<T>;
}

/** Saves a home skill's full SKILL.md; a 400 carries a readable validation sentence. */
export async function saveSkill(id: string, raw: string): Promise<SkillDetail> {
  const data = await sendSkillJson<{ skill: SkillDetail }>(`/api/skills/${encodeURIComponent(id)}`, "PUT", { raw });
  return data.skill;
}

/** Copies a bundled or pack skill into the home folder, where it overrides the original. */
export async function customizeSkill(id: string): Promise<SkillDetail> {
  const data = await sendSkillJson<{ skill: SkillDetail }>(`/api/skills/${encodeURIComponent(id)}/customize`, "POST");
  return data.skill;
}

export async function fetchSkillHistory(id: string): Promise<SkillHistory> {
  return apiFetch<SkillHistory>(`/api/skills/${encodeURIComponent(id)}/history`);
}

export async function fetchSkillPacks(): Promise<{ packs: SkillPackConfig[]; statuses: SkillPackStatus[] }> {
  return apiFetch<{ packs: SkillPackConfig[]; statuses: SkillPackStatus[] }>("/api/skill-packs");
}

export async function syncSkillPack(id: string): Promise<SkillPackStatus> {
  const data = await sendSkillJson<{ status: SkillPackStatus }>(`/api/skill-packs/${encodeURIComponent(id)}/sync`, "POST");
  return data.status;
}

export async function fetchSkills(): Promise<Skill[]> {
  const data = await apiFetch<{ skills: Skill[] }>("/api/skills");
  return data.skills;
}

export async function fetchSkill(id: string): Promise<SkillDetail> {
  const data = await apiFetch<{ skill: SkillDetail }>(`/api/skills/${encodeURIComponent(id)}`);
  return data.skill;
}

export async function deleteSkill(id: string): Promise<void> {
  const res = await fetch(`${API_BASE}/api/skills/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
}

// ── Tag API ───────────────────────────────────────────────────────

export async function fetchTags(): Promise<Tag[]> {
  const data = await apiFetch<{ tags: Tag[] }>("/api/tags");
  return data.tags;
}

export async function createTag(name: string, color?: string): Promise<Tag> {
  const data = await apiFetch<{ tag: Tag }>("/api/tags", { name, color });
  return data.tag;
}

export async function patchTag(
  id: string,
  updates: Partial<Pick<Tag, "name" | "color" | "instructions">>,
): Promise<Tag> {
  const res = await fetch(`${API_BASE}/api/tags/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updates),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  const data = await res.json();
  return data.tag;
}

export async function deleteTag(id: string): Promise<void> {
  await requestDelete(`/api/tags/${id}`);
}

export async function setTaskTags(taskId: string, tagIds: string[]): Promise<Tag[]> {
  const res = await fetch(`${API_BASE}/api/tasks/${taskId}/tags`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tagIds }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  const data = await res.json();
  return data.tags;
}

export async function setGroupTags(groupId: string, tagIds: string[]): Promise<Tag[]> {
  const res = await fetch(`${API_BASE}/api/task-groups/${groupId}/tags`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tagIds }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  const data = await res.json();
  return data.tags;
}

export async function fetchTagMcpServers(tagId: string): Promise<TagMcpServer[]> {
  const data = await apiFetch<{ servers: TagMcpServer[] }>(`/api/tags/${tagId}/mcp`);
  return data.servers;
}

export async function setTagMcpServerRefs(tagId: string, serverIds: string[]): Promise<TagMcpServer[]> {
  const res = await fetch(`${API_BASE}/api/tags/${tagId}/mcp-servers`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ serverIds }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  const data = await res.json();
  return data.servers;
}

export async function reorderTags(tagIds: string[]): Promise<Tag[]> {
  const res = await fetch(`${API_BASE}/api/tags/reorder`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tagIds }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  const data = await res.json();
  return data.tags;
}

export interface RelatedDoc {
  path: string;
  title: string;
  tags: string[];
  folder: string;
  modified: string;
}

export async function fetchRelatedDocs(tagIds: string[]): Promise<RelatedDoc[]> {
  if (tagIds.length === 0) return [];
  const data = await apiFetch<{ docs: RelatedDoc[] }>(`/api/tags/related-docs?tags=${tagIds.join(",")}`);
  return data.docs;
}

// ── Plan API ──────────────────────────────────────────────────────

export interface PlanData {
  content: string | null;
  lastModified: string | null;
}

export async function fetchPlan(sessionId: string): Promise<PlanData> {
  return apiFetch<PlanData>(`/api/sessions/${sessionId}/plan`);
}

export async function fetchSessionAttachments(
  sessionId: string,
  options?: { signal?: AbortSignal },
): Promise<SessionAttachmentsResponse> {
  return apiFetch<SessionAttachmentsResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/attachments`,
    undefined,
    options,
  );
}

// ── Enriched Task API ─────────────────────────────────────────────

export async function fetchEnrichedTask(id: string): Promise<EnrichedTaskData> {
  return apiFetch<EnrichedTaskData>(`/api/tasks/${id}/enriched`);
}

export async function fetchWorkReferencePreview(url: string): Promise<WorkReferencePreview> {
  return apiFetch<WorkReferencePreview>("/api/work-references/preview", { url });
}

// ── Read State API ────────────────────────────────────────────────

export async function fetchReadState(): Promise<Record<string, string>> {
  return apiFetch<Record<string, string>>("/api/read-state");
}

export interface MarkSessionReadOptions {
  readThroughActivityAt?: string;
}

function buildMarkReadBody(readThroughActivityAt?: string): MarkSessionReadOptions {
  return readThroughActivityAt ? { readThroughActivityAt } : {};
}

export async function markSessionRead(sessionId: string, options: MarkSessionReadOptions = {}): Promise<void> {
  await apiFetch<{ ok: boolean }>(
    `/api/read-state/${sessionId}`,
    buildMarkReadBody(options.readThroughActivityAt),
  );
}

export function markSessionReadOnPageHide(
  sessionId: string,
  options: {
    readThroughActivityAt?: string;
    navigator?: Pick<Navigator, "sendBeacon">;
    fetchFn?: typeof fetch;
  } = {},
): void {
  const endpoint = `${API_BASE}/api/read-state/${sessionId}`;
  const body = buildMarkReadBody(options.readThroughActivityAt);
  const hasBody = Object.keys(body).length > 0;
  const nav = options.navigator ?? (typeof navigator !== "undefined" ? navigator : undefined);
  if (nav?.sendBeacon) {
    if (!hasBody && nav.sendBeacon(endpoint)) return;
    if (hasBody) {
      const payload = new Blob([JSON.stringify(body)], { type: "application/json" });
      if (nav.sendBeacon(endpoint, payload)) return;
    }
  }

  const fetchFn = options.fetchFn ?? (typeof fetch !== "undefined" ? fetch.bind(globalThis) : undefined);
  if (!fetchFn) return;
  void fetchFn(endpoint, {
    method: "POST",
    keepalive: true,
    ...(hasBody ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  }).catch(() => {});
}

export async function markSessionUnread(sessionId: string): Promise<void> {
  await requestDelete(`/api/read-state/${sessionId}`);
}

// ── Dashboard API ─────────────────────────────────────────────────

export interface DashboardChecklistItem extends ChecklistItem {
  taskTitle: string | null;
  taskGroupColor: string | null;
  taskOrder: number;
  taskStatus: string | null;
  taskGroupId: string | null;
  taskGroupOrder: number | null;
}

export interface DashboardChecklistData {
  openChecklistItems: DashboardChecklistItem[];
  completedChecklistItems: DashboardChecklistItem[];
}

export async function fetchDashboard(): Promise<DashboardChecklistData> {
  return apiFetch<DashboardChecklistData>("/api/dashboard/focus");
}

function workMapQuery(options: { forceRefresh?: boolean; includeArchived?: boolean; assignedToMe?: boolean }): string {
  const query = new URLSearchParams();
  if (options.forceRefresh) query.set("refresh", "1");
  if (options.includeArchived) query.set("includeArchived", "1");
  if (options.assignedToMe) query.set("assignedToMe", "1");
  return query.size > 0 ? `?${query.toString()}` : "";
}

export async function fetchWorkMap(options: {
  /** Asks ADO again instead of answering from what the server remembers. */
  forceRefresh?: boolean;
  includeArchived?: boolean;
  assignedToMe?: boolean;
  signal?: AbortSignal;
} = {}): Promise<WorkMapData> {
  return apiFetch<WorkMapData>(`/api/dashboard/work-map${workMapQuery(options)}`, undefined, { signal: options.signal });
}

/** How far the server is with the map for these filters, or null when it is not building one. */
export async function fetchWorkMapProgress(options: {
  includeArchived?: boolean;
  assignedToMe?: boolean;
  signal?: AbortSignal;
}): Promise<WorkMapProgress | null> {
  const data = await apiFetch<{ progress: WorkMapProgress | null }>(
    `/api/dashboard/work-map/progress${workMapQuery(options)}`,
    undefined,
    { signal: options.signal, reportTelemetry: false },
  );
  return data.progress;
}

export type CopilotUsageSkipReason = "no_events" | "no_shutdown" | "empty_model_metrics" | "parse_error";

export interface CopilotUsageTotals {
  requests: number;
  /** Inclusive of cacheReadTokens and cacheWriteTokens. Use uncachedInputTokens for pricing. */
  inputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Already counted inside outputTokens. */
  reasoningTokens: number;
  totalTokens: number;
  /** GitHub's own metered cost in AI credits. Zero for sessions older than the field. */
  meteredAiCredits: number;
  /** Portion of totalTokens covered by GitHub metering, for partial-coverage ranges. */
  meteredTokens: number;
}

export type CopilotUsageReasoningPricingAssumption =
  | "reasoning_tokens_priced_at_output_rate"
  | "reasoning_tokens_included_in_output";

export interface CopilotUsageCostBreakdownUsd {
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  total: number;
}

export interface CopilotUsageCostEstimate {
  estimatedCostUsd: number;
  estimatedAiCredits: number;
  costBreakdownUsd: CopilotUsageCostBreakdownUsd;
  billableOutputTokens: number;
  reasoningPricingAssumption: CopilotUsageReasoningPricingAssumption;
}

export interface CopilotUsageSummaryTotals extends CopilotUsageTotals, CopilotUsageCostEstimate {
  unpricedModelCount: number;
  unpricedTokens: CopilotUsageTotals;
}

export interface CopilotUsageDeferWorkerSummary extends CopilotUsageTotals {
  capturedRuns: number;
  parentSessions: number;
  retentionDays: number;
}

export interface CopilotUsageModelPricingMetadata {
  pricingKey: string | null;
  pricedAs: string | null;
  pricingStatus: CopilotPricingModelResolutionStatus;
  normalizedPricingModel: string | null;
  contextTier?: CopilotContextTier;
  contextTierLabel?: string;
}

export interface CopilotUsageUnpricedModelRow extends CopilotUsageTotals, CopilotUsageModelPricingMetadata {
  model: string;
  sessions: number;
  pricingKey: null;
  pricedAs: null;
  pricingStatus: "unpriced";
}

export interface CopilotUsageModelRow extends CopilotUsageTotals, CopilotUsageCostEstimate, CopilotUsageModelPricingMetadata {
  model: string;
  sessions: number;
}

export interface CopilotUsageChatModelRow extends CopilotUsageTotals, CopilotUsageCostEstimate {
  selection: {
    model: string;
    reasoningEffort?: string;
    contextTier?: CopilotContextTier;
  };
  sessions: number;
  models: CopilotUsageModelRow[];
}

export interface CopilotUsageDayRow extends CopilotUsageTotals, CopilotUsageCostEstimate {
  date: string;
  models: CopilotUsageModelRow[];
}

export interface CopilotUsageSessionRow extends CopilotUsageTotals, CopilotUsageCostEstimate {
  sessionId: string;
  shutdownAt: string | null;
  models: CopilotUsageModelRow[];
  days: CopilotUsageDayRow[];
  unpricedModels: CopilotUsageUnpricedModelRow[];
}

export interface CopilotUsageCoverage {
  sessionsSeen: number;
  sessionsWithEvents: number;
  sessionsIncluded: number;
  sessionsSkipped: number;
  skippedByReason: Record<CopilotUsageSkipReason, number>;
  earliestIncludedAt: string | null;
  latestIncludedAt: string | null;
  earliestSkippedAt: string | null;
  latestSkippedAt: string | null;
}

export type CopilotUsageIndexState = "idle" | "scanning" | "error";

export interface CopilotUsageIndexStatus {
  state: CopilotUsageIndexState;
  startedAt: string | null;
  completedAt: string | null;
  sessionsTotal: number;
  sessionsProcessed: number;
  sessionsUpdated: number;
  sessionsFailed: number;
  cachedSessions: number;
  requestedSessions?: number;
  requestedSessionsCached?: number;
  warning: string | null;
  error: string | null;
}

export interface CopilotUsageRangeSummary {
  key: CopilotUsageRangeKey;
  label: string;
  startAt: string | null;
  startDate: string | null;
}

export interface CopilotUsageSummary {
  generatedAt: string;
  range: CopilotUsageRangeSummary;
  index: CopilotUsageIndexStatus;
  totals: CopilotUsageSummaryTotals;
  coverage: CopilotUsageCoverage;
  models: CopilotUsageModelRow[];
  chatModels?: CopilotUsageChatModelRow[];
  days: CopilotUsageDayRow[];
  sessions: CopilotUsageSessionRow[];
  unpricedModels: CopilotUsageUnpricedModelRow[];
  deferWorkers: CopilotUsageDeferWorkerSummary;
}

export async function fetchCopilotUsage(options?: {
  refresh?: boolean;
  signal?: AbortSignal;
  taskId?: string;
  includeSessions?: boolean;
  range?: CopilotUsageRangeKey;
}): Promise<CopilotUsageSummary> {
  const params = new URLSearchParams();
  if (options?.refresh) {
    params.set("refresh", "1");
  }
  if (options?.range && options.range !== "all") {
    params.set("range", options.range);
  }
  if (options?.taskId) {
    params.set("taskId", options.taskId);
  } else if (options?.includeSessions === false) {
    params.set("sessions", "none");
  }
  const query = params.toString();
  return apiFetch<CopilotUsageSummary>(`/api/copilot-usage${query ? `?${query}` : ""}`, undefined, {
    signal: options?.signal,
  });
}

export type CopilotQuotaUnit = "ai_credits" | "premium_requests";

export interface CopilotQuotaSnapshot {
  bucket: string;
  unit: CopilotQuotaUnit;
  tokenBasedBilling: boolean;
  isUnlimitedEntitlement: boolean;
  entitlement: number | null;
  used: number | null;
  usedIsPrecise: boolean;
  remaining: number | null;
  remainingPercentage: number | null;
  overage: number | null;
  overagePermitted: boolean | null;
  resetAt: string | null;
}

export interface CopilotQuotaIdentity {
  login: string | null;
  plan: string | null;
  sku: string | null;
  organizations: string[];
}

export interface CopilotQuotaStatus {
  available: boolean;
  fetchedAt: string;
  identity: CopilotQuotaIdentity | null;
  primary: CopilotQuotaSnapshot | null;
  snapshots: CopilotQuotaSnapshot[];
  error: string | null;
}

export async function fetchCopilotQuota(options?: {
  refresh?: boolean;
  signal?: AbortSignal;
}): Promise<CopilotQuotaStatus> {
  const query = options?.refresh ? "?refresh=1" : "";
  return apiFetch<CopilotQuotaStatus>(`/api/copilot-usage/quota${query}`, undefined, {
    signal: options?.signal,
  });
}

export async function fetchCopilotAccounts(signal?: AbortSignal): Promise<CopilotAccountsStatus> {
  return apiFetch<CopilotAccountsStatus>("/api/copilot-accounts", undefined, { signal });
}

export async function switchCopilotAccount(id: string): Promise<CopilotAccountsStatus> {
  return apiFetch<CopilotAccountsStatus>("/api/copilot-accounts/switch", { id });
}

// ── Settings API ──────────────────────────────────────────────────

export interface AdoProviderConfig {
  org: string;
  project: string;
}

export interface GitHubProviderConfig {
  owner: string;
  defaultRepo?: string;
}

export interface LinearProviderConfig {
  apiKey: string;
  workspace: string;
}

export interface ProvidersConfig {
  ado?: AdoProviderConfig;
  github?: GitHubProviderConfig;
  linear?: LinearProviderConfig;
}

export type ThemePreference = "light" | "dark" | "system";
/** "system" follows the device prefers-reduced-motion setting; the others override it. */
export type MotionPreference = "system" | "reduce" | "full";
// Open string: the SDK lists each model's `supportedReasoningEfforts`.
export type ReasoningEffort = string;

export interface BrowserSettings {
  executablePath?: string;
  masterProfileDirectory?: string;
  headed?: boolean;
}

export interface DeferWorkerSettings {
  model?: string;
  reasoningEffort?: ReasoningEffort;
  contextTier?: CopilotContextTier;
}

export type ComputerUseEngine = "cua" | "github";

export interface ComputerUseSettings {
  enabled?: boolean;
  engine?: ComputerUseEngine;
  awayAfterMinutes?: number;
}

/** On unless `enabled` is false. */
export interface ImageGenerationSettings {
  enabled?: boolean;
}

export interface ComputerUseStatus {
  enabled: boolean;
  engine: ComputerUseEngine;
  awayAfterMinutes: number;
  plugin: { available: boolean; version?: string; reason?: string };
  cua: { supported: boolean; installed: boolean; version: string; installing: boolean; error?: string };
}

export interface ModelPreset {
  model: string;
  reasoningEffort?: ReasoningEffort;
  contextTier?: CopilotContextTier;
}

export type ModelPresets = Partial<Record<ModelPresetSlot, ModelPreset>>;

export type HelmSettings = Partial<UnifiedHelmSettings>;

export interface AppSettings {
  providers?: ProvidersConfig;
  mcpServers: Record<string, McpServerConfig>;
  favicon?: string;
  theme?: ThemePreference;
  motion?: MotionPreference;
  helmBriefMode?: HelmBriefMode;
  identity?: string;
  userName?: string;
  customInstructions?: string;
  responseStyle?: ResponseStyleSettings;
  /** Skill sets synced from git or a folder; written as a whole list. */
  skillPacks?: SkillPackConfig[];
  model?: string;
  reasoningEffort?: ReasoningEffort;
  contextTier?: CopilotContextTier;
  modelPresets?: ModelPresets;
  lastModelPreset?: ModelPresetSlot;
  /** Tier or model per kind of work (Settings › Models); a missing role is Automatic. */
  modelRoles?: ModelRoles;
  /** New chats start on one of two tiers at random; the server sets `startedAt`. */
  modelAbTest?: ModelAbTestSettings;
  /** The user's best model per maker; a missing maker uses its default. */
  bestModels?: BestModels;
  browser?: BrowserSettings;
  deferWorker?: DeferWorkerSettings;
  computerUse?: ComputerUseSettings;
  imageGeneration?: ImageGenerationSettings;
  /** Automatic idle compaction preferences; they do not change the model's window. */
  contextHygiene?: ContextHygieneSettings;
  helm?: HelmSettings;
  imageBudget?: ImageBudgetSettings;
  /** Checks staging_deploy runs before it merges; unset runs none. */
  deployGuards?: DeployGuardSettings;
}

export type AppSettingsUpdates = Partial<AppSettings>;

export function serializeSettingsPatch(updates: AppSettingsUpdates): string {
  const normalized: Record<string, unknown> = { ...updates };
  if ("model" in updates && updates.model === undefined) {
    normalized.model = "";
  }
  if ("reasoningEffort" in updates && updates.reasoningEffort === undefined) {
    normalized.reasoningEffort = "";
  }
  if ("contextTier" in updates && updates.contextTier === undefined) {
    normalized.contextTier = "";
  }
  if ("lastModelPreset" in updates && updates.lastModelPreset === undefined) {
    normalized.lastModelPreset = "";
  }
  if ("deferWorker" in updates && updates.deferWorker === undefined) {
    normalized.deferWorker = {};
  }
  if ("computerUse" in updates && updates.computerUse === undefined) {
    normalized.computerUse = {};
  }
  if ("responseStyle" in updates && updates.responseStyle === undefined) {
    normalized.responseStyle = {};
  }
  // JSON.stringify drops undefined, so other clears go as null, which the server reads as remove.
  for (const key of Object.keys(normalized)) {
    if (normalized[key] === undefined) normalized[key] = null;
  }
  return JSON.stringify(normalized);
}

export async function fetchSettings(): Promise<AppSettings> {
  return apiFetch<AppSettings>("/api/settings");
}

export async function fetchComputerUseStatus(): Promise<ComputerUseStatus> {
  return apiFetch<ComputerUseStatus>("/api/computer-use/status");
}

/** Starts the download; poll the status until `cua.installing` is false. */
export async function installCuaDriver(): Promise<ComputerUseStatus> {
  const res = await fetch(`${API_BASE}/api/computer-use/cua/install`, { method: "POST" });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  return res.json() as Promise<ComputerUseStatus>;
}

export async function patchSettings(updates: AppSettingsUpdates): Promise<AppSettings> {
  const res = await fetch(`${API_BASE}/api/settings`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: serializeSettingsPatch(updates),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    // The status matters to the settings writer: 400 is a rejected value, 409 a concurrent write.
    throw new ApiError(err.error || res.statusText, res.status, err.details);
  }
  return res.json();
}

export interface BrowserHeadedLaunchResponse {
  ok: true;
  context?: "authenticated";
  url: string;
  sessionName: string;
  masterProfileDirectory: string;
  executablePath?: string;
  message: string;
}

export interface BrowserHeadedCloseResponse {
  ok: true;
  context?: "authenticated";
  sessionName: string;
  masterProfileDirectory: string;
  executablePath?: string;
  message: string;
}

export interface BrowserHeadedCloseFailureDetails {
  failureCode?: string;
  outputSummary?: string;
  closeFailureCode?: string;
  closeOutputSummary?: string;
  terminatedPids: number[];
  killedPids: number[];
  remainingPids: number[];
  clearedRuntimeFiles: number;
}

export async function fetchBrowserDiagnostics(): Promise<BrowserDiagnosticsResponse> {
  return apiFetch<BrowserDiagnosticsResponse>("/api/browser/diagnostics");
}

export async function launchHeadedDiagnosticsBrowser(): Promise<BrowserHeadedLaunchResponse> {
  return apiFetch<BrowserHeadedLaunchResponse>("/api/browser/diagnostics/launch-headed", {});
}

export async function closeHeadedDiagnosticsBrowser(): Promise<BrowserHeadedCloseResponse> {
  return apiFetch<BrowserHeadedCloseResponse>("/api/browser/diagnostics/close-headed", {});
}

export async function probeBrowserContext(
  context: "public" | "authenticated",
): Promise<BrowserProbeResponse> {
  return apiFetch<BrowserProbeResponse>("/api/browser/diagnostics/probe", { context });
}

export async function checkAdoBrowserAuthentication(): Promise<AuthenticatedServiceCheck> {
  return apiFetch<AuthenticatedServiceCheck>("/api/browser/diagnostics/authenticated/check/ado", {});
}

/** Removes the browsing data of every public profile that no browser is using. */
export async function resetPublicBrowserData(): Promise<PublicBrowserResetResponse> {
  return apiFetch<PublicBrowserResetResponse>("/api/browser/diagnostics/public/reset", {});
}

/** Asks for permission to open one browser session's live view. The ticket is short-lived. */
export async function requestBrowserLiveTicket(browserSessionId: string): Promise<BrowserLiveTicket> {
  return apiFetch<BrowserLiveTicket>(`/api/browser/sessions/${encodeURIComponent(browserSessionId)}/live`, {});
}

/** Sends the files a person picked for a file chooser that a page in a live browser view opened. */
export async function sendBrowserLiveFiles(chooserId: string, files: readonly File[]): Promise<void> {
  const form = new FormData();
  for (const file of files) form.append("files", file);
  const res = await fetch(`${API_BASE}${BROWSER_LIVE_FILES_PATH}?chooser=${encodeURIComponent(chooserId)}`, { method: "POST", body: form });
  if (res.ok) return;
  const body = await res.json().catch(() => null) as { error?: unknown } | null;
  throw new ApiError(typeof body?.error === "string" && body.error ? body.error : "The files could not be sent.", res.status);
}

/** Permission to open a live view of the signed-in browser, which belongs to no chat. */
export async function requestSignedInBrowserLiveTicket(): Promise<BrowserLiveTicket> {
  return apiFetch<BrowserLiveTicket>("/api/browser/authenticated/live", {});
}

/** The sign-ins the user saved for agents. Never a password. */
export async function fetchBrowserLogins(): Promise<BrowserSavedLogin[]> {
  return (await apiFetch<{ logins: BrowserSavedLogin[] }>("/api/browser/logins")).logins;
}

export async function removeBrowserLogin(id: string): Promise<void> {
  await requestDelete(`/api/browser/logins/${encodeURIComponent(id)}`);
}

export interface DeviceHibernateOnIdleStatus {
  armed: boolean;
  armedAt: number | null;
  graceMs: number | null;
  /** Sessions still active at the server's last idle sample. */
  activeSessions: number;
  idleSince: number | null;
  /** Projected hibernation time while idle, or null while sessions are active. */
  hibernateAt: number | null;
  /** Non-session reason hibernation is held off (deploy/update job or restart). */
  blockedReason?: string | null;
}

export interface DeviceHibernateStatus {
  pending: boolean;
  scheduledAt: number | null;
  delayMs: number | null;
  onIdle?: DeviceHibernateOnIdleStatus;
}

export interface DeviceHibernateResponse extends DeviceHibernateStatus {
  ok: true;
  message: string;
}

export interface DeviceHibernateCancelResponse extends DeviceHibernateStatus {
  ok: true;
  cancelled: boolean;
}

export interface DeviceHibernateOnIdleResponse extends DeviceHibernateOnIdleStatus {
  ok: true;
  disarmed: boolean;
  message: string;
}

/** Valid hibernation delays (minutes). 0 means hibernate now. */
export const HIBERNATE_DELAY_MINUTES = [0, 5, 15, 30, 60] as const;

/** Idle window (minutes) required before hibernate-on-idle fires. */
export const HIBERNATE_IDLE_GRACE_MINUTES = 2;

export async function hibernateDevice(delayMinutes = 0): Promise<DeviceHibernateResponse> {
  return apiFetch<DeviceHibernateResponse>("/api/device/hibernate", { delayMinutes });
}

export async function fetchHibernateStatus(): Promise<DeviceHibernateStatus> {
  return apiFetch<DeviceHibernateStatus>("/api/device/hibernate");
}

export async function cancelHibernate(): Promise<DeviceHibernateCancelResponse> {
  return apiFetch<DeviceHibernateCancelResponse>("/api/device/hibernate/cancel", {});
}

export async function setHibernateOnIdle(
  enabled: boolean,
  graceMinutes: number = HIBERNATE_IDLE_GRACE_MINUTES,
): Promise<DeviceHibernateOnIdleResponse> {
  return apiFetch<DeviceHibernateOnIdleResponse>("/api/device/hibernate/on-idle", {
    enabled,
    graceMinutes,
  });
}

// ── Transcription API ───────────────────────────────────────────────

export interface TranscriptionStatus {
  available: boolean;
  /** "speech-engine" is the local Parakeet recognizer shared with voice mode. */
  provider: "disabled" | "speech-engine";
  label: string;
  reason?: string;
  maxDurationSeconds: number;
  /** The server decodes Ogg Opus recordings. Absent on servers from before it could. */
  opusUploads?: boolean;
}

export interface TranscriptionResult {
  text: string;
  provider: Exclude<TranscriptionStatus["provider"], "disabled">;
  /** How well the words cover the detected speech; null when that could not be checked. */
  coverage?: SpeechCoverage | null;
}

export type VoiceJobStatus = "accepted" | "transcribing" | "sending" | "done" | "error" | "held" | "recovered";

export interface VoiceJobStatusResponse {
  id: string;
  composerKey: string;
  taskId?: string;
  targetSessionId?: string;
  status: VoiceJobStatus;
  transcript?: string;
  error?: string;
  speechGapSeconds?: number;
  speechGapStart?: number;
  reviewReason?: VoiceReviewReason;
  /** The send mode the recording was finished with. */
  mode?: SendMode;
  safeToLeave: true;
  createdAt: string;
  updatedAt: string;
}

export function voiceJobRecordingUrl(jobId: string): string {
  return `${API_BASE}/api/voice-jobs/${encodeURIComponent(jobId)}/recording`;
}

export interface CreateVoiceJobRequest {
  composerKey: string;
  sessionId?: string;
  taskId?: string;
  sessionOptions?: CreateSessionOptions;
  /** The send mode the transcript goes out with, like a typed message's. */
  mode?: SendMode;
}

export async function fetchTranscriptionStatus(): Promise<TranscriptionStatus> {
  return apiFetch<TranscriptionStatus>("/api/transcribe/status");
}

interface RecordingUploadOptions {
  signal?: AbortSignal;
  /** Fraction of the recording sent; reaches 1 once the whole upload has left the browser. */
  onUploadProgress?: (fraction: number) => void;
}

/** XHR, not `fetch`, to report upload progress: recordings are megabytes of uncompressed audio. */
function uploadRecording<T>(path: string, form: FormData, { signal, onUploadProgress }: RecordingUploadOptions): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    const fail = (message: string) => {
      signal?.removeEventListener("abort", abort);
      reject(new Error(message));
    };
    xhr.open("POST", `${API_BASE}${path}`);
    xhr.setRequestHeader(WEB_CLIENT_HEADER, WEB_CLIENT_HEADER_VALUE);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onUploadProgress?.(event.loaded / event.total);
    };
    xhr.upload.onload = () => onUploadProgress?.(1);
    xhr.onload = () => {
      let body: (T & { error?: string }) | undefined;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        body = undefined;
      }
      if (xhr.status < 200 || xhr.status >= 300 || body === undefined) {
        fail(body?.error || xhr.statusText || `Upload failed (${xhr.status})`);
        return;
      }
      signal?.removeEventListener("abort", abort);
      resolve(body);
    };
    xhr.onerror = () => fail("The upload could not reach the server.");
    xhr.onabort = () => fail("The upload was cancelled.");
    if (signal?.aborted) {
      fail("The upload was cancelled.");
      return;
    }
    signal?.addEventListener("abort", abort);
    xhr.send(form);
  });
}

/** The server reads the format from the bytes; the name only labels a stored recording. */
function recordingFilename(audio: Blob): string {
  return audio.type === "audio/ogg" ? "voice-input.ogg" : "voice-input.wav";
}

export async function transcribeAudio(audio: Blob, options: RecordingUploadOptions = {}): Promise<TranscriptionResult> {
  const form = new FormData();
  form.append("audio", audio, recordingFilename(audio));
  return uploadRecording<TranscriptionResult>("/api/transcribe", form, options);
}

export async function createVoiceJob(
  request: CreateVoiceJobRequest,
  audio: Blob,
  options: RecordingUploadOptions = {},
): Promise<VoiceJobStatusResponse> {
  const form = new FormData();
  form.append("audio", audio, recordingFilename(audio));
  form.append("composerKey", request.composerKey);
  if (request.sessionId) form.append("sessionId", request.sessionId);
  if (request.taskId) form.append("taskId", request.taskId);
  if (request.sessionOptions) form.append("sessionOptions", JSON.stringify(request.sessionOptions));
  if (request.mode) form.append("mode", encodeSendMode(request.mode));
  return uploadRecording<VoiceJobStatusResponse>("/api/voice-jobs", form, options);
}

export async function fetchVoiceJob(jobId: string): Promise<VoiceJobStatusResponse | null> {
  const res = await fetch(`${API_BASE}/api/voice-jobs/${jobId}`);
  if (res.status === 404) return null;
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  return res.json();
}

export async function fetchLatestVoiceJob(composerKey: string): Promise<VoiceJobStatusResponse | null> {
  const qs = new URLSearchParams({ composerKey }).toString();
  const res = await fetch(`${API_BASE}/api/voice-jobs/latest?${qs}`);
  if (res.status === 404) return null;
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  return res.json();
}

export async function fetchOpenVoiceJobs(): Promise<VoiceJobStatusResponse[]> {
  const res = await fetch(`${API_BASE}/api/voice-jobs/open`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  return res.json();
}

export async function markVoiceJobRecovered(jobId: string): Promise<VoiceJobStatusResponse | null> {
  const res = await fetch(`${API_BASE}/api/voice-jobs/${jobId}/recovered`, {
    method: "POST",
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  return res.json();
}

// ── MCP Status API ───────────────────────────────────────────────

export interface McpServerStatus {
  name: string;
  status: "connected" | "failed" | "needs-auth" | "pending" | "disabled" | "not_configured" | "unknown";
  error?: string;
  source?: string;
  observedAt?: string;
  provenance?: "live-event" | "replay-event" | "probe";
  sessionId?: string;
}
export interface McpLoginResponse {
  serverName: string;
  authorizationUrl?: string;
  servers: McpServerStatus[];
}


export interface SessionToolReadinessSnapshot {
  state: "initializing" | "ready" | "failed";
  startedAt: string;
  completedAt?: string;
  error?: string;
}

export interface McpStatusResponse {
  servers: McpServerStatus[];
  toolReadiness?: SessionToolReadinessSnapshot | null;
}

export async function fetchMcpStatusSnapshot(
  sessionId: string,
  options: { signal?: AbortSignal } = {},
): Promise<McpStatusResponse> {
  return apiFetch<McpStatusResponse>(
    `/api/sessions/${sessionId}/mcp-status`,
    undefined,
    options,
  );
}

export async function fetchMcpStatus(
  sessionId: string,
  options: { signal?: AbortSignal } = {},
): Promise<McpServerStatus[]> {
  return (await fetchMcpStatusSnapshot(sessionId, options)).servers;
}
export async function loginMcpServer(
  sessionId: string,
  serverName: string,
  options: { forceReauth?: boolean } = {},
): Promise<McpLoginResponse> {
  return apiFetch<McpLoginResponse>(`/api/sessions/${sessionId}/mcp-login`, {
    serverName,
    ...(options.forceReauth !== undefined ? { forceReauth: options.forceReauth } : {}),
  });
}


export async function fetchGlobalMcpStatus(): Promise<McpServerStatus[]> {
  const result = await apiFetch<{ servers: McpServerStatus[] }>("/api/mcp-status");
  return result.servers;
}

// ── Session agents API ──────────────────────────────────────────

export interface SessionAgentsResponse {
  tasks: SessionAgentTask[];
  source: AgentCountsSource;
  refreshedAt?: string;
  backgroundAgents: BackgroundAgentsSummary;
}

export async function fetchSessionAgents(sessionId: string): Promise<SessionAgentsResponse> {
  return apiFetch<SessionAgentsResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/agents`);
}

export interface SessionAgentDetailResponse {
  task: SessionAgentTask;
  source: AgentCountsSource;
  refreshedAt?: string;
}

/** One agent with its brief and latest report in full; the list carries only the start of each. */
export async function fetchSessionAgentDetail(
  sessionId: string,
  agentId: string,
  options?: { signal?: AbortSignal },
): Promise<SessionAgentDetailResponse> {
  return apiFetch<SessionAgentDetailResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/agents/${encodeURIComponent(agentId)}`,
    undefined,
    options,
  );
}

export async function cancelSessionAgent(
  sessionId: string,
  agentId: string,
): Promise<{ cancelled: boolean }> {
  return apiFetch<{ cancelled: boolean }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/agents/${encodeURIComponent(agentId)}/cancel`,
    {},
  );
}

/** Takes a non-working agent off the session's list for good; rejects with the server's reason. */
export async function dismissSessionAgent(
  sessionId: string,
  agentId: string,
): Promise<{ dismissed: true }> {
  return apiFetch<{ dismissed: true }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/agents/${encodeURIComponent(agentId)}/dismiss`,
    {},
  );
}


// ── Models API ──────────────────────────────────────────────────

export interface ModelInfo extends CopilotModelContextMetadata {
  id: string;
  name: string;
  policy?: { state: "enabled" | "disabled" | "unconfigured" };
  supportedReasoningEfforts?: ReasoningEffort[];
  defaultReasoningEffort?: ReasoningEffort;
}

export async function fetchModelRoles(signal?: AbortSignal): Promise<ModelRolesView> {
  return apiFetch<ModelRolesView>("/api/models/roles", undefined, { signal });
}

export async function fetchModelAbTestReport(signal?: AbortSignal): Promise<ModelAbTestReport> {
  return apiFetch<ModelAbTestReport>("/api/model-ab-test", undefined, { signal });
}

/** Re-scores the running test's judged pairs with today's judges; returns the batch's progress. */
export async function rejudgeModelAbTest(): Promise<ModelAbTestRejudgeProgress> {
  const { rejudge } = await apiFetch<{ rejudge: ModelAbTestRejudgeProgress }>("/api/model-ab-test/rejudge", {});
  return rejudge;
}

/** The side-by-side comparison this chat is part of, or null. */
export async function fetchModelComparison(sessionId: string, signal?: AbortSignal): Promise<ModelComparisonView | null> {
  const { comparison } = await apiFetch<{ comparison: ModelComparisonView | null }>(
    `/api/model-comparisons/by-session/${encodeURIComponent(sessionId)}`, undefined, { signal });
  return comparison;
}

/** Hands Y's answer to X, which carries on with the model of `keep`. */
export async function combineModelComparison(comparisonId: string, keep: ModelComparisonSide): Promise<ModelComparisonView> {
  const { comparison } = await apiFetch<{ comparison: ModelComparisonView }>(
    `/api/model-comparisons/${encodeURIComponent(comparisonId)}/combine`, { keep });
  return comparison;
}

/** Closes the pair without combining, so its bar goes away; the judges' verdict stands. */
export async function dismissModelComparison(comparisonId: string, sessionId: string): Promise<ModelComparisonView> {
  const { comparison } = await apiFetch<{ comparison: ModelComparisonView }>(
    `/api/model-comparisons/${encodeURIComponent(comparisonId)}/dismiss`, { sessionId });
  return comparison;
}

export async function voteModelComparison(
  comparisonId: string,
  sessionId: string,
  winner: ModelComparisonSide | "tie",
): Promise<ModelComparisonView> {
  const { comparison } = await apiFetch<{ comparison: ModelComparisonView }>(
    `/api/model-comparisons/${encodeURIComponent(comparisonId)}/vote`, { sessionId, winner });
  return comparison;
}

/** The chats matching the filters, their grades and the grading run (the Usage page). */
export async function fetchChatGrades(filters: ChatGradesFilters, signal?: AbortSignal): Promise<ChatGradesView> {
  const params = new URLSearchParams();
  if (filters.from) params.set("from", filters.from);
  if (filters.to) params.set("to", filters.to);
  for (const model of filters.models ?? []) params.append("models", model);
  if (filters.includeScheduled) params.set("includeScheduled", "true");
  const query = params.toString();
  return apiFetch<ChatGradesView>(`/api/chat-grades${query ? `?${query}` : ""}`, undefined, { signal });
}

/** Grades the matching chats with Copilot's trajectory classifiers; billed as AI credits. */
export async function startChatGrading(filters: ChatGradesFilters, regrade: boolean): Promise<ChatGradesRunStatus> {
  return apiFetch<ChatGradesRunStatus>("/api/chat-grades/runs", { ...filters, regrade }, { method: "POST" });
}

export async function fetchModels(): Promise<ModelInfo[]> {
  const result = await apiFetch<{ models: ModelInfo[] }>("/api/models");
  return result.models;
}

export interface ModelClientInfo {
  createdAt: string | null;
}

export async function fetchModelClientInfo(): Promise<ModelClientInfo> {
  return apiFetch<ModelClientInfo>("/api/models/client-info");
}

export async function refreshModels(): Promise<ModelInfo[]> {
  const result = await apiFetch<{ models: ModelInfo[] }>("/api/models/refresh", {});
  return result.models;
}

// ── Server Info ───────────────────────────────────────────────────

export async function fetchServerTimezone(): Promise<string> {
  const result = await apiFetch<{ timezone: string }>("/api/server/timezone");
  return result.timezone;
}

export interface BridgeCommitSnapshotOk {
  status: "ok";
  ref: string;
  sha: string;
  shortSha: string;
  message: string;
}

export interface BridgeCommitSnapshotUnavailable {
  status: "unavailable";
  ref: string;
  error: string;
}

export type BridgeCommitSnapshot = BridgeCommitSnapshotOk | BridgeCommitSnapshotUnavailable;

export interface BridgeCommitComparisonOk {
  status: "ok";
  ahead: number;
  behind: number;
}

export interface BridgeCommitComparisonUnavailable {
  status: "unavailable";
  error: string;
}

export type BridgeCommitComparison = BridgeCommitComparisonOk | BridgeCommitComparisonUnavailable;

export interface BridgeCommitMetadata {
  local: BridgeCommitSnapshot;
  remote: BridgeCommitSnapshot;
  running: BridgeCommitSnapshot;
  comparisons: {
    localVsRemote: BridgeCommitComparison;
    runningVsLocal: BridgeCommitComparison;
  };
}

export async function fetchBridgeCommitMetadata(forceRefresh = false): Promise<BridgeCommitMetadata> {
  const suffix = forceRefresh ? "?refresh=1" : "";
  return apiFetch<BridgeCommitMetadata>(`/api/server/commits${suffix}`);
}

export interface LauncherLogTailOk {
  status: "ok";
  lines: string[];
}

export interface LauncherLogTailUnavailable {
  status: "unavailable";
  error: string;
}

export type LauncherLogTail = LauncherLogTailOk | LauncherLogTailUnavailable;

export async function fetchLauncherLogTail(lines = 8): Promise<LauncherLogTail> {
  return apiFetch<LauncherLogTail>(`/api/server/launcher-log?lines=${lines}`);
}

// ── Trigger API ───────────────────────────────────────────────────

const triggerPath = (id: string) => `/api/triggers/${encodeURIComponent(id)}`;

export async function fetchSessionTriggers(sessionId: string, signal?: AbortSignal): Promise<SessionTriggers> {
  const qs = new URLSearchParams({ sessionId }).toString();
  return apiFetch<SessionTriggers>(`/api/triggers?${qs}`, undefined, { signal });
}

export async function fetchTriggerDelivery(sessionId: string, id: string, signal?: AbortSignal) {
  const path = `/api/sessions/${encodeURIComponent(sessionId)}/trigger-deliveries/${encodeURIComponent(id)}`;
  return apiFetch<{ text: string }>(path, undefined, { signal });
}

export async function fetchTaskTriggers(taskId: string, signal?: AbortSignal): Promise<TaskTriggers> {
  const qs = new URLSearchParams({ taskId }).toString();
  return apiFetch<TaskTriggers>(`/api/triggers?${qs}`, undefined, { signal });
}

export async function fetchHelmTriggers(signal?: AbortSignal): Promise<HelmTriggers> {
  return apiFetch<HelmTriggers>("/api/triggers?scope=helm", undefined, { signal });
}

export async function fetchTrigger(id: string): Promise<TriggerView> {
  return apiFetch<TriggerView>(triggerPath(id));
}

export async function fetchTriggerRuns(id: string): Promise<{ triggerId: string; runs: TriggerWorkerRun[]; deliveries: TriggerDeliveryView[] }> {
  return apiFetch(`${triggerPath(id)}/runs`);
}

export async function createTrigger(input: TriggerCreateInput): Promise<TriggerView> {
  return apiFetch<TriggerView>("/api/triggers", input);
}

export async function updateTrigger(id: string, input: TriggerUpdateInput): Promise<TriggerView> {
  return apiFetch<TriggerView>(triggerPath(id), input, { method: "PATCH" });
}

export async function deleteTrigger(id: string): Promise<void> {
  await requestDelete(triggerPath(id));
}

/** Runs it now, skipping its check. */
export async function runTrigger(id: string): Promise<TriggerView> {
  return apiFetch<TriggerView>(`${triggerPath(id)}/run`, {});
}

/** Dry-runs the trigger's check command without updating stored baseline or firing it. */
export async function testTrigger(id: string): Promise<TriggerCheckTestResult> {
  return apiFetch<TriggerCheckTestResult>(`${triggerPath(id)}/test`, {});
}

export async function cancelTrigger(id: string): Promise<TriggerView> {
  return apiFetch<TriggerView>(`${triggerPath(id)}/cancel`, {});
}

export async function reactivateTrigger(id: string): Promise<TriggerView & { deliveryRetried?: true }> {
  return apiFetch<TriggerView & { deliveryRetried?: true }>(`${triggerPath(id)}/reactivate`, {});
}

/** A chat a task trigger started. */
export interface TriggerChat extends Session {
  runId: number;
  recordedAt: string;
  recordedAtKnown?: boolean;
  /** The task a new_task trigger created for this chat. */
  createdTaskId?: string;
  missing?: boolean;
}

export interface TriggerChatsResponse {
  sessions: TriggerChat[];
  total: number;
  offset: number;
  limit: number;
}

export async function fetchTriggerChats(
  id: string,
  opts: { limit?: number; offset?: number } = {},
): Promise<TriggerChatsResponse> {
  const params = new URLSearchParams();
  if (opts.limit) params.set("limit", String(opts.limit));
  if (opts.offset) params.set("offset", String(opts.offset));
  const qs = params.toString();
  return apiFetch<TriggerChatsResponse>(`${triggerPath(id)}/chats${qs ? `?${qs}` : ""}`);
}

// ── Checklist item API ────────────────────────────────────────────

export async function fetchChecklistItems(taskId: string): Promise<ChecklistItem[]> {
  const query = new URLSearchParams({ taskId }).toString();
  const data = await apiFetch<{ actions: ChecklistItem[] }>(`/api/actions?${query}`);
  return data.actions;
}

export async function createChecklistItem(taskId: string, text: string, deadline?: string): Promise<ChecklistItem> {
  const data = await apiFetch<{ action: ChecklistItem }>("/api/actions", { taskId, text, deadline });
  return data.action;
}

export async function createGlobalChecklistItem(text: string, deadline?: string): Promise<ChecklistItem> {
  const data = await apiFetch<{ action: ChecklistItem }>("/api/actions", { text, deadline });
  return data.action;
}

export async function patchChecklistItem(
  id: string,
  updates: Partial<Pick<ChecklistItem, "text" | "done">> & { deadline?: string | null },
): Promise<ChecklistItem> {
  const res = await fetch(`${API_BASE}/api/actions/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(updates),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  const data = await res.json();
  return data.action;
}

export async function deleteChecklistItem(id: string): Promise<void> {
  await requestDelete(`/api/actions/${id}`);
}

export async function reorderChecklistItems(taskId: string, checklistItemIds: string[]): Promise<ChecklistItem[]> {
  const res = await fetch(`${API_BASE}/api/actions/reorder`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ taskId, actionIds: checklistItemIds }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || res.statusText);
  }
  const data = await res.json();
  return data.actions;
}

// ── Docs API ──────────────────────────────────────────────────────

export interface DocTreeNode {
  name: string;
  type: "file" | "folder";
  path: string;
  isDb?: boolean;
  hasIndex?: boolean;
  /** Page title, a folder's index page title, or a collection's schema name. */
  title?: string;
  description?: string;
  tags?: string[];
  modified?: string;
  children?: DocTreeNode[];
}

export interface DocPage {
  path: string;
  title: string;
  tags: string[];
  frontmatter: Record<string, unknown>;
  body: string;
  folder: string;
  isDbItem: boolean;
  isFolderIndex: boolean;
  created: string;
  modified: string;
}

export interface DocSearchResult {
  path: string;
  title: string;
  snippet: string;
  score: number;
  folder: string;
  tags: string[];
}

export interface DbSchema {
  name: string;
  fields: { name: string; type: string; options?: string[]; required?: boolean }[];
  entryCount?: number;
}

export interface DbEntry {
  path: string;
  slug: string;
  title: string;
  fields: Record<string, unknown>;
  tags?: string[];
  created: string;
  modified: string;
}

/** Docs paths are slash-separated segments; encode each so spaces, `#` and `%` survive the URL. */
function encodeDocPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** Thrown when a save names a revision that is no longer the latest one on disk. */
export class DocConflictError extends Error {
  constructor(message: string, readonly currentModified: string | null) {
    super(message);
    this.name = "DocConflictError";
  }
}

async function sendDocsMutation<T>(path: string, method: "PUT" | "PATCH" | "POST" | "DELETE", body?: unknown): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    const message = typeof err?.error === "string" && err.error ? err.error : res.statusText;
    if (res.status === 409 && err?.code === "docs_page_conflict") {
      throw new DocConflictError(message, typeof err.currentModified === "string" ? err.currentModified : null);
    }
    throw new ApiError(message, res.status);
  }
  return res.json();
}

export async function fetchDocsTree(): Promise<{ tree: DocTreeNode[]; hasRootIndex: boolean }> {
  return apiFetch<{ tree: DocTreeNode[]; hasRootIndex: boolean }>("/api/docs/tree");
}

export async function searchDocs(
  query: string,
  limit = 20,
  offset = 0,
  options?: { prefix?: boolean; signal?: AbortSignal },
): Promise<{ results: DocSearchResult[]; total: number }> {
  const params = new URLSearchParams({ q: query, limit: String(limit), offset: String(offset) });
  if (options?.prefix) params.set("prefix", "1");
  return apiFetch<{ results: DocSearchResult[]; total: number }>(
    `/api/docs/search?${params.toString()}`,
    undefined,
    { signal: options?.signal },
  );
}

export async function fetchDocPage(path: string): Promise<DocPage> {
  return apiFetch<DocPage>(`/api/docs/pages/${encodeDocPath(path)}`);
}

export async function writeDocPage(path: string, content: string): Promise<{ path: string; success: boolean }> {
  return sendDocsMutation(`/api/docs/pages/${encodeDocPath(path)}`, "PUT", { content });
}

/** Throws `DocConflictError` when `baseModified` is no longer the page's latest revision. */
export async function saveDocPage(
  path: string,
  input: { frontmatter: Record<string, unknown>; body: string; baseModified?: string },
): Promise<{ path: string; success: boolean }> {
  return sendDocsMutation(`/api/docs/pages/${encodeDocPath(path)}`, "PUT", input);
}

export async function deleteDocPage(path: string): Promise<{ deleted: boolean }> {
  return sendDocsMutation(`/api/docs/pages/${encodeDocPath(path)}`, "DELETE");
}

export async function fetchDbSchema(folder: string): Promise<DbSchema> {
  return apiFetch<DbSchema>(`/api/docs/schema/${encodeDocPath(folder)}`);
}

export async function createDbEntry(
  folder: string,
  input: { fields: Record<string, unknown>; body?: string },
): Promise<{ path: string; slug: string; success: boolean }> {
  return sendDocsMutation(`/api/docs/db/${encodeDocPath(folder)}`, "POST", input);
}

export async function updateDbEntryPage(
  path: string,
  input: { content?: string; fields?: Record<string, unknown>; body?: string; baseModified?: string },
): Promise<{ path: string; success: boolean }> {
  return sendDocsMutation(`/api/docs/db/${encodeDocPath(path)}`, "PATCH", input);
}

export async function deleteDbEntryPage(path: string): Promise<{ path: string; deleted: boolean }> {
  return sendDocsMutation(`/api/docs/db/${encodeDocPath(path)}`, "DELETE");
}

export async function fetchDbEntries(
  folder: string,
  options?: { filters?: Record<string, string>; sort?: { field: string; order: "asc" | "desc" } },
): Promise<{ entries: DbEntry[]; total: number }> {
  const params = new URLSearchParams();
  params.set("limit", "10000");
  if (options?.filters) {
    for (const [k, v] of Object.entries(options.filters)) {
      params.set(k, String(v));
    }
  }
  if (options?.sort) {
    params.set("_sort", options.sort.field);
    params.set("_order", options.sort.order);
  }
  const qs = params.toString();
  return apiFetch<{ entries: DbEntry[]; total: number }>(`/api/docs/db/${encodeDocPath(folder)}${qs ? `?${qs}` : ""}`);
}

export async function reindexDocs(): Promise<{ indexed: number }> {
  return apiFetch<{ indexed: number }>("/api/docs/reindex", {});
}

export async function resolveWikilinks(targets: string[]): Promise<Record<string, { path: string; title: string } | null>> {
  return apiFetch<Record<string, { path: string; title: string } | null>>("/api/docs/resolve", { targets });
}
