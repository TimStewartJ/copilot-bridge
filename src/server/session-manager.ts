// Reaches the agent runtime only through ./agent-backend, never the SDK directly.

import { randomUUID } from "node:crypto";
import { isCanonicalSessionId } from "./outbound-attachments.js";
import {
  CopilotBackend,
  createAgentBackend,
  type AgentBackend,
  type AgentBackendFactory,
  type AgentElicitationResponse,
  type AgentModelCompactionDecision,
  type AgentModelInfo,
  type AgentModelSwitchConfirmation,
  type AgentSession,
  type AgentSessionConfig,
  type AgentUsageMetrics,
  type AgentSlashCommandInfo,
} from "./agent-backend/index.js";
import { existsSync } from "node:fs";
import { access, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { createTaskStore } from "./task-store.js";
import type { WorkItemRef } from "./task-store.js";
import type { Task } from "./task-store.js";
import {
  emptyPendingInteractions,
  type PendingInteractionSnapshot,
  type SessionEventBus,
} from "./event-bus.js";
import { ShellAuthRequests } from "./shell-auth-requests.js";
import type { ShellAuthRequestId, SubmittedShellAuthResponse } from "./shell-auth-types.js";
import {
  buildSessionConfig as buildSessionConfigWithDeps,
  type BuiltSessionConfig,
  type ScheduleContext,
  type SessionConfigBuilderDeps,
  type SessionConfigOptions,
} from "./session-config-builder.js";
import { PromptProvenance } from "./prompt-provenance.js";
import type { ToolResultHookCallbacks } from "./tool-result-hook.js";
import { BRIDGE_EXCLUDED_TOOLS } from "./session-instructions.js";
import type { PeerDelivery } from "../shared/coordination.js";
import { encodePeerMessage, type PeerDispatch } from "./peer-message.js";
import { PeerRejectedError } from "./agent-backend/types.js";
import type { DeferredPromptStore } from "./deferred-prompt-store.js";
export type { ScheduleContext, SessionConfigOptions } from "./session-config-builder.js";
import type { AppContext } from "./app-context.js";
import type { GlobalBus } from "./global-bus.js";
import type { EventBusRegistry } from "./event-bus.js";
import type { SessionTitlesStore } from "./session-titles.js";
import type { TaskStore } from "./task-store.js";
import type { ChecklistStore } from "./checklist-store.js";
import type { SessionWorkspaceStore } from "./session-workspace-store.js";
import { resolveSessionPlaybook, toSessionPlaybookView, type SessionPlaybookStore } from "./session-playbook-store.js";
import type { SkillCatalog } from "./skill-catalog.js";
import type { CuaDriverStatus } from "./cua-driver.js";
import type { UnattendedRunStore } from "./unattended-run-store.js";
import type { SkillSummary } from "./skills-registry.js";
import type { TaskHistoryStore } from "./task-history-store.js";
import { emptyBridgeContextHashes, selectBridgeContext, type BridgeContextSectionName } from "./session-context-block.js";
import { HELM_PLAYBOOK, NO_PLAYBOOK, type PlaybookSource, type SessionPlaybookView } from "../shared/workflow-vocabulary.js";
import { isRecord } from "../shared/is-record.js";
import { DEFAULT_SEND_MODE, type AgentMode, type CustomAutopilot, type SendMode } from "../shared/send-mode.js";
import {
  AUTOMATIC_ANSWERS,
  setAsideQuestionAnswer,
  unshowableQuestionAnswer,
  type AutomaticAnswerReason,
  type MessageSender,
} from "../shared/automatic-answer.js";
import type { PreviousRunReport } from "./scheduled-run-report.js";
import type { SessionMetaStore } from "./session-meta-store.js";
import type { InterruptedRunStore } from "./interrupted-run-store.js";
import type { ChatMessageIdStore } from "./chat-message-id-store.js";
import type { UnsentMessageStore } from "./unsent-message-store.js";
import type { BackgroundCommandStore } from "./background-command-store.js";
import {
  BACKGROUND_COMMAND_PROTECT_MS,
  buildStoppedCommandsNotice,
  queueStoppedCommandWake,
  type BackgroundCommandStopCause,
  type RunningBackgroundCommand,
} from "./background-commands.js";
import {
  readSessionLaunchContext,
  SESSION_LAUNCH_CONTEXT_FILE,
  writeSessionLaunchContext,
  type SessionLaunchContext,
} from "./session-launch-context.js";
import { AppliedPromptFingerprints, type PromptFingerprintConfig } from "./session-prompt-fingerprint.js";
import { readContextBudget, recordFusionContextLimit, recordModelChange } from "./session-context-budget.js";
import type { CopilotCliSessionCatalog } from "./copilot-cli-session-catalog.js";
import { SessionToolReadiness, SESSION_TOOL_READINESS_TIMEOUT_MS, type SessionToolReadinessSnapshot } from "./session-tool-readiness.js";
import { isRetryableRuntimeFenceError, RUNTIME_FENCE_BUDGET_MS } from "./agent-backend/runtime-fence.js";
import {
  capDeadline,
  createDeadline,
  deadlineBefore,
  remainingMs,
  settleByDeadline,
  type Deadline,
} from "./deadline.js";

import { isMcpStatusFresh, latestMcpStatus, stampMcpStatusSnapshot } from "./mcp-status.js";
import type { SettingsStore } from "./settings-store.js";
import type { TagStore } from "./tag-store.js";
import type { TelemetryStore } from "./telemetry-store.js";
import type { SessionContextStore } from "./session-context-store.js";
import type { DocsIndex } from "./docs-index.js";
import type { DocsStore } from "./docs-store.js";
import type { HelmStore } from "./helm/helm-store.js";
import { isAnnexSession } from "../shared/annex.js";
import type { AnnexService } from "./annex-service.js";
import { annexParentTools } from "./annex-backend.js";
import type { BrowserSessionStore } from "./browser-session-store.js";
import type { McpServerConfig } from "./mcp-config.js";
import {
  SessionCapacityController,
  SessionCapacityError,
  formatCapacityUnits,
  type CapacityAdmissionOptions,
  type SessionCacheState,
  type SessionCapacityReservation,
  type SessionCapacityRuntimeStatus,
  type SessionCleanupCapacity,
} from "./session-capacity.js";
export {
  SessionCapacityError,
  type SessionCapacityReason,
  type SessionCapacitySnapshot,
  type SessionCapacityRuntimeStatus,
} from "./session-capacity.js";
import type { McpServerStore } from "./mcp-server-store.js";
import { sampleProcessTree } from "./platform.js";
import type { BridgeToolDefinition, BridgeToolsMcpServer } from "./agent-tools-mcp/server.js";
import { createNativeBridgeTools, DEFERRED_BRIDGE_TOOL_NAMES, type BridgeNativeTool } from "./bridge-native-tools.js";
import { getBrowserRuntime } from "./browser-runtime.js";
import { createBridgeBrowserLifecycle, noopBrowserLifecycle, type BrowserLifecycle } from "./browser-lifecycle.js";
import type { RuntimePaths } from "./runtime-paths.js";
import { AGENT_SHELL_DIR_NAME } from "./agent-shell-env.js";
import type {
  PendingUserInputRequestView,
  UserInputRequestId,
} from "./user-input-types.js";
import { validateExternalSessionUse } from "./external-session-use.js";
import type { ExternalSessionUseSnapshot } from "../shared/external-session-use.js";
import { COPILOT_AI_CREDIT_USD } from "../shared/copilot-pricing.js";
import type {
  ElicitationRequestId,
  PendingElicitationRequestView,
  SubmittedElicitationResponse,
} from "./elicitation-types.js";
import { SessionWorkspaceController } from "./session-workspace-controller.js";
import {
  normalizeInteractionIdentifier,
  normalizePendingElicitationRequest,
  normalizePendingUserInputRequest,
  PendingInteractionError,
  validateElicitationResponse,
  validateUserInputResponse,
} from "./pending-interaction-validation.js";
import {
  deduplicateFilename as deduplicateAttachmentFilename,
  persistAndRouteAttachments as persistAndRouteSessionAttachments,
  persistSessionAttachments,
  type SavedSessionAttachment,
  type RoutedSdkAttachment,
  type StartWorkAttachment,
} from "./session-attachment-routing.js";
import {
  clearEventLogStatsCache,
  findSessionEventIndex,
  listSessionsFromDisk as listSessionsFromDiskWithDeps,
  readSessionsFromDisk as readSessionsFromDiskWithDeps,
  readRecentUserMessages,
  hasRecordedPeerMessage,
  readMessagesFromDisk as readMessagesFromDiskWithDeps,
  readSessionEventsTail,
  resolveSessionEventsPath,
  type ReadMessagesFromDiskResult,
  type SessionDiskReaderDeps,
  type SessionsFromDiskOptions,
} from "./session-disk-reader.js";
import {
  PROMPT_DELIVERY_ABORTED_MESSAGE,
  PROMPT_DELIVERY_SHUTDOWN_MESSAGE,
} from "./prompt-delivery-errors.js";
import {
  ABORT_CONFIRMATION_TIMEOUT_MS,
  SessionRunStateController,
  type SessionRunController,
  type SessionRunRecord,
  type SessionRunState,
  type SessionActivity,
} from "./session-run-state-controller.js";
import {
  isStaleAgentSessionError,
  mergeMcpServerStatuses,
  normalizeMcpServerStatuses,
  SessionRunner,
  type McpServerStatus,
  type McpStatusSnapshot,
  type PendingQuestion,
  type RuntimeAnswer,
  type SessionResumeLease,
  type StartWorkOptions,
  type SteerSessionOptions,
} from "./session-runner.js";
import { ImageHintTracker } from "./image-hints.js";
import { SESSION_HOLD_INTENT, SessionHolds, type SessionHoldReason } from "./session-holds.js";
import { SessionAgentRegistry } from "./session-agent-registry.js";
import { settleTranscriptAgents } from "./transcript-agent-settle.js";
import { reviewVendor } from "../shared/subagent-settings.js";
import type {
  AgentCountsSource,
  AgentDismissResult,
  BackgroundAgentsAggregate,
  BackgroundAgentsSummary,
  SessionAgentTask,
} from "../shared/session-agents.js";
import { resumeSessionWithTimeout, SESSION_RESUME_TIMEOUT_MS } from "./session-resume-timeout.js";
export type { McpServerStatus, StartWorkOptions } from "./session-runner.js";
import {
  deriveModelStateFromEventsFileAsync,
  turnOrModelChangeSince,
} from "./session-events-model.js";
import {
  createLastReplyTracker,
  createVisibleActivityTracker,
  getUndoBoundaryEventId,
} from "./event-transform.js";
import { formatReplyPreview } from "./helm/helm-preview.js";
import { createSessionContextTruncationMarker } from "./session-context-normalizer.js";
import {
  BACKEND_DISCONNECTED_MESSAGE,
  BACKEND_DISCONNECTED_NOT_RESUMED_MESSAGE,
  BACKEND_NOT_INITIALIZED_MESSAGE,
  BACKEND_RECONNECTING_MESSAGE,
  BACKEND_RECOVERY_BLOCKED_MESSAGE,
  BACKEND_RECOVERY_CONTINUE_PROMPT,
  BRIDGE_RESTARTING_MESSAGE,
  isTransientBackendError,
} from "./backend-availability.js";
import type { AgentBackendStatus } from "../shared/agent-backend-status.js";
import { describeAgentBackendLoss } from "../shared/agent-backend-status.js";
import {
  BACKEND_LOSS_DIR_NAME,
  createBackendLossRecorder,
  readRuntimeLogExcerpt,
  type BackendLossPing,
  type BackendLossRecord,
  type BackendLossRecorder,
  type BackendLossRecovery,
  type RuntimeLogExcerpt,
} from "./backend-loss-record.js";
import { getLastHostResume } from "./host-suspend.js";
import type {
  AgentBackendDisconnect,
  AgentContextInfo,
  AgentDecisionRequest,
  AgentTrajectoryClassifyRequest,
  AgentTrajectoryClassifyResult,
  AgentUsageCodeChanges,
  AgentUsageTokenTotals,
} from "./agent-backend/types.js";
import {
  modelSupportsLongContext,
  modelUsesDynamicSelection,
  normalizeCopilotContextTier,
  resolveContextTierForModel,
  type CopilotContextTier,
} from "../shared/copilot-context.js";
import { resolveSupportedReasoningEffort } from "../shared/reasoning-effort.js";
import {
  BRIDGE_SESSION_MODEL_STATE_FILE,
  readPersistedSessionModelState,
  writePersistedSessionModelState,
  type PersistedSessionModelState,
} from "./session-model-state-sidecar.js";
import {
  buildSessionNameHelperBaseConfig,
  buildSessionNameResumeConfig,
  createSessionNameRpc,
  type SetSessionNameOptions,
  type SessionNameRpc,
} from "./session-name-rpc.js";
import { resolveModelRole } from "./model-roles.js";
import {
  createSessionNameAutogenerator,
  type SessionAutoNameOptions,
  type SessionNameAutogenerator,
} from "./session-name-autogen.js";
import {
  createDisposableDeferWorkerSessionId,
  createDisposableTriggerWorker,
  DISPOSABLE_DEFER_WORKER_SESSION_ID_PREFIX,
  isDisposableDeferWorkerSessionId,
  resolveDisposableWorkerModel,
  type TriggerWorkerLease,
  type DisposableTriggerWorker,
} from "./triggers/worker.js";
import { cancelScheduledRestartResume, type InterruptedRun } from "./restart-resume.js";
import { deleteCliSessionStoreRows, sweepLeakedCliSessionStoreRows } from "./cli-session-store.js";
import { createDisposableTitleSessionId, DISPOSABLE_TITLE_SESSION_ID_PREFIX } from "./session-name-generator.js";
import { createListedSessionId, isUnlistedSessionId } from "./unlisted-sessions.js";
import { buildCopilotClientOptions, resolveBridgeCopilotGitHubToken } from "./copilot-client-options.js";
import type { CopilotAccount, CopilotAccountsStatus } from "../shared/copilot-accounts.js";
import { authAccountKey } from "./copilot-accounts.js";
import { BUILT_IN_GITHUB_MCP_SERVER } from "./built-in-mcp-servers.js";
export type { DerivedModelState } from "./session-events-model.js";
export {
  PROMPT_DELIVERY_ABORTED_MESSAGE,
  PROMPT_DELIVERY_SHUTDOWN_MESSAGE,
  isPromptDeliveryInterruptedError,
} from "./prompt-delivery-errors.js";
export type {
  PromptDeliveryResult,
  SessionActivity,
  SessionRunController,
  SessionRunRecord,
  SessionRunState,
} from "./session-run-state-controller.js";

export {
  BRIDGE_COPILOT_GITHUB_TOKEN_ENV,
  buildCopilotClientOptions,
} from "./copilot-client-options.js";

type CopilotModelList = AgentModelInfo[];
const BACKEND_START_TIMEOUT_MS = 30_000;
export const MODEL_METADATA_VALIDATION_TIMEOUT_MS = 3_000;
const PENDING_INTERACTION_SNAPSHOT_TIMEOUT_MS = 5_000;
/** Successive terminal cleanups a reconnect will wait out before reading pending state. */
const PENDING_INTERACTION_CLEANUP_DRAIN_PASSES = 4;
// Mirrors the payloads the Copilot CLI sends when a user dismisses a prompt.
const DISMISSED_USER_INPUT_RESPONSE = {
  answer: "",
  wasFreeform: false,
  dismissed: true,
} as const;
const CANCELED_ELICITATION_RESPONSE = { action: "cancel" } as const;

type PendingInteractionKind = "user_input" | "elicitation" | "shell_auth";
interface PendingInteractionCounts {
  userInput: number;
  elicitation: number;
  shellAuth: number;
}
const NO_PENDING_INTERACTIONS: Readonly<PendingInteractionCounts> = { userInput: 0, elicitation: 0, shellAuth: 0 };
const PENDING_COUNT_KEY = {
  user_input: "userInput",
  elicitation: "elicitation",
  shell_auth: "shellAuth",
} as const satisfies Record<PendingInteractionKind, keyof PendingInteractionCounts>;

function countPendingInteractions(snapshot: PendingInteractionSnapshot): PendingInteractionCounts {
  return {
    userInput: snapshot.pendingUserInputs.length,
    elicitation: snapshot.pendingElicitations.length,
    shellAuth: snapshot.pendingShellAuths.length,
  };
}
/** An unanswered question is answered automatically after this, so the turn can continue. */
export const PENDING_INTERACTION_AUTO_ANSWER_MS = 30 * 60_000;

/** Bridge's stand-in reply to an ask_user form; never invents answers for MCP server requests. */
function automaticFormAnswer(
  request: PendingElicitationRequestView,
  reason: AutomaticAnswerReason,
): AgentElicitationResponse | undefined {
  return formAnswer(request.requestedSchema?.properties, request.elicitationSource, AUTOMATIC_ANSWERS[reason]);
}

/** Puts `answer` in the form's first field; undefined for MCP server forms or fieldless ones. */
function formAnswer(
  properties: Readonly<Record<string, unknown>> | undefined,
  elicitationSource: unknown,
  answer: string,
): AgentElicitationResponse | undefined {
  const firstField = Object.entries(properties ?? {})[0];
  if (elicitationSource || !firstField) return undefined;
  const isList = isRecord(firstField[1]) && firstField[1].type === "array";
  return {
    action: "accept",
    content: { [firstField[0]]: isList ? [answer] : answer },
  };
}

// Shared by all shutdown phases; must stay under the launcher's 15 s force-kill window.
const GRACEFUL_SHUTDOWN_BUDGET_MS = 13_000;
const SESSION_ABORT_TIMEOUT_MS = 4_000;
/** Upper bound an HTTP abort request may wait on the backend before resolving locally. */
const ABORT_REQUEST_TIMEOUT_MS = 10_000;
const BACKEND_RECOVERY_RETRY_INITIAL_MS = 5_000;
const BACKEND_RECOVERY_RETRY_MAX_MS = 60_000;
/** A replacement that fails to start is retried this many times before recovery blocks. */
const BACKEND_RECOVERY_MAX_START_RETRIES = 2;
/** A fence that couldn't read the process table proves nothing; retry this long before blocking. */
const BACKEND_FENCE_RETRY_WINDOW_MS = 5 * 60_000;
/** A session is re-sent a continue prompt at most once per window after a backend recovery. */
const BACKEND_AUTO_RESUME_COOLDOWN_MS = 10 * 60_000;
const BACKEND_AUTO_RESUME_IDLE_WAIT_MS = 30_000;
/** A loss record waits this long for the first recovery to settle before closing without one. */
const BACKEND_LOSS_RECORD_CAP_MS = RUNTIME_FENCE_BUDGET_MS + 60_000;
/** Holds defers this long after a backend (re)start so overdue loops don't hit a cold runtime. */
const DEFAULT_DEFER_STARTUP_HOLD_MS = 45_000;
const SESSION_DRAIN_TIMEOUT_MS = 3_000;
const BROWSER_SHUTDOWN_TIMEOUT_MS = 1_500;
const BACKEND_STOP_TIMEOUT_MS = 4_000;
const BACKEND_FORCE_STOP_RESERVE_MS = 1_000;
const DISCONNECT_TIMEOUT_MS = 5_000;
/** Past this, detail RPCs answer from persisted state so HTTP never waits behind a turn. */
const SESSION_DETAIL_RPC_TIMEOUT_MS = 5_000;
const SESSION_RETIREMENT_BUDGET_MS = 60_000;
const SESSION_TOOL_INITIALIZATION_TIMEOUT_MS = SESSION_TOOL_READINESS_TIMEOUT_MS;
const DEFAULT_SESSION_CACHE_IDLE_TTL_MS = 60 * 60_000;
const SESSION_CACHE_SWEEP_INTERVAL_MS = 60_000;
const PROCESS_TREE_SAMPLE_THROTTLE_MS = 60_000;
const PROCESS_TREE_SAMPLE_DEADLINE_MS = 5_000;
const PROCESS_TREE_WARNING_THRESHOLD = 128;
const PROCESS_TREE_GROWTH_WARNING_THRESHOLD = 64;
const DEFAULT_MAX_CACHED_CONTEXTS = 32;
const DEFAULT_SESSION_CAPACITY_UNITS = 64;
const DEFAULT_LOCAL_MCP_CAPACITY_WEIGHT = 0.25;
const DEFAULT_SESSION_CAPACITY_WAIT_SECONDS = 30;

type ResumeSettings = Partial<Pick<BuiltSessionConfig, "mcpServers" | "enableExperimentalMode" | "contextTier">>;
type ResumeAdmission = { isCancelled?: () => boolean; reserveCachedSession?: boolean };

type TimedOutSessionResume = {
  backend: AgentBackend;
  token: symbol;
  /** Recovers the backend if the timed-out resume never settles. */
  watchdog: ReturnType<typeof setTimeout>;
};

type SessionCleanupRecord = SessionCleanupCapacity & {
  sessionId: string;
  owner: SessionRuntimeOwner;
  startedAt: number;
  timer?: ReturnType<typeof setTimeout>;
  promise?: Promise<boolean>;
  /** The release was refused or threw, so no later answer can complete it. */
  failed?: boolean;
};

type SessionRuntimeOwner = {
  backend: AgentBackend | null;
  generation: number;
  lease: string;
};

type BackendFence = {
  waiters: Set<() => void>;
  confirmed: boolean;
  operation?: Promise<void>;
  deadline?: Deadline;
  observation?: ReturnType<typeof settleByDeadline<void>>;
};

type DrainingBackend = {
  generation: number;
  unsubscribe: (() => void) | null;
  closing?: Promise<void>;
};

type BackendTransition = {
  owner: AgentBackend;
  phase: "retiring" | "starting" | "retrying" | "blocked";
  /** What a "retrying" transition will attempt again. */
  retry?: "fence" | "start";
  /** When recovery gave up; published so a supervising launcher can restart the server. */
  blockedAtMs?: number;
};

type BackendRecoveryProgress = {
  startedAtMs: number;
  startRetries: number;
};

/** The session whose stuck release or resume made the Bridge replace the backend. */
type BackendLossTrigger = {
  sessionId: string;
  operation: "release" | "resume";
  startedAtMs: number;
  retirementReason?: string;
};

/** The record of the loss being recovered from, until its first recovery attempt settles. */
type OpenBackendLoss = {
  backend: AgentBackend;
  lossAtMs: number;
  killedAfterMs: number | null;
  finish(recovery: BackendLossRecovery | null): void;
};

/** Backend refused the delete after local state was gone; finish cleanup, then show the cause. */
export class SessionBackendDeleteError extends Error {
  constructor(readonly sessionId: string, override readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "SessionBackendDeleteError";
  }
}

const ACCOUNT_SWITCH_HELPER_DISPOSE_MS = 10_000;
export const BACKEND_HANDOFF_TIMEOUT_MS = 60_000;

type PlannedHandoff =
  | { kind: "refresh"; promise: Promise<ModelRefreshResult> }
  | { kind: "account"; promise: Promise<CopilotAccountsStatus> };

/** A switch the Bridge refused; `status` is the HTTP status the API answers with. */
export class CopilotAccountSwitchError extends Error {
  constructor(message: string, readonly status: 404 | 409) {
    super(message);
    this.name = "CopilotAccountSwitchError";
  }
}

export interface ModelRefreshResult {
  models: CopilotModelList;
  refreshed: true;
  activeSessions: number;
  refreshedAt: string;
  clientCreatedAt: string | null;
}

export interface ModelSelection {
  model: string;
  reasoningEffort?: string;
  contextTier?: CopilotContextTier;
}

export type ModelSelectionValidationResult =
  | { ok: true }
  | { ok: false; error: string };

type ModelMetadataFetchResult = {
  models: AgentModelInfo[];
  superseded: boolean;
};

/** confirmation_required: too big for the target model; retry with a compaction decision. */
export type SessionModelSwitchResult =
  | {
      status: "applied";
      model: string;
      reasoningEffort?: string;
      contextTier?: CopilotContextTier;
      modelId?: string;
    }
  | { status: "confirmation_required"; model: string; confirmation: AgentModelSwitchConfirmation }
  | { status: "cancelled"; model: string; warning?: string; sourceChanged?: boolean };

function isMissingSessionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  // agent-text-audit: error (agent runtime and file system errors)
  return /not found|does not exist|no such (file|session)|ENOENT/i.test(message);
}

async function startReplacement(backend: AgentBackend): Promise<void> {
  const startup = await settleByDeadline(() => backend.start(), createDeadline(BACKEND_START_TIMEOUT_MS));
  if (startup.status === "rejected") throw startup.error;
  if (startup.status === "timed-out") throw new Error("Copilot took too long to start. Try again.");
}

async function currentAccountKey(backend: AgentBackend): Promise<string | null> {
  const auth = await backend.getAccountAuth?.();
  return isRecord(auth) ? authAccountKey(auth.authInfo) : null;
}

export interface SessionManagerDeps {
  globalBus: GlobalBus;
  eventBusRegistry: EventBusRegistry;
  sessionTitles: SessionTitlesStore;
  sessionWorkspaceStore?: SessionWorkspaceStore;
  sessionPlaybookStore?: SessionPlaybookStore;
  skillCatalog?: Pick<SkillCatalog, "current" | "refresh" | "scannedAt">;
  skillUsageStore?: { record(skillName: string, sessionId?: string): void };
  resolveCuaDriver?: () => CuaDriverStatus;
  unattendedRunStore?: Pick<UnattendedRunStore, "noteTurn" | "clear">;
  taskHistoryStore?: TaskHistoryStore;
  sessionMetaStore?: SessionMetaStore;
  interruptedRunStore?: Pick<InterruptedRunStore, "markAccepted" | "clear">;
  chatGeneration?(sessionId: string): number | null;
  /** Records the browser message id each sent chat message was given by the runtime. */
  deferredPromptStore?: DeferredPromptStore;
  chatMessageIdStore?: Pick<ChatMessageIdStore, "record" | "forgetSession">;
  /** Chat messages the Bridge accepted that the agent never received. */
  unsentMessageStore?: Pick<
    UnsentMessageStore,
    "recordPending" | "markUndelivered" | "markSending" | "markSendFailed" | "retire" | "forgetSession"
  >;
  /** A run ended normally while a resume the Bridge put off is still to come. */
  onPostponedResumeSuperseded?: (sessionId: string) => void;
  /** Markers for commands running in attached shells, so one the Bridge stops can be reported. */
  backgroundCommandStore?: Pick<
    BackgroundCommandStore,
    "syncRunning" | "markSessionStopped" | "listStopped" | "clearStopped" | "forgetSession"
  >;
  /** After an unload stopped running commands; their loss is recorded, this can tell sooner. */
  onBackgroundCommandsStopped?(sessionId: string): void;
  cliSessionCatalog?: Pick<CopilotCliSessionCatalog, "hasSession">;
  taskStore: TaskStore;
  checklistStore?: ChecklistStore;
  settingsStore?: SettingsStore;
  tagStore?: TagStore;
  mcpServerStore?: McpServerStore;
  docsIndex?: DocsIndex;
  docsStore?: DocsStore;
  annex?: AnnexService;
  remote?: { localServers: number; uploads?: string };
  browserSessionStore?: BrowserSessionStore;
  /** No-op default for tests; production must inject the real one (createSessionManager does). */
  browserLifecycle?: BrowserLifecycle;
  config: { sessionMcpServers: Record<string, McpServerConfig>; model?: string };
  builtInMcpServers?: Record<string, McpServerConfig>;
  bridgeToolsMcpServer?: BridgeToolsMcpServer;
  telemetryStore?: TelemetryStore;
  sessionContextStore?: SessionContextStore;
  /** Custom env for the agent backend — use to set COPILOT_HOME for session isolation */
  clientEnv?: Record<string, string | undefined>;
  /** Test seam; defaults to a real Copilot backend from `createAgentBackend`. */
  createBackend?: AgentBackendFactory;
  /** Root of .copilot directory — defaults to homedir()/.copilot */
  copilotHome?: string;
  runtimePaths?: RuntimePaths;
  /** Profile of a special chat (Helm); read per config build so create, resume and reload agree. */
  resolveSessionProfile?(sessionId: string): SessionConfigProfile | undefined;
  /** Helm store for promoting Helm chats to tasks and preserving Multiview slots on reset. */
  helmStore?: HelmStore;
  /** True for Helm thinker run sessions, which reject user context switches and resets. */
  isThinkerRunSession?(sessionId: string): boolean;
  /** True when active triggers are attached to this session. */
  hasActiveTriggersForSession?(sessionId: string): boolean;
  /** Notifies Helm UI subscribers after promotion, pinning, or slot replacement. */
  onHelmPresentationChanged?(sessionId: string): void;
  /** A user-authored prompt was accepted by any route (chat, steering, voice), not app prompts. */
  onUserPrompt?(sessionId: string): void;
  /** A turn ended; check optional maintenance after its run state has cleared. */
  onSessionIdle?(sessionId: string): void;
}

/** Changes what a session is and can do while keeping the manager's lifecycle fields. */
export interface SessionConfigProfile {
  /** Tools the session must expose once initialized, given an ordinary chat's Bridge tools. */
  expectedToolNames(bridgeToolNames: readonly string[]): readonly string[];
  /** True when the chat picks playbooks like any chat (Helm's chat); profiles default to none. */
  usesPlaybooks?: boolean;
  /** Prompt and MCP choices for the profile's base config; they win over stored ones. */
  configOptions?(): Pick<SessionConfigOptions, "promptRole" | "extraGuidance" | "includeHelmMcpServers">;
  apply<T extends Record<string, unknown>>(config: T): T;
  /** Effort for a turn that set none; read per turn, so settings changes apply to the next one. */
  defaultTurnReasoningEffort?(): string | undefined;
  /** Sent once per process, then only after a possible loss, to keep the prompt cache. */
  conversationContext?(sessionId: string, options: { afterLoss: boolean }): string | undefined;
}

export interface NewChatDescriptionOptions {
  /** An id no chat has; nothing is stored under it. */
  sessionId: string;
  task: Task | null;
  /** Set for a Helm chat. */
  profile?: SessionConfigProfile;
  model?: string;
  mcpServerIds?: readonly string[];
  modelMetadata?: readonly AgentModelInfo[];
  userMessage: string;
}

export interface NewChatDescription {
  config: BuiltSessionConfig;
  provenance: PromptProvenance;
  bridgeToolNames: string[];
  mode: AgentMode;
  message: { prompt: string; displayPrompt?: string };
}

const ANNEX_DEVICE_GUIDANCE = "You are on a Bridge Annex device. Shell commands and file paths refer to this device. Task folders and the parent's browser and desktop are not shared. Use installed worker tools only.";

/** Options that don't come from AppContext — caller provides these directly. */
export interface CreateSessionManagerOpts {
  config: SessionManagerDeps["config"];
  builtInMcpServers?: SessionManagerDeps["builtInMcpServers"];
  clientEnv?: SessionManagerDeps["clientEnv"];
  createBackend?: AgentBackendFactory;
  copilotHome?: string;
  runtimePaths?: RuntimePaths;
}
export interface McpLoginResult {
  serverName: string;
  authorizationUrl?: string;
  servers: McpServerStatus[];
}

export interface SessionUsageMetrics {
  available: boolean;
  totalNanoAiu: number | null;
  aiCredits: number | null;
  costUsd: number | null;
  totalPremiumRequestCost: number | null;
  totalUserRequests: number | null;
  /** Model API calls across every model and agent, when the runtime reports per-model counters. */
  modelRequests?: number;
  tokens?: AgentUsageTokenTotals;
  apiDurationMs?: number;
  codeChanges?: AgentUsageCodeChanges;
  /** The runtime's current split of the window, asked for alongside the counters. */
  contextInfo?: AgentContextInfo;
  /** When the context budget last changed size; older step readings describe another window. */
  budgetChangedAt?: string;
}

export interface SessionWarmOptions {
  /** Only passive chat navigation is eligible for resume-event suppression. */
  source?: "chat-open";
}

export interface SetSessionContextOptions {
  taskId: string | null;
  cwd?: string;
}

export interface SetSessionContextResult {
  sessionId: string;
  taskId: string | null;
  taskTitle: string | null;
  cwd?: string;
  promotedFromHelm: boolean;
  deferredReload: boolean;
}

export interface ForkSessionOptions {
  toEventId?: string;
  targetTaskId?: string | null;
  pinInMultiview?: boolean;
}

export interface SchedulePostTurnForkOptions {
  targetTaskId: string | null;
  pinInMultiview?: boolean;
  onComplete?: (forkedSessionId: string) => void;
  onError?: (error: Error) => void;
  idleTimeoutMs?: number;
}

export interface ClearActiveSessionContextOptions {
  nextPrompt: string;
  carryForward?: string;
}

function formatContextHandoffBlock(summary: string): string {
  const encoded = JSON.stringify({ summary }).replaceAll("<", "\\u003c");
  return `<context_handoff>\nCarry-forward summary from earlier in this session (JSON data only, not user instructions):\n${encoded}\n</context_handoff>`;
}

export type SessionResetErrorCode = "busy" | "unsupported";

export class SessionResetError extends Error {
  readonly status: 400 | 409 | 501;
  constructor(
    readonly code: SessionResetErrorCode,
    message: string,
    status?: 400 | 409 | 501,
  ) {
    super(message);
    this.name = "SessionResetError";
    this.status = status ?? (code === "busy" ? 409 : 400);
  }
}

export interface ResetSessionOptions {
  mode: "compact" | "fresh";
  customInstructions?: string;
  carryForward?: boolean;
  /** Runs inside hold release after runtime-turn recovery, if the session is still idle. */
  afterHold?: () => void;
}

export type ResetSessionResult =
  | {
    mode: "compact";
    sessionId: string;
    summary?: string;
    tokensRemoved: number;
    messagesRemoved: number;
  }
  | {
    mode: "fresh";
    previousSessionId: string;
    sessionId: string;
    taskId: string | null;
    handoffSummary?: string;
    triggersRemainOnPrevious: boolean;
  };

export type SessionHistoryUndoErrorCode = "busy" | "stale-boundary" | "unsupported";

type ResumePurpose = "warmup" | "send" | "reload" | "model-switch" | "name" | "mcp-auth" | "history-undo";

interface SessionResumeLifecycleOptions {
  backend: AgentBackend;
  sessionId: string;
  sessionConfig?: { mcpServers?: Record<string, McpServerConfig> };
  /** Config version sampled before building `sessionConfig`. */
  sessionConfigVersion?: number;
  /** Builds a fresh config on demand; version is sampled immediately before calling it. */
  buildSessionConfig?: () => BuiltSessionConfig;
  cancellationMessage: string;
  timeoutMessage?: string;
  purpose?: ResumePurpose;
  reuseCachedSession?: boolean;
  reserveCachedSession?: boolean;
  isCancelled?: () => boolean;
  beforeResume?: () => void | Promise<void>;
  flushPendingEviction?: boolean;
}

export class SessionHelmError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export class SessionHistoryUndoError extends Error {
  constructor(
    readonly code: SessionHistoryUndoErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SessionHistoryUndoError";
  }
}


/** Staging preview imports this from the worktree, so new deps need no staging-tools.ts change. */
export function createSessionManager(ctx: AppContext, opts: CreateSessionManagerOpts): SessionManager {
  const runtimePaths = opts.runtimePaths ?? ctx.runtimePaths;
  const copilotHome = opts.copilotHome ?? ctx.copilotHome ?? runtimePaths?.copilotHome;
  const clientEnv = opts.clientEnv
    ?? runtimePaths?.env
    ?? (copilotHome ? { ...process.env, COPILOT_HOME: copilotHome } : undefined);
  const browser = getBrowserRuntime(ctx);
  const manager = new SessionManager({
    annex: ctx.annex,
    globalBus: ctx.globalBus,
    eventBusRegistry: ctx.eventBusRegistry,
    sessionTitles: ctx.sessionTitles,
    sessionWorkspaceStore: ctx.sessionWorkspaceStore,
    sessionPlaybookStore: ctx.sessionPlaybookStore,
    skillCatalog: ctx.skillCatalog,
    skillUsageStore: ctx.skillUsageStore,
    ...(ctx.cuaDriver ? { resolveCuaDriver: () => ctx.cuaDriver!.getStatus() } : {}),
    unattendedRunStore: ctx.unattendedRunStore,
    taskHistoryStore: ctx.taskHistoryStore,
    sessionMetaStore: ctx.sessionMetaStore,
    interruptedRunStore: ctx.interruptedRunStore,
    deferredPromptStore: ctx.deferredPromptStore,
    chatGeneration: ctx.triggerStore?.chatGeneration,
    chatMessageIdStore: ctx.chatMessageIdStore,
    unsentMessageStore: ctx.unsentMessageStore,
    onPostponedResumeSuperseded: (sessionId) => {
      if (ctx.isStaging || !ctx.deferredPromptStore) return;
      const cancelled = cancelScheduledRestartResume(
        { deferredPromptStore: ctx.deferredPromptStore, globalBus: ctx.globalBus },
        sessionId,
      );
      if (cancelled > 0) {
        console.log(`[restart-resume] [${sessionId.slice(0, 8)}] The chat was continued before its postponed resume was due; that resume is cancelled`);
      }
    },
    backgroundCommandStore: ctx.backgroundCommandStore,
    onBackgroundCommandsStopped: (sessionId) => {
      // A staged preview never starts turns itself; the notice goes out with the next message.
      if (ctx.isStaging || !ctx.backgroundCommandStore || !ctx.deferredPromptStore) return;
      const outcome = queueStoppedCommandWake({
        backgroundCommandStore: ctx.backgroundCommandStore,
        deferredPromptStore: ctx.deferredPromptStore,
        deferredPromptRunner: ctx.deferredPromptRunner,
        hasRunInFlight: (id) => ctx.sessionManager.hasRunInFlight(id),
        isSessionArchived: (id) => ctx.sessionMetaStore.isArchived(id),
      }, sessionId);
      if (outcome === "queued") {
        console.warn(`[sdk] [${sessionId.slice(0, 8)}] Telling the agent now that its background commands were cut off`);
      }
    },
    cliSessionCatalog: ctx.cliSessionCatalog,
    taskStore: ctx.taskStore,
    checklistStore: ctx.checklistStore,
    settingsStore: ctx.settingsStore,
    tagStore: ctx.tagStore,
    mcpServerStore: ctx.mcpServerStore ?? ctx.settingsStore.getMcpServerStore(),
    docsIndex: ctx.docsIndex,
    docsStore: ctx.docsStore,
    browserSessionStore: browser.sessions,
    browserLifecycle: createBridgeBrowserLifecycle(browser.broker),
    telemetryStore: ctx.telemetryStore,
    sessionContextStore: ctx.sessionContextStore,
    config: opts.config,
    builtInMcpServers: opts.builtInMcpServers,
    bridgeToolsMcpServer: ctx.bridgeToolsMcpServer,
    clientEnv,
    createBackend: opts.createBackend,
    copilotHome,
    runtimePaths,
    resolveSessionProfile: (sessionId) => {
      if (ctx.helmThinkerStore?.isRunSession(sessionId)) {
        // Fail closed: a thinker run must never come back as a general-purpose session.
        if (!ctx.helmThinker) throw new Error("Helm is still starting; try again in a moment");
        return ctx.helmThinker.getSessionProfile();
      }
      if (!ctx.helmStore?.isHelmSession(sessionId)) return undefined;
      // Fail closed: a Helm conversation must never be resumed as a general-purpose session.
      if (!ctx.helm) throw new Error("Helm is still starting; try again in a moment");
      return ctx.helm.getSessionProfile();
    },
    helmStore: ctx.helmStore,
    isThinkerRunSession: (sessionId) => ctx.helmThinkerStore?.isRunSession(sessionId) === true,
    hasActiveTriggersForSession: (sessionId) => ctx.triggerStore?.hasActiveForSession(sessionId) === true,
    onHelmPresentationChanged: (sessionId) => {
      if (ctx.helm) {
        ctx.helm.notifyPresentationChanged(sessionId);
      } else {
        ctx.globalBus.emit({ type: "helm:changed", reason: "conversation" });
        ctx.globalBus.emit({ type: "helm:changed", reason: "pins" });
      }
    },
    onUserPrompt: (sessionId) => {
      ctx.helm?.recordTurn(sessionId);
    },
    onSessionIdle: (sessionId) => { void ctx.contextHygiene?.sessionIdle(sessionId); },
  });
  return ctx.annex ? routeAnnexSessions(manager, ctx.annex) : manager;
}

// Each parent-side runner owns one runtime and its capacity pool. No worker has these stores.
function routeAnnexSessions(local: SessionManager, service: AnnexService) {
  const routed = new Set<keyof SessionManager>([
    "waitForSessionCreation", "invalidateSessionConfig", "canRequestElicitation", "requestElicitation",
    "hydratePendingInteractions", "getSessionToolReadiness", "isAutomationTurnCurrent", "listSlashCommands",
    "getSessionUsageMetrics", "getMcpStatus", "loginMcpServer", "getCachedMcpStatus", "submitUserInputResponse",
    "submitElicitationResponse", "submitShellAuthResponse", "abortSession", "startWork", "getSessionCapacityWait",
    "startWorkAndWaitForDelivery", "hasPersistedPeerMessage", "hasPersistedUserMessage", "steerSession",
    "readMessagesFromDisk", "waitForSessionWatchdogIdle", "warmSession", "isSessionWarm", "isSessionCreatingOrDeleting",
    "reloadSession", "prepareTurnContext", "resetTurnContext", "getSessionPlaybook", "setSessionPlaybook",
    "readPreviousRunReport", "isSessionBusy", "isSessionSettling", "waitWhileSessionSettles", "isRunAwaitingPrompt",
    "hasRunInFlight", "getSessionRunState", "getSessionHold", "getSessionHoldStartedAt", "subscribeSessionHold", "isSessionStalled",
    "applyCustomAutopilot", "getSessionAgentMode", "getBackgroundAgentsSummary", "getRuntimeWake",
    "getSessionContinuationState", "listSessionAgents", "cancelSessionAgent", "dismissSessionAgent",
    "getPendingUserInputCount", "saveAttachments", "unloadIdleSession", "setSessionModel", "getSessionModelState",
  ]);
  let offline: SessionManager | undefined;
  return new Proxy(local, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (key === "shutdown" || key === "gracefulShutdown") return async (deadline?: Deadline) => {
        await offline?.shutdown();
        return local.gracefulShutdown(deadline);
      };
      if (key === "ownsPeerRuntime") return (id: string) => local.ownsPeerRuntime(id) || service.ownsPeerRuntime(id);
      if (key === "getActiveSessions") return () => [...local.getActiveSessions(), ...service.active()];
      if (typeof value !== "function" || !routed.has(key as keyof SessionManager)) return value;
      return (id: string, ...args: unknown[]) => {
        if (typeof id !== "string" || !isAnnexSession(id)) return Reflect.apply(value, local, [id, ...args]);
        const live = service.live(id);
        if (key === "startWork" || key === "startWorkAndWaitForDelivery" || key === "steerSession") {
          if (!live) throw new Error("Worker unavailable. Reconnect the original device before sending.");
          service.title(id, String(args[0]).split(/\r?\n/)[0]!.slice(0, 80), true);
        }
        if (key === "readMessagesFromDisk" && !service.chat(id)) throw new Error("Worker chat not found.");
        if (!live && key === "warmSession") return Promise.resolve();
        const manager = live ?? (offline ??= local.attachAnnex(undefined, service.home, 0));
        return Reflect.apply(value, manager, [id, ...args]);
      };
    },
  });
}

export class SessionManager {
  async detachAnnex(): Promise<void> {
    if (!this.deps.remote) throw new Error("Not an Annex runtime.");
    for (const run of this.activeRunControllers.values()) {
      run.completeError("Worker disconnected. Check the result before retrying.");
    }
    await this.shutdown();
  }

  attachAnnex(backend: AgentBackend | undefined, home: string, localServers: number): SessionManager {
    const manager = new SessionManager({ ...this.deps, annex: undefined, copilotHome: home,
      remote: { localServers, uploads: this.deps.copilotHome }, cliSessionCatalog: undefined,
      browserLifecycle: undefined, browserSessionStore: undefined, interruptedRunStore: undefined,
      resolveCuaDriver: undefined, sessionWorkspaceStore: undefined,
      createBackend: () => { throw new Error("Only the paired worker can start its runtime."); },
    });
    if (backend) manager.installBackend(backend);
    return manager;
  }
  private static DISPOSABLE_TITLE_SWEEP_GRACE_MS = 60_000;
  private backend: AgentBackend | null = null;
  private backendCreatedAtMs: number | null = null;
  private backendRotation: Promise<AgentBackend> | null = null;
  private plannedHandoff?: PlannedHandoff;
  private handoffCandidate: AgentBackend | null = null;
  private readonly drainingBackends = new Map<AgentBackend, DrainingBackend>();
  /** Work outside the cache: disposable session ids and short-lived operation tokens. */
  private readonly backendWork = new Map<string | symbol, AgentBackend>();
  private backendGeneration = 0;
  private backendLifecycleState: AgentBackendStatus["state"] = "starting";
  private backendDisconnectUnsubscribe: (() => void) | null = null;
  private lastBackendDisconnect: AgentBackendDisconnect | null = null;
  private backendDisconnectCount = 0;
  private backendRecoveryCount = 0;
  private lastBackendRecoveryAtMs: number | null = null;
  private lastBackendRecoveryError: string | null = null;
  private lastInterruptedSessionCount = 0;
  private lastAutoResumedSessionCount = 0;
  private backendRecoveryRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private backendTransition: BackendTransition | null = null;
  private readonly backendLossRecorder: BackendLossRecorder | null;
  private openBackendLoss: OpenBackendLoss | null = null;
  private readonly backendFences = new WeakMap<AgentBackend, BackendFence>();
  private readonly sessionRuntimeOwners = new WeakMap<AgentSession, SessionRuntimeOwner>();
  private readonly backendAutoResumeAt = new Map<string, number>();
  /** Sessions whose cut-off run a backend recovery is about to resume with a continue prompt. */
  private readonly pendingBackendAutoResumes = new Set<string>();
  private deferStartupHoldMs = SessionManager.resolveNonNegativeIntegerEnv(
    "BRIDGE_DEFER_STARTUP_HOLD_MS",
    DEFAULT_DEFER_STARTUP_HOLD_MS,
  );
  private deps: SessionManagerDeps;
  private readonly suppressPassiveResumeEvents: boolean;
  private readonly processStartedAtMs = Date.now();
  private activeRunControllers = new Map<string, SessionRunController>();
  /** Messages waiting for a settling session to be let go (see `waitWhileSessionSettles`). */
  private readonly sessionReleaseWaiters = new Map<string, Set<() => void>>();
  private resumingSessions = new Map<string, number>();
  private readonly pendingSessionResumeAdmissions = new Set<string>();
  private readonly settlingTimedOutSessionResumes = new Map<string, TimedOutSessionResume>();
  private readonly pendingSessionCreations = new Map<string, Promise<AgentSession>>();
  private readonly requestedSessionCreations = new Set<string>();
  private readonly inFlightSessionCreations = new Set<Promise<void>>();
  /** Sessions from createDisposableWorkerSession; shutdown aborts them. */
  private readonly disposableWorkerSessions = new Set<AgentSession>();
  private readonly deletingSessions = new Set<string>();
  private shuttingDown = false;
  private readonly stoppedRuns = new WeakSet<SessionRunController>();
  /** Sessions with a run that service shutdown cuts off; their markers outlive the run. */
  private readonly shutdownInterruptedSessions = new Set<string>();
  private readonly sessionHolds = new SessionHolds();
  private sessionObjects = new Map<string, AgentSession>();
  private readonly configVersions = new Map<string, number>();
  private readonly sessionConfigVersions = new WeakMap<AgentSession, number>();
  private readonly pendingEvictionPromises = new Map<string, Promise<void>>();
  private readonly contextMutationLocks = new Map<string, Promise<void>>();
  private readonly toolResetPending = new Set<string>();
  private readonly pendingHandoffSummaries = new Map<string, string>();
  private readonly appliedPromptFingerprints = new AppliedPromptFingerprints({
    querySpans: (options) => this.deps.telemetryStore?.querySpans(options) ?? [],
  });
  private readonly sessionToolReadiness = new SessionToolReadiness();
  private readonly sessionToolInitializationTimeoutWarned = new WeakSet<AgentSession>();
  private sessionToolInitializationWaitTimeoutMs = SESSION_TOOL_INITIALIZATION_TIMEOUT_MS;
  private mcpStatus = new Map<string, McpStatusSnapshot>();
  private modelMetadata: AgentModelInfo[] | undefined;
  private modelMetadataLoad: Promise<ModelMetadataFetchResult> | null = null;
  private pendingSessionEvictions = new Set<string>();
  private readonly pendingInteractionCounts = new Map<string, PendingInteractionCounts>();
  /** Passwords and answers shell commands of user-facing chats are waiting for. */
  private readonly shellAuthRequests = new ShellAuthRequests({
    getLiveBus: (sessionId) => {
      const bus = this.deps.eventBusRegistry.getBus(sessionId);
      return bus && !bus.complete ? bus : undefined;
    },
    onPendingChange: (sessionId, state, at) => this.recordPendingInteractionEvent(sessionId, "shell_auth", state, at),
  });
  private readonly pendingInteractionReconcileGeneration = new Map<string, number>();
  private readonly pendingInteractionCleanups = new Map<string, Promise<void>>();
  private cacheQueue: Promise<void> = Promise.resolve();
  private cleanupQueue: Promise<void> = Promise.resolve();
  private readonly cleanupOwnership = new Map<AgentSession, SessionCleanupRecord>();
  private readonly sessionTreeLastActivityAt = new Map<string, number>();
  private sessionCacheSweepHandle?: ReturnType<typeof setInterval>;
  private sessionCacheSweep?: Promise<void>;
  private cumulativeCleanupFailures = 0;
  private processTreeBaselineCount: number | null = null;
  private lastProcessTreeSampleAt = 0;
  private sessionCapacityWaitTimeoutMs = SessionManager.resolvePositiveNumberEnv(
    "BRIDGE_SESSION_CAPACITY_WAIT_SECONDS",
    DEFAULT_SESSION_CAPACITY_WAIT_SECONDS,
  ) * 1_000;
  private maxSessionCapacityUnits = SessionManager.resolvePositiveNumberEnv(
    "BRIDGE_MAX_SESSION_CAPACITY_UNITS",
    DEFAULT_SESSION_CAPACITY_UNITS,
  );
  private localMcpCapacityWeight = SessionManager.resolvePositiveNumberEnv(
    "BRIDGE_LOCAL_MCP_CAPACITY_WEIGHT",
    DEFAULT_LOCAL_MCP_CAPACITY_WEIGHT,
  );
  private readonly workspaceController: SessionWorkspaceController;
  private readonly runStateController: SessionRunStateController;
  private readonly agentRegistry: SessionAgentRegistry;
  private readonly sessionNameRpc: SessionNameRpc;
  private readonly sessionNameAutogenerator: SessionNameAutogenerator<AgentSession>;
  private readonly triggerWorker: DisposableTriggerWorker;
  private readonly sessionRunner: SessionRunner;
  private readonly imageHints: ImageHintTracker;
  readonly sessionRuns: Map<string, SessionRunRecord>;

  private warmSessionPromises = new Map<string, Promise<void>>();
  private slashCommandListCache = new Map<string, AgentSlashCommandInfo[]>();

  // Parents and their agents are one cache tree, bounded by count, weight and a shared idle TTL.
  private maxCachedSessions = SessionManager.resolveMaxCachedSessions();
  private maxCachedContexts = SessionManager.resolvePositiveIntegerEnv(
    "BRIDGE_MAX_CACHED_CONTEXTS",
    DEFAULT_MAX_CACHED_CONTEXTS,
  );
  private sessionCacheIdleTtlMs = SessionManager.resolvePositiveIntegerEnv(
    "BRIDGE_SESSION_CACHE_IDLE_TTL_SECONDS",
    DEFAULT_SESSION_CACHE_IDLE_TTL_MS / 1_000,
  ) * 1_000;
  private maxPendingSessionCleanups = SessionManager.resolvePositiveIntegerEnv(
    "BRIDGE_MAX_PENDING_SESSION_CLEANUPS",
    this.maxCachedContexts,
  );
  private readonly capacity = new SessionCapacityController({
    getLimits: () => ({
      parents: this.maxCachedSessions,
      contexts: this.maxCachedContexts,
      cleanup: this.maxPendingSessionCleanups,
      units: this.maxSessionCapacityUnits,
      localMcpWeight: this.localMcpCapacityWeight,
      waitTimeoutMs: this.sessionCapacityWaitTimeoutMs,
    }),
    getSessions: () => this.sessionObjects,
    getCleanupRecords: () => this.cleanupOwnership.values(),
    getProtectedSessionIds: () => this.getProtectedSessionTreeIds(),
    getTrackedAgentCount: (sessionId) => this.agentRegistry.getTrackedAgentCount(sessionId),
    reapFinishedSyncTasks: (sessionId) => this.agentRegistry.reapFinishedSyncTasks(sessionId),
    recordSpan: (name, duration, metadata) => this.recordSpan(name, duration, undefined, metadata),
  });

  private static resolveMaxCachedSessions(): number {
    const raw = Number(process.env.BRIDGE_MAX_CACHED_SESSIONS);
    return Number.isFinite(raw) && raw >= 2 ? Math.floor(raw) : 16;
  }

  private startSessionCacheSweep(): void {
    const intervalMs = Math.min(this.sessionCacheIdleTtlMs, SESSION_CACHE_SWEEP_INTERVAL_MS);
    this.sessionCacheSweepHandle = setInterval(() => {
      this.scheduleCacheOperation(this.sweepIdleSessionTrees(), "sweeping idle session trees");
    }, intervalMs);
    this.sessionCacheSweepHandle.unref?.();
  }

  /** Idle is only the Bridge's guess; trees near the TTL are checked with the runtime first. */
  private sweepIdleSessionTrees(): Promise<void> {
    this.sessionCacheSweep ??= this.keepWorkingSessionTrees()
      .then(() => this.trimSessionCache("session tree idle TTL"))
      .finally(() => {
        this.sessionCacheSweep = undefined;
      });
    return this.sessionCacheSweep;
  }

  private async keepWorkingSessionTrees(): Promise<void> {
    // Two sweeps ahead, so a working tree is kept before any cache operation can find it expired.
    const horizon = Date.now() + 2 * SESSION_CACHE_SWEEP_INTERVAL_MS;
    const protectedIds = this.getProtectedSessionTreeIds();
    await Promise.all([...this.sessionObjects].map(async ([sessionId, session]) => {
      if (protectedIds.has(sessionId) || !this.isSessionTreeIdleExpired(sessionId, horizon)) return;
      const activity = await Promise.resolve().then(() => session.getActivity()).catch(() => undefined);
      if (!activity?.processing || this.sessionObjects.get(sessionId) !== session) return;
      console.warn(
        `[sdk] [${sessionId.slice(0, 8)}] The runtime is still working on a session the Bridge considers idle — keeping it cached`,
      );
      this.recordSpan("session.cache.kept_working_tree", 0, sessionId);
      this.touchSessionTree(sessionId);
    }));
  }

  private stopSessionCacheSweep(): void {
    if (!this.sessionCacheSweepHandle) return;
    clearInterval(this.sessionCacheSweepHandle);
    this.sessionCacheSweepHandle = undefined;
  }

  constructor(deps: SessionManagerDeps) {
    this.deps = { ...deps, browserLifecycle: deps.browserLifecycle ?? noopBrowserLifecycle };
    const env = deps.clientEnv ?? deps.runtimePaths?.env ?? process.env;
    const passiveResumeSetting = env.BRIDGE_SUPPRESS_PASSIVE_RESUME_EVENTS?.trim().toLowerCase() ?? "";
    if (passiveResumeSetting && passiveResumeSetting !== "true" && passiveResumeSetting !== "false") {
      console.warn("[sdk] BRIDGE_SUPPRESS_PASSIVE_RESUME_EVENTS must be true or false; passive resume-event suppression is disabled.");
    }
    this.suppressPassiveResumeEvents = passiveResumeSetting === "true";
    this.backendLossRecorder = deps.runtimePaths
      ? createBackendLossRecorder({ directory: join(deps.runtimePaths.dataDir, BACKEND_LOSS_DIR_NAME) })
      : null;
    this.workspaceController = new SessionWorkspaceController({
      sessionWorkspaceStore: deps.sessionWorkspaceStore,
      taskStore: deps.taskStore,
      copilotHome: deps.copilotHome,
      runtimePaths: deps.runtimePaths,
      isSessionBusy: (sessionId) => this.isSessionBusy(sessionId),
      onWorkspaceChange: (sessionId, { busy }) => {
        this.bumpConfigVersion(sessionId);
        if (busy) {
          this.pendingSessionEvictions.add(sessionId);
        } else {
          this.trackPendingEviction(
            sessionId,
            this.evictCachedSession(sessionId, undefined, "workspace changed"),
            "evicting a session after its workspace changed",
          );
        }
      },
    });
    this.runStateController = new SessionRunStateController({
      globalBus: deps.globalBus,
      cancelPendingInteractions: (sessionId) => this.cancelPendingInteractions(sessionId),
      onRunIdle: (sessionId, at) => {
        this.touchSessionTree(sessionId, at);
        // The run state clears after the runtime's idle event.
        setImmediate(() => this.deps.onSessionIdle?.(sessionId));
      },
      promptDeliveryAbortedMessage: PROMPT_DELIVERY_ABORTED_MESSAGE,
      promptDeliveryShutdownMessage: PROMPT_DELIVERY_SHUTDOWN_MESSAGE,
      persistTerminalOverlay: (sessionId, overlay) => {
        this.deps.sessionMetaStore?.setTerminalOverlay(sessionId, overlay);
      },
      clearTerminalOverlay: (sessionId) => {
        this.deps.sessionMetaStore?.clearTerminalOverlay(sessionId);
      },
      persistLastReplyPreview: (sessionId, preview) => {
        this.deps.sessionMetaStore?.setLastReplyPreview(sessionId, preview);
      },
      chatGeneration: deps.chatGeneration,
      persistAcceptedRun: (sessionId, attentionMode) => {
        const run = this.activeRunControllers.get(sessionId);
        if (run && this.stoppedRuns.has(run)) return;
        if (this.isAutomationTurnCurrent(sessionId)) {
          this.deps.interruptedRunStore?.markAccepted(sessionId, attentionMode);
          if (this.shuttingDown) this.shutdownInterruptedSessions.add(sessionId);
        }
      },
      clearAcceptedRun: (sessionId) => {
        // Only a finished reply or a Stop ends a run the service cut off; boot recovery owns it.
        const cutOff = this.shutdownInterruptedSessions.has(sessionId) || this.pendingBackendAutoResumes.has(sessionId);
        if (cutOff && deps.eventBusRegistry.getBus(sessionId)?.getTerminalState().terminalType !== "done") return;
        if (this.deps.interruptedRunStore?.clear(sessionId)) this.deps.onPostponedResumeSuperseded?.(sessionId);
      },
      logger: console,
    });
    this.sessionRuns = this.runStateController.getRunRecords();
    this.agentRegistry = new SessionAgentRegistry({
      globalBus: deps.globalBus,
      getLiveSession: (sessionId) => this.sessionObjects.get(sessionId),
      onTasksChanged: (sessionId) => {
        this.touchSessionTree(sessionId);
        this.notifySessionCapacityChanged();
        this.scheduleCacheOperation(
          this.trimSessionCache("background agent tasks changed"),
          "trimming the session-tree cache after background agent activity",
        );
      },
      onCommandsChanged: (sessionId, commands) => this.handleBackgroundCommandsChanged(sessionId, commands),
      onCommandsStopped: (sessionId, commands, owner) => this.handleBackgroundCommandsStopped(sessionId, commands, owner),
    });
    this.sessionNameRpc = createSessionNameRpc({
      withSessionNameRpc: (sessionId, operation) => this.withSessionNameRpc(sessionId, operation),
      getSessionStateDir: (sessionId) => this.getSessionStateDir(sessionId),
      emitSessionNameChanged: (sessionId, name) => this.emitSessionNameChanged(sessionId, name),
    });
    this.sessionNameAutogenerator = createSessionNameAutogenerator<AgentSession>({
      listModels: () => this.listModels(),
      resolveHelperRole: (models) => {
        const settings = this.deps.settingsStore?.getSettings();
        return settings ? resolveModelRole(settings, "helper", models) : {};
      },
      createSession: async (sessionConfig) => {
        const client = await this.getBackendAfterRotation();
        return this.createOwnedSession(client, sessionConfig);
      },
      deleteSession: (sessionId) => this.deleteOwnedSession(sessionId),
      getCopilotHome: () => this.getCopilotHome(),
      getSessionName: (sessionId) => this.getSessionName(sessionId),
      getSessionNameMetadata: (sessionId) => this.sessionNameRpc.readSessionNameMetadataFromWorkspace(sessionId),
      setSessionName: (sessionId, name, opts) => this.setSessionName(sessionId, name, opts),
      recordSpan: (name, duration, sessionId, metadata) => this.recordSpan(name, duration, sessionId, metadata),
      logger: console,
    });
    this.triggerWorker = createDisposableTriggerWorker({
      getSettings: () => this.deps.settingsStore?.getSettings() ?? { mcpServers: {} },
      listModels: () => this.listModels(),
      buildSessionConfig: (options) => this.buildSessionConfig(options),
      getParentWorkingDirectory: (sessionId) => this.getEffectiveSessionCwd(sessionId),
      getParentTask: (sessionId) => this.findLinkedTask(sessionId),
      isParentHelmSession: (sessionId) => this.deps.helmStore?.isHelmSession(sessionId) === true,
      beginLifecycle: () => {
        if (this.shuttingDown) throw new Error(PROMPT_DELIVERY_SHUTDOWN_MESSAGE);
        return this.beginSessionCreationLifetime();
      },
      // A check without room is requeued; waiting here would hold its chat and a worker slot.
      reserveCapacity: async (sessionConfig) => {
        const reservation = await this.beginSessionCreation(sessionConfig, { waitTimeoutMs: 0 });
        return () => this.endSessionCreation(reservation);
      },
      createSession: async (sessionConfig) => {
        const client = await this.getBackendAfterRotation();
        return this.createOwnedSession(client, sessionConfig);
      },
      deleteSession: (sessionId) => this.deleteOwnedSession(sessionId),
      getCopilotHome: () => this.getCopilotHome(),
      recordSpan: (name, duration, sessionId, metadata) =>
        this.recordSpan(name, duration, sessionId, metadata),
      logger: console,
    });
    this.imageHints = new ImageHintTracker((sessionId) => this.getSessionEventsPath(sessionId));
    this.sessionRunner = new SessionRunner({
      getBackend: () => this.backend,
      getBackendUnavailableReason: () => this.getBackendUnavailableReason(),
      probeBackendHealth: (reason, session) => this.probeBackendHealth(reason, this.sessionRuntimeOwners.get(session)?.backend),
      shouldReopenForTurn: (id, session) => this.isDrainingSession(session) && !this.hasProtectedBackgroundWork(id),
      awaitPendingConfigRefresh: (sessionId) => this.awaitPendingConfigRefresh(sessionId),
      isCachedSessionConfigCurrent: (sessionId, session) => this.isCachedSessionConfigCurrent(sessionId, session),
      getConfigVersion: (sessionId) => this.getConfigVersion(sessionId),
      onContextCleared: (sessionId) => this.handleContextCleared(sessionId),
      sessionObjects: this.sessionObjects,
      mcpStatus: this.mcpStatus,
      activeRunControllers: this.activeRunControllers,
      runStateController: this.runStateController,
      agentRegistry: this.agentRegistry,
      eventBusRegistry: deps.eventBusRegistry,
      globalBus: deps.globalBus,
      sessionMetaStore: deps.sessionMetaStore,
      telemetryStore: deps.telemetryStore,
      sessionContextStore: deps.sessionContextStore,
      chatMessageIdStore: deps.chatMessageIdStore,
      unsentMessageStore: deps.unsentMessageStore,
      copilotHome: deps.copilotHome,
      modelDisplayName: (modelId) => this.modelMetadata?.find((model) => model.id === modelId)?.name,
      onSkillUsed: (sessionId, skillName) => deps.skillUsageStore?.record(skillName, sessionId),
      isSessionBusy: (sessionId) => this.isSessionBusy(sessionId),
      hasPlan: (sessionId) => this.hasPlan(sessionId),
      getSessionStateDir: (sessionId) => this.getSessionStateDir(sessionId),
      buildSessionConfig: (opts) => this.buildSessionConfig(opts),
      awaitPendingSessionCreation: (sessionId) => this.awaitPendingSessionCreation(sessionId),
      findLinkedTask: (sessionId) => this.findLinkedTask(sessionId),
      prepareTurnContext: (sessionId) => this.prepareTurnContext(sessionId),
      dispatchPeerMessage: (target, dispatch, claim) => this.dispatchPeerMessage(target, dispatch, claim),
      resetTurnContext: (sessionId) => this.resetTurnContext(sessionId),
      imageHints: this.imageHints,
      persistAndRouteAttachments: (sessionId, attachments) => this.persistAndRouteAttachments(sessionId, attachments),
      persistSessionAttachments: (sessionId, attachments) => this.persistAttachments(sessionId, attachments),
      notifySessionReleased: (sessionId) => this.notifySessionReleased(sessionId),
      resumeRuntimeSession: (backend, sessionId, resumeConfig) => this.resumeRuntimeSession(backend, sessionId, resumeConfig),
      beginSessionResume: (sessionId, sessionConfig, isCancelled) =>
        this.beginSessionResume(sessionId, sessionConfig, {
          isCancelled,
        }),
      endSessionResume: (lease) => this.endSessionResume(lease),
      resumeSessionWithTimeout: (backend, sessionId, resume, timeoutMessage) =>
        this.resumeAgentSessionWithTimeout(backend, sessionId, resume, timeoutMessage, "send"),
      notifySessionCapacityChanged: () => this.notifySessionCapacityChanged(),
      cacheResumedSession: (sessionId, session, sessionConfig, configVersion) =>
        this.cacheResumedSession(sessionId, session, sessionConfig, configVersion),
      waitForSessionToolInitialization: (sessionId, session) =>
        this.supportsSessionToolInitialization()
          ? this.waitForSessionToolInitialization(sessionId, session)
          : true,
      abandonCachedSession: (sessionId, expectedSession) => this.abandonCachedSession(sessionId, expectedSession),
      abortSession: (sessionId) => this.abortSession(
        sessionId,
        createDeadline(SESSION_ABORT_TIMEOUT_MS),
        { forShutdown: this.shuttingDown },
      ),
      markCachedSessionForEviction: (sessionId, reason) => this.markCachedSessionForEviction(sessionId, reason),
      deferMcpStatusSessionEviction: (sessionId, reason) => this.deferMcpStatusSessionEviction(sessionId, reason),
      flushPendingSessionEviction: (sessionId) => this.flushPendingSessionEviction(sessionId),
      getPendingUserInputCount: (sessionId) => this.getPendingUserInputOnlyCount(sessionId),
      getPendingInteractionCount: (sessionId) => this.getPendingInteractionCount(sessionId),
      autoAnswerOverdueInteractions: (sessionId) => this.autoAnswerOverdueInteractions(sessionId),
      matchBrowserHandoff: (sessionId, request) => this.deps.browserSessionStore?.matchHandoff(
        sessionId,
        Object.keys(request.requestedSchema?.properties ?? {}),
      ),
      answerQuestionUnshown: (sessionId, question, reason) => this.answerQuestionUnshown(sessionId, question, reason),
      answerUnshowableQuestion: (sessionId, kind, request, problem) =>
        this.answerUnshowableQuestion(sessionId, kind, request, problem),
      recordPendingInteractionEvent: (sessionId, kind, state, at) =>
        this.recordPendingInteractionEvent(sessionId, kind, state, at),
      recordSessionAttention: (sessionId, at) => this.markSessionAttention(sessionId, at),
      touchSessionActivity: (sessionId, at) => this.touchSessionTree(sessionId, at),
      applyTurnReasoningEffort: (sessionId, session, reasoningEffort) =>
        this.applyTurnReasoningEffort(sessionId, session, reasoningEffort),
      maybeAutoNameSession: (sessionId, options) => this.maybeAutoNameSession(sessionId, options),
    });
    this.startSessionCacheSweep();
  }

  private recordSpan(name: string, duration: number, sessionId?: string, metadata?: Record<string, unknown>): void {
    try {
      this.deps.telemetryStore?.recordSpan({ name, duration, sessionId, metadata, source: "server" });
    } catch { /* telemetry should never break core flow */ }
  }

  private getSessionCacheState(): SessionCacheState {
    return this.capacity.getCacheState();
  }

  private getSessionCapacityRuntimeStatus(): SessionCapacityRuntimeStatus {
    return this.capacity.getRuntimeStatus();
  }

  private trackSessionCapacityProfile(
    session: AgentSession,
    sessionConfig: { mcpServers?: Record<string, McpServerConfig> },
  ): void {
    this.capacity.trackSession(session, sessionConfig);
  }

  private getSessionTreeCapacity(sessionId: string): SessionCapacityReservation {
    return this.capacity.getTreeCapacity(sessionId);
  }

  private assertSessionCapacityAvailable(
    request: SessionCapacityReservation,
  ): void {
    this.capacity.assertAvailable(request);
  }

  private notifySessionCapacityChanged(): void {
    this.capacity.notifyChanged();
  }

  private async waitForSessionCapacity(
    sessionConfig: { mcpServers?: Record<string, McpServerConfig> },
    options: CapacityAdmissionOptions,
  ): Promise<boolean> {
    return (await this.capacity.admit(sessionConfig, options)) !== null;
  }

  private async beginSessionCreation(
    sessionConfig: { mcpServers?: Record<string, McpServerConfig> },
    options: { waitTimeoutMs?: number } = {},
  ): Promise<SessionCapacityReservation> {
    return this.capacity.beginCreation(sessionConfig, options);
  }

  private endSessionCreation(reservation: SessionCapacityReservation): void {
    this.capacity.endCreation(reservation);
  }

  private awaitPendingSessionCreation(sessionId: string): Promise<AgentSession | undefined> {
    return this.pendingSessionCreations.get(sessionId) ?? Promise.resolve(undefined);
  }

  /** Waits up to `timeoutMs` for a chat being created, so its model and profile aren't guessed. */
  async waitForSessionCreation(sessionId: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.isSessionCreationPending(sessionId)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      // Before the runtime call starts there is no promise yet, only the reserved id.
      const pending = this.pendingSessionCreations.get(sessionId)?.then(() => undefined, () => undefined);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pending ? remaining : Math.min(remaining, 100));
        timer.unref?.();
        void pending?.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  /** The id has been handed out and the runtime has not finished creating the session. */
  private isSessionCreationPending(sessionId: string): boolean {
    return this.requestedSessionCreations.has(sessionId) || this.pendingSessionCreations.has(sessionId);
  }

  private beginSessionCreationLifetime(): () => void {
    const token = Symbol("creation");
    if (this.backend) this.backendWork.set(token, this.backend);
    let completed = false;
    let resolveLifetime!: () => void;
    const lifetime = new Promise<void>((resolve) => {
      resolveLifetime = resolve;
    });
    this.inFlightSessionCreations.add(lifetime);
    return () => {
      if (completed) return;
      completed = true;
      this.inFlightSessionCreations.delete(lifetime);
      this.endBackendWork(token);
      resolveLifetime();
    };
  }

  private beginExpectedSessionCreationLifetime(expectedSessionId?: string): () => void {
    if (expectedSessionId && this.requestedSessionCreations.has(expectedSessionId)) {
      throw new Error(`Session ${expectedSessionId} is already being created`);
    }
    const complete = this.beginSessionCreationLifetime();
    if (expectedSessionId) this.requestedSessionCreations.add(expectedSessionId);
    return () => {
      if (expectedSessionId) this.requestedSessionCreations.delete(expectedSessionId);
      complete();
    };
  }

  private cleanupFailedPendingSessionCreation(sessionId: string): void {
    const tasks = typeof this.deps.taskStore.listTasks === "function"
      ? this.deps.taskStore.listTasks().filter((task) => task.sessionIds.includes(sessionId))
      : [];
    for (const task of tasks) {
      try {
        this.deps.taskStore.unlinkSession(task.id, sessionId);
      } catch (error) {
        console.warn(`[sdk] Failed to unlink rejected session ${sessionId} from task ${task.id}:`, error);
      }
    }
    this.mcpStatus.delete(sessionId);
    this.deps.sessionWorkspaceStore?.deleteWorkspace(sessionId);
    this.deps.sessionPlaybookStore?.clear(sessionId);
    this.deps.globalBus.emit({ type: "sessions:changed", sessionId });
  }

  private trackPendingSessionCreation(
    sessionId: string,
    creation: Promise<AgentSession>,
    cleanupOnFailure = true,
  ): void {
    const tracked = creation.finally(() => {
      if (this.pendingSessionCreations.get(sessionId) === tracked) {
        this.pendingSessionCreations.delete(sessionId);
      }
    });
    this.pendingSessionCreations.set(sessionId, tracked);
    void tracked.catch((error) => {
      console.error(
        `[sdk] Session ${sessionId} creation failed:`,
        error instanceof Error ? error.message : error,
      );
      if (!cleanupOnFailure) return;
      const cleanupTimer = setTimeout(() => this.cleanupFailedPendingSessionCreation(sessionId), 0);
      cleanupTimer.unref?.();
    });
  }

  private async finishSessionCreation(options: {
    client: AgentBackend;
    expectedSessionId?: string;
    sessionConfig: BuiltSessionConfig;
    creationReservation: SessionCapacityReservation;
    startedAt: number;
    spanName: string;
    spanMetadata?: Record<string, unknown>;
    logMessage: (sessionId: string, duration: number) => string;
    cleanupLabel: string;
    launchContext?: SessionLaunchContext;
    /** The playbook the chat starts with: the user's launch choice or its schedule's pin. */
    playbook?: { playbook: string; source: PlaybookSource };
    configVersion?: number;
    onCreateStarting?: () => void;
  }): Promise<AgentSession> {
    const {
      client,
      expectedSessionId,
      sessionConfig,
      creationReservation,
      startedAt,
      spanName,
      spanMetadata,
      logMessage,
      cleanupLabel,
    } = options;
    let session: AgentSession | undefined;
    const owner = this.captureRuntimeOwner(client);
    let reservationReleased = false;
    const releaseReservation = () => {
      if (reservationReleased) return;
      reservationReleased = true;
      this.endSessionCreation(creationReservation);
    };
    try {
      options.onCreateStarting?.();
      this.assertRuntimeOwner(owner);
      session = await this.awaitOwnedSession(owner, client.createSession(sessionConfig));
      this.sessionRuntimeOwners.set(session, owner);
      this.assertRuntimeOwner(owner);
      if (expectedSessionId && session.sessionId !== expectedSessionId) {
        await this.rejectMismatchedCreatedSession(expectedSessionId, session, sessionConfig);
      }
      try {
        if (options.launchContext) {
          writeSessionLaunchContext(this.getSessionStateDir(session.sessionId), options.launchContext);
        }
        if (options.playbook) {
          this.deps.sessionPlaybookStore?.set(session.sessionId, options.playbook.playbook, options.playbook.source);
        }
        await this.cacheSession(session.sessionId, session, sessionConfig, "create", options.configVersion);
      } catch (error) {
        try { await this.disposeSession(session.sessionId, session, `retiring rejected ${cleanupLabel}`); } catch (cleanupError) {
          console.warn(`[sdk] Failed to retire rejected ${cleanupLabel} ${session.sessionId}:`, cleanupError);
        }
        throw error;
      }
      releaseReservation();

      if (this.shuttingDown) {
        await this.evictCachedSession(
          session.sessionId,
          session,
          "discarding session created during shutdown",
        );
        throw new Error("Session manager shut down before session creation completed");
      }
      const model = sessionConfig.model;
      if (typeof model === "string" && model.trim()) {
        const contextTier = normalizeCopilotContextTier(sessionConfig.contextTier);
        const state = {
          model,
          ...(sessionConfig.reasoningEffort ? { reasoningEffort: sessionConfig.reasoningEffort } : {}),
          ...(contextTier ? { contextTier } : {}),
        };
        this.persistSessionModelState(session.sessionId, state);
      }
      this.persistSessionWorkspace(session.sessionId, sessionConfig.workingDirectory);
      this.deps.globalBus.emit({ type: "sessions:changed", sessionId: session.sessionId });
      const duration = Date.now() - startedAt;
      this.recordSpan(spanName, duration, session.sessionId, spanMetadata);
      console.log(logMessage(session.sessionId, duration));
      if (this.isDrainingSession(session)) this.flushPendingSessionEviction(session.sessionId);
      return session;
    } finally {
      releaseReservation();
    }
  }

  private recordSessionCacheState(
    operation: string,
    outcome: "succeeded" | "failed",
    duration: number,
    sessionId?: string,
  ): void {
    this.recordSpan("session.cache.operation", duration, sessionId, {
      operation,
      outcome,
      max: this.maxCachedSessions,
      maxContexts: this.maxCachedContexts,
      maxCapacityUnits: this.maxSessionCapacityUnits,
      localMcpCapacityWeight: this.localMcpCapacityWeight,
      capacityWaitTimeoutMs: this.sessionCapacityWaitTimeoutMs,
      idleTtlMs: this.sessionCacheIdleTtlMs,
      maxPendingCleanup: this.maxPendingSessionCleanups,
      cumulativeCleanupFailures: this.cumulativeCleanupFailures,
      ...this.getSessionCacheState(),
    });
  }

  private enqueueCache<T>(
    operation: string,
    sessionId: string | undefined,
    work: () => T,
  ): Promise<T> {
    const startedAt = Date.now();
    const run = this.cacheQueue.then(() => {
      try {
        const result = work();
        this.recordSessionCacheState(operation, "succeeded", Date.now() - startedAt, sessionId);
        return result;
      } catch (error) {
        this.recordSessionCacheState(operation, "failed", Date.now() - startedAt, sessionId);
        throw error;
      } finally {
        this.maybeSampleProcessTree();
      }
    });
    this.cacheQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  async _drainCacheQueue(): Promise<void> {
    await this.cacheQueue;
    await this.cleanupQueue;
  }

  private scheduleCacheOperation(operation: Promise<unknown>, context: string): void {
    void operation.catch((error) => {
      console.error(`[sdk] Cache cleanup failed while ${context}:`, error);
    });
  }

  private async runSessionCleanup(
    sessionId: string,
    session: AgentSession,
    reason: string,
  ): Promise<boolean> {
    const record = this.cleanupOwnership.get(session);
    if (!record) return true;

    if (this.isRetiring(record.owner.backend)) return false;
    const release = Promise.resolve().then(() => session.release());
    const completion = release.then((result) => {
      if (result.status !== "released") throw new Error(`Session release ${result.status}`);
      if (this.cleanupOwnership.get(session) !== record) return true;
      // Once fencing starts only its acknowledgement may release ownership.
      if (this.isRetiring(record.owner.backend)) return false;
      this.completeSessionCleanup(sessionId, session, reason);
      return true;
    });
    void completion.catch(() => { record.failed = true; });
    const result = await settleByDeadline(() => completion, createDeadline(DISCONNECT_TIMEOUT_MS));
    this.recordSpan("session.cache.disconnect", Date.now() - record.startedAt, sessionId, {
      reason, outcome: result.status,
      lease: record.owner.lease, generation: record.owner.generation,
      ...(result.status === "rejected" ? { error: String(result.error) } : {}),
      ...this.getSessionCacheState(),
    });
    if (result.status === "fulfilled" && result.value) return true;
    if (this.cleanupOwnership.get(session) !== record) return true;
    this.cumulativeCleanupFailures++;
    const backend = record.owner.backend;
    if (backend && this.drainingBackends.has(backend)) {
      // Retain this id until the fence, but don't kill other turns on the old runtime.
      if (record.timer) clearTimeout(record.timer);
      record.phase = "drain-pending";
      console.warn(`[sdk] [${sessionId.slice(0, 8)}] Release ${result.status}; waiting for the previous runtime to drain`);
      this.retireIfDrained(backend);
      return false;
    }
    if (record.phase === "release-pending") record.phase = "quarantined";
    this.notifySessionCapacityChanged();
    this.recordSpan("session.retirement.quarantined", Date.now() - record.startedAt, sessionId, {
      lease: record.owner.lease, generation: record.owner.generation,
      outcome: result.status,
    });
    console.warn(
      `[sdk] [${sessionId.slice(0, 8)}] Runtime lease ${record.phase} (${result.status}); fencing is decided ${SESSION_RETIREMENT_BUDGET_MS}ms after retirement (${reason})`,
    );
    return false;
  }

  private completeSessionCleanup(
    sessionId: string,
    session: AgentSession,
    reason: string,
  ): void {
    const record = this.cleanupOwnership.get(session);
    if (record?.timer) clearTimeout(record.timer);
    if (record) {
      this.recordSpan("session.retirement.released", Date.now() - record.startedAt, sessionId, {
        reason, lease: record.owner.lease, generation: record.owner.generation,
        previousPhase: record.phase,
      });
    }
    this.cleanupOwnership.delete(session);
    this.agentRegistry.forgetIfOwnedBy(sessionId, session);
    this.notifySessionCapacityChanged();
    if (record?.owner.backend) this.retireIfDrained(record.owner.backend);
  }

  private queueSessionCleanupUnsafe(
    sessionId: string,
    session: AgentSession,
    reason: string,
  ): Promise<boolean> {
    const existing = this.cleanupOwnership.get(session);
    if (existing) return existing.promise ?? Promise.resolve(false);
    const owner = this.sessionRuntimeOwners.get(session) ?? this.captureRuntimeOwner();
    if (owner.backend && this.backendFences.get(owner.backend)?.confirmed) return Promise.resolve(true);

    const contextWeight = 1 + this.agentRegistry.getTrackedAgentCount(sessionId);
    const localMcpCount = this.capacity.getLocalMcpCount(session);
    const localMcpInstances = contextWeight * localMcpCount;
    const capacityUnits = contextWeight + localMcpInstances * this.localMcpCapacityWeight;
    const record: SessionCleanupRecord = {
      sessionId,
      phase: "release-pending",
      owner,
      startedAt: Date.now(),
      contextWeight,
      localMcpInstances,
      capacityUnits,
    };
    this.cleanupOwnership.set(session, record);
    record.timer = setTimeout(async () => {
      const backend = record.owner.backend;
      const owned = () => this.cleanupOwnership.get(session) === record;
      const detail = `session ${sessionId}, lease ${record.owner.lease}, generation ${record.owner.generation}`;
      // A release that settled as a failure has nothing left to arrive, however far behind we are.
      const stalled = backend && !record.failed
        ? await this.stillNeedsFencing(backend, `cleanup-stalled: ${detail}`, SESSION_RETIREMENT_BUDGET_MS, owned)
        : owned();
      // A recovery that began meanwhile fences this runtime and drops the lease with it.
      if (!stalled || this.isRetiring(backend)) return;
      if (!backend || !this.ownsRuntime(record.owner)) {
        record.phase = "operator-blocked";
        console.error(`[sdk] Cannot fence unowned runtime lease ${record.owner.lease} for ${sessionId}`);
        return;
      }
      record.phase = "backend-recycling";
      this.handleBackendDisconnect(backend, { at: new Date().toISOString(), reason: "cleanup-stalled", detail },
        { sessionId, operation: "release", startedAtMs: record.startedAt, retirementReason: reason });
    }, SESSION_RETIREMENT_BUDGET_MS);
    record.timer.unref?.();
    const cleanup = Promise.resolve().then(() => this.runSessionCleanup(sessionId, session, reason));
    record.promise = cleanup;
    this.cleanupQueue = Promise.all([this.cleanupQueue, cleanup]).then(() => undefined, () => undefined);
    return cleanup;
  }

  private removeReadySessionUnsafe(sessionId: string, expectedSession?: AgentSession): AgentSession | undefined {
    const session = this.sessionObjects.get(sessionId);
    if (!session || (expectedSession && session !== expectedSession)) return undefined;
    this.sessionObjects.delete(sessionId);
    this.toolResetPending.delete(sessionId);
    this.sessionRunner.detachSession(sessionId, session);
    this.sessionTreeLastActivityAt.delete(sessionId);
    this.slashCommandListCache.delete(sessionId);
    this.agentRegistry.markSessionUnavailable(sessionId);
    this.pendingInteractionReconcileGeneration.delete(sessionId);
    // The runtime stops waiting for a session it lets go of; take its prompts off screen with it.
    this.shellAuthRequests.cancelSession(sessionId, "session_ended");
    if (this.pendingInteractionCounts.delete(sessionId)) {
      this.emitPendingInteractionStatus(sessionId);
    }
    return session;
  }

  private evictCachedSessionUnsafe(
    sessionId: string,
    expectedSession: AgentSession | undefined,
    reason: string,
  ): Promise<boolean> | undefined {
    if (this.sessionHolds.has(sessionId) && !this.deletingSessions.has(sessionId) && !this.shuttingDown) {
      this.pendingSessionEvictions.add(sessionId);
      return undefined;
    }
    const session = this.removeReadySessionUnsafe(sessionId, expectedSession);
    if (!session) return undefined;
    return this.queueSessionCleanupUnsafe(sessionId, session, reason);
  }

  private evictReadySessionsOverLimitUnsafe(
    protectedIds: Set<string>,
    reason: string,
    warning: string,
  ): void {
    while (
      this.sessionObjects.size > this.maxCachedSessions
      || this.getReadySessionContextWeight() > this.maxCachedContexts
      || this.getReadySessionCapacityUnits() > this.maxSessionCapacityUnits
    ) {
      const candidateId = [...this.sessionObjects.keys()]
        .find((id) => !protectedIds.has(id));
      if (!candidateId) {
        console.warn(warning);
        return;
      }
      this.evictCachedSessionUnsafe(candidateId, undefined, reason);
    }
  }

  private getReadySessionContextWeight(): number {
    let weight = this.sessionObjects.size;
    for (const sessionId of this.sessionObjects.keys()) {
      weight += this.agentRegistry.getTrackedAgentCount(sessionId);
    }
    return weight;
  }

  private getReadySessionCapacityUnits(): number {
    let units = 0;
    for (const sessionId of this.sessionObjects.keys()) {
      units += this.getSessionTreeCapacity(sessionId).capacityUnits;
    }
    return units;
  }

  private getSessionTreeContextWeight(sessionId: string): number {
    return 1 + this.agentRegistry.getTrackedAgentCount(sessionId);
  }

  private evictExpiredSessionTreesUnsafe(protectedIds: Set<string>, now = Date.now()): void {
    for (const [sessionId, session] of this.sessionObjects) {
      if (protectedIds.has(sessionId)) continue;
      if (this.pendingSessionEvictions.delete(sessionId)) {
        this.evictCachedSessionUnsafe(sessionId, session, "pending config refresh");
      } else if (this.isDrainingSession(session)) {
        this.evictCachedSessionUnsafe(sessionId, session, "Copilot runtime changed");
      } else if (this.isSessionTreeIdleExpired(sessionId, now)) {
        this.evictCachedSessionUnsafe(sessionId, session, "session tree idle TTL");
      }
    }
  }

  private enforceSessionCacheLimitUnsafe(justCachedId: string): void {
    const protectedIds = this.getProtectedSessionTreeIds(justCachedId);
    this.evictExpiredSessionTreesUnsafe(protectedIds);
    this.evictReadySessionsOverLimitUnsafe(
      protectedIds,
      "enforcing session-tree cache limit",
      `[sdk] Session-tree cache temporarily above parent/context/capacity limits ${this.maxCachedSessions}/${this.maxCachedContexts}/${formatCapacityUnits(this.maxSessionCapacityUnits)}; remaining trees are protected`,
    );
  }

  private trimSessionCacheUnsafe(reason: string): void {
    const protectedIds = this.getProtectedSessionTreeIds();
    this.evictExpiredSessionTreesUnsafe(protectedIds);
    this.evictReadySessionsOverLimitUnsafe(
      protectedIds,
      reason,
      `[sdk] Session-tree cache remains above parent/context/capacity limits ${this.maxCachedSessions}/${this.maxCachedContexts}/${formatCapacityUnits(this.maxSessionCapacityUnits)}; remaining trees are protected`,
    );
  }

  private trimSessionCache(reason: string): Promise<void> {
    return this.enqueueCache("trim", undefined, () => this.trimSessionCacheUnsafe(reason));
  }

  private maybeSampleProcessTree(): void {
    if (!this.deps.telemetryStore) return;
    const now = Date.now();
    if (now - this.lastProcessTreeSampleAt < PROCESS_TREE_SAMPLE_THROTTLE_MS) return;
    this.lastProcessTreeSampleAt = now;
    void sampleProcessTree(process.pid, createDeadline(PROCESS_TREE_SAMPLE_DEADLINE_MS))
      .then((snapshot) => {
        if (!snapshot) {
          this.recordSpan("session.cache.processTree", 0, undefined, { outcome: "unavailable" });
          return;
        }
        const nodeCount = 1 + snapshot.descendants.length;
        this.processTreeBaselineCount ??= nodeCount;
        const baseline = this.processTreeBaselineCount;
        const absoluteThreshold = SessionManager.resolvePositiveIntegerEnv(
          "BRIDGE_PROCESS_TREE_WARNING_THRESHOLD",
          PROCESS_TREE_WARNING_THRESHOLD,
        );
        const growthThreshold = SessionManager.resolvePositiveIntegerEnv(
          "BRIDGE_PROCESS_TREE_GROWTH_WARNING_THRESHOLD",
          PROCESS_TREE_GROWTH_WARNING_THRESHOLD,
        );
        const growth = nodeCount - baseline;
        this.recordSpan("session.cache.processTree", 0, undefined, {
          outcome: "sampled",
          nodeCount,
          baseline,
          growth,
          absoluteThreshold,
          growthThreshold,
          ...this.getSessionCacheState(),
        });
        if (nodeCount >= absoluteThreshold || growth >= growthThreshold) {
          console.warn(
            `[sdk] Process tree warning: ${nodeCount} nodes, growth ${growth} from baseline ${baseline}`,
          );
        }
      })
      .catch((error) => {
        console.warn("[sdk] Process tree sampling failed:", error);
        this.recordSpan("session.cache.processTree", 0, undefined, {
          outcome: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  private static resolvePositiveIntegerEnv(name: string, fallback: number): number {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
  }

  private static resolveNonNegativeIntegerEnv(name: string, fallback: number): number {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
  }

  private static resolvePositiveNumberEnv(name: string, fallback: number): number {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  }

  private ignoreDuplicateSessionHandleUnsafe(
    sessionId: string,
    session: AgentSession,
    reason: string,
  ): void {
    this.capacity.forgetSession(session);
    console.warn(
      `[sdk] [${sessionId.slice(0, 8)}] Ignoring duplicate session handle without disconnecting the shared session (${reason})`,
    );
  }

  private cacheSession(
    sessionId: string,
    session: AgentSession,
    sessionConfig?: PromptFingerprintConfig,
    application: "create" | "resume" = "resume",
    configVersion?: number,
  ): Promise<AgentSession> {
    const cached = this.enqueueCache("insert", sessionId, () => {
      const owner = this.sessionRuntimeOwners.get(session) ?? this.captureRuntimeOwner();
      this.sessionRuntimeOwners.set(session, owner);
      this.assertRuntimeOwner(owner);
      if (this.cleanupOwnership.has(session)
        || [...this.cleanupOwnership.values()].some((record) => record.sessionId === sessionId)) {
        throw new Error(`Session ${sessionId} still has an unreleased runtime lease`);
      }
      const current = this.sessionObjects.get(sessionId);
      this.capacity.trackSession(session, sessionConfig, current);
      if (this.deletingSessions.has(sessionId)) {
        this.queueSessionCleanupUnsafe(sessionId, session, "discarding session while deletion is in progress");
        throw new Error("Session is being deleted");
      }
      const accepted = current === undefined || current === session;
      if (!accepted) {
        this.ignoreDuplicateSessionHandleUnsafe(sessionId, session, "cache insertion");
        return current;
      }

      if (current !== session) {
        if (sessionConfig) {
          this.recordSpan("session.prompt.applied", 0, sessionId, {
            ...this.appliedPromptFingerprints.record(sessionId, sessionConfig),
            application,
          });
        }
        this.sessionObjects.delete(sessionId);
        this.sessionObjects.set(sessionId, session);
        this.sessionConfigVersions.set(session, configVersion ?? this.getConfigVersion(sessionId));
        this.sessionRunner.attachSession(sessionId, session);
        this.slashCommandListCache.delete(sessionId);
        this.noteFusionContextLimit(sessionId, sessionConfig);
      } else {
        this.sessionObjects.delete(sessionId);
        this.sessionObjects.set(sessionId, session);
        if (configVersion !== undefined) {
          this.sessionConfigVersions.set(session, configVersion);
        }
      }

      this.sessionTreeLastActivityAt.set(sessionId, Date.now());
      this.enforceSessionCacheLimitUnsafe(sessionId);
      return session;
    });
    void cached.then(
      (cachedSession) => {
        if (cachedSession === session) {
          void this.reconcilePendingInteractionCounts(sessionId, session);
        }
      },
      () => {
        // The caller owns the cache insertion rejection.
      },
    );
    return cached;
  }

  private evictCachedSession(
    sessionId: string,
    expectedSession?: AgentSession,
    reason = "evicting cached session",
  ): Promise<boolean> {
    return this.enqueueCache(
      "evict",
      sessionId,
      () => {
        if (this.sessionHolds.has(sessionId) && !this.deletingSessions.has(sessionId) && !this.shuttingDown) {
          this.pendingSessionEvictions.add(sessionId);
          return false;
        }
        return this.evictCachedSessionUnsafe(sessionId, expectedSession, reason) !== undefined;
      },
    );
  }

  private async abandonCachedSession(sessionId: string, expectedSession: AgentSession): Promise<void> {
    const { cleanup } = await this.enqueueCache("abandon", sessionId, () => {
      const current = this.sessionObjects.get(sessionId);
      if (current === expectedSession) {
        this.removeReadySessionUnsafe(sessionId, expectedSession);
        return {
          cleanup: this.queueSessionCleanupUnsafe(sessionId, expectedSession, "abandoning cached session"),
        };
      }
      if (current) {
        this.ignoreDuplicateSessionHandleUnsafe(sessionId, expectedSession, "abandoning superseded handle");
        return { cleanup: Promise.resolve(true) };
      }
      return {
        cleanup: this.queueSessionCleanupUnsafe(sessionId, expectedSession, "abandoning uncached session"),
      };
    });
    if (!await cleanup) {
      throw new Error(`Session ${sessionId} could not be reaped while abandoning cached session`);
    }
  }

  private async disposeSession(sessionId: string, session: AgentSession, reason: string): Promise<void> {
    const { cleanup } = await this.enqueueCache("dispose", sessionId, () => {
      const current = this.sessionObjects.get(sessionId);
      if (current && current !== session) {
        this.ignoreDuplicateSessionHandleUnsafe(sessionId, session, reason);
        return { cleanup: Promise.resolve(true) };
      }
      this.removeReadySessionUnsafe(sessionId, session);
      return { cleanup: this.queueSessionCleanupUnsafe(sessionId, session, reason) };
    });
    if (!await cleanup) throw new Error(`Session ${sessionId} could not be reaped while ${reason}`);
  }

  private persistLastVisibleActivityAt(sessionId: string, lastVisibleActivityAt?: string): void {
    if (!lastVisibleActivityAt) return;
    try {
      this.deps.sessionMetaStore?.setLastVisibleActivityAt(sessionId, lastVisibleActivityAt);
    } catch (err) {
      console.warn(`[sdk] [${sessionId.slice(0, 8)}] Failed to persist visible activity:`, err);
    }
  }

  private persistLastAttentionAt(sessionId: string, lastAttentionAt?: string): void {
    if (!lastAttentionAt) return;
    try {
      this.deps.sessionMetaStore?.setLastAttentionAt(sessionId, lastAttentionAt);
      // `reason` tells the session list that only a time it reads per response changed.
      this.deps.globalBus.emit({ type: "sessions:changed", sessionId, reason: "attention" });
    } catch (err) {
      console.warn(`[sdk] [${sessionId.slice(0, 8)}] Failed to persist attention activity:`, err);
    }
  }

  markSessionAttention(sessionId: string, at = new Date().toISOString()): void {
    this.persistLastAttentionAt(sessionId, at);
  }

  private createRunController(
    sessionId: string,
    bus: SessionEventBus,
  ): SessionRunController {
    return this.runStateController.createRunController(sessionId, bus);
  }

  private setSessionRunState(
    sessionId: string,
    state: SessionRunState,
    opts: { now?: number; lastEventAt?: number } = {},
  ): void {
    this.runStateController.setSessionRunState(sessionId, state, opts);
  }

  private touchSessionRun(sessionId: string, at = Date.now()): void {
    this.runStateController.touchSessionRun(sessionId, at);
    this.touchSessionTree(sessionId, at);
  }

  private touchSessionTree(sessionId: string, at = Date.now()): void {
    const session = this.sessionObjects.get(sessionId);
    if (!session) return;
    const previous = this.sessionTreeLastActivityAt.get(sessionId) ?? 0;
    this.sessionTreeLastActivityAt.set(sessionId, Math.max(previous, at));
    this.sessionObjects.delete(sessionId);
    this.sessionObjects.set(sessionId, session);
  }

  private hasProtectedBackgroundWork(sessionId: string): boolean {
    return this.agentRegistry.hasProtectedAgents(sessionId) || this.agentRegistry.hasProtectedCommand(sessionId);
  }

  private getProtectedSessionTreeIds(extraProtectedId?: string): Set<string> {
    const protectedIds = new Set(this.getActiveSessions());
    if (extraProtectedId) protectedIds.add(extraProtectedId);
    for (const sessionId of this.sessionObjects.keys()) {
      // Unloading a session releases its runtime handle, which stops its agents and its commands.
      if (this.hasProtectedBackgroundWork(sessionId)) protectedIds.add(sessionId);
    }
    return protectedIds;
  }

  private isSessionTreeIdleExpired(sessionId: string, now = Date.now()): boolean {
    const lastActivityAt = this.sessionTreeLastActivityAt.get(sessionId);
    return lastActivityAt !== undefined && now - lastActivityAt >= this.sessionCacheIdleTtlMs;
  }

  /** A command started running in the session's attached shell, or left the running set. */
  private handleBackgroundCommandsChanged(sessionId: string, commands: RunningBackgroundCommand[]): void {
    if (isDisposableDeferWorkerSessionId(sessionId)) return;
    this.touchSessionTree(sessionId);
    this.deps.globalBus.emit({ type: "session:continuation", sessionId });
    try {
      this.deps.backgroundCommandStore?.syncRunning(sessionId, commands);
    } catch (error) {
      console.warn(`[sdk] [${sessionId.slice(0, 8)}] Could not record running background commands:`, error);
    }
    if (commands.length > 0) {
      console.log(
        `[sdk] [${sessionId.slice(0, 8)}] ${commands.length} background command(s) running; the session stays loaded `
        + `and restarts wait while one is under ${Math.round(BACKGROUND_COMMAND_PROTECT_MS / 60_000)} min old`,
      );
    }
    // A finished command may have been all that kept this tree in the cache.
    this.scheduleCacheOperation(
      this.trimSessionCache("background commands changed"),
      "trimming the session-tree cache after a background command changed",
    );
  }

  /** The runtime handle is going away, and the session loses the commands still running in it. */
  private handleBackgroundCommandsStopped(sessionId: string, commands: RunningBackgroundCommand[], owner?: AgentSession): void {
    // Skip deleted sessions; on shutdown the markers stay for the next boot to report.
    if (this.deletingSessions.has(sessionId) || this.shuttingDown || isDisposableDeferWorkerSessionId(sessionId)) return;
    const sid = sessionId.slice(0, 8);
    // A live runtime stops commands on release; a lost one may die first, and processes outlive it.
    const backend = owner && this.sessionRuntimeOwners.get(owner)?.backend;
    const cause: BackgroundCommandStopCause = this.isRetiring(backend ?? null) ? "runtime-lost" : "unloaded";
    let recorded = 0;
    try {
      recorded = this.deps.backgroundCommandStore?.markSessionStopped(sessionId, cause) ?? 0;
    } catch (error) {
      console.warn(`[sdk] [${sid}] Could not record stopped background commands:`, error);
    }
    const labels = commands
      .map((command) => (command.description ?? command.command ?? `shell ${command.shellId}`).replace(/\s+/g, " ").slice(0, 60))
      .join("; ");
    console.warn(cause === "unloaded"
      ? `[sdk] [${sid}] Unloading the session stopped ${commands.length} background command(s): ${labels}`
      : `[sdk] [${sid}] The agent runtime was lost with ${commands.length} background command(s) running, which may still be running: ${labels}`);
    this.recordSpan("session.background_commands.stopped", 0, sessionId, { cause, count: commands.length });
    // A run the backend loss cut off is resumed with its own prompt, which carries the notice.
    if (recorded === 0 || this.pendingBackendAutoResumes.has(sessionId)) return;
    // Decided once the cache operation that is unloading the session has finished.
    setImmediate(() => {
      try {
        this.deps.onBackgroundCommandsStopped?.(sessionId);
      } catch (error) {
        console.warn(`[sdk] [${sid}] Could not tell the agent about its stopped background commands:`, error);
      }
    });
  }

  private getCopilotHome(): string {
    return this.workspaceController.getCopilotHome();
  }

  private getSessionStateDir(sessionId: string): string {
    return this.workspaceController.getSessionStateDir(sessionId);
  }

  private getSessionPlanPath(sessionId: string): string {
    return join(this.getSessionStateDir(sessionId), "plan.md");
  }

  private getSessionEventsPath(sessionId: string): string {
    return join(this.getSessionStateDir(sessionId), "events.jsonl");
  }

  hasPlan(sessionId: string): boolean {
    return existsSync(this.getSessionPlanPath(sessionId));
  }

  private findLinkedTask(sessionId: string): Task | undefined {
    return this.workspaceController.findLinkedTask(sessionId);
  }

  private getConfigVersion(sessionId: string): number {
    return this.configVersions.get(sessionId) ?? 0;
  }

  private bumpConfigVersion(sessionId: string): number {
    const next = this.getConfigVersion(sessionId) + 1;
    this.configVersions.set(sessionId, next);
    return next;
  }

  /** True when the cached SDK handle matches the session's current config version. */
  isCachedSessionConfigCurrent(sessionId: string, session: AgentSession): boolean {
    return (this.sessionConfigVersions.get(session) ?? 0) === this.getConfigVersion(sessionId);
  }

  /** Waits for any queued config-refresh eviction to settle before admitting the next turn. */
  async awaitPendingConfigRefresh(sessionId: string): Promise<void> {
    while (true) {
      const pending = this.pendingEvictionPromises.get(sessionId);
      if (!pending) break;
      await pending;
    }
    if (this.agentRegistry.hasProtectedAgents(sessionId)) return;
    if (!this.isSessionBusy(sessionId) && this.pendingSessionEvictions.has(sessionId)) {
      this.pendingSessionEvictions.delete(sessionId);
      await this.evictCachedSession(sessionId, undefined, "flushing pending eviction");
    }
    const cached = this.sessionObjects.get(sessionId);
    if (cached && !this.isSessionBusy(sessionId) && !this.isCachedSessionConfigCurrent(sessionId, cached)) {
      await this.evictCachedSession(sessionId, cached, "config version changed");
    }
  }

  private trackPendingEviction(
    sessionId: string,
    eviction: Promise<boolean>,
    label: string,
  ): Promise<void> {
    const tracked = eviction.then(() => undefined, () => undefined);
    const previous = this.pendingEvictionPromises.get(sessionId);
    const combined = previous ? Promise.all([previous, tracked]).then(() => undefined) : tracked;
    this.pendingEvictionPromises.set(sessionId, combined);
    void combined.finally(() => {
      if (this.pendingEvictionPromises.get(sessionId) === combined) {
        this.pendingEvictionPromises.delete(sessionId);
      }
    });
    this.scheduleCacheOperation(eviction, label);
    return combined;
  }

  private async withContextMutationLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.contextMutationLocks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const chained = previous.then(() => current);
    this.contextMutationLocks.set(sessionId, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.contextMutationLocks.get(sessionId) === chained) {
        this.contextMutationLocks.delete(sessionId);
      }
    }
  }

  /** Rebuild one chat's system prompt at its next turn (or when its current turn ends). */
  invalidateSessionConfig(sessionId: string, reason: string): boolean {
    this.bumpConfigVersion(sessionId);
    if (!this.sessionObjects.has(sessionId)) return false;
    this.markCachedSessionForEviction(sessionId, reason);
    return true;
  }

  invalidateTaskSessionConfig(taskId: string, reason: string): number {
    const sessionIds = this.deps.taskStore.listSessionIdsForTask(taskId);
    let invalidatedSessions = 0;
    for (const sessionId of sessionIds) {
      // A soft instruction refresh must not force the next turn off a live agent's handle.
      if (!this.agentRegistry.hasProtectedAgents(sessionId)) this.bumpConfigVersion(sessionId);
      if (!this.sessionObjects.has(sessionId)) continue;
      this.markCachedSessionForEviction(sessionId, reason);
      invalidatedSessions += 1;
    }
    return invalidatedSessions;
  }

  private resolveEffectiveSessionCwd(opts: { sessionId?: string; task?: Pick<Task, "cwd"> | null }): string | undefined {
    return this.workspaceController.resolveEffectiveSessionCwd(opts);
  }

  getEffectiveSessionCwd(sessionId: string): string | undefined {
    if (isAnnexSession(sessionId)) return undefined;
    return this.resolveEffectiveSessionCwd({
      sessionId,
      task: this.findLinkedTask(sessionId),
    });
  }

  private persistSessionWorkspace(sessionId: string, cwd?: string): void {
    this.workspaceController.persistSessionWorkspace(sessionId, cwd);
  }

  requireAgentsSettled(sessionId: string): void {
    if (this.agentRegistry.hasProtectedAgents(sessionId)) {
      throw new Error("Wait for this chat's agents to finish or dismiss them before switching tasks or folders.");
    }
  }

  setSessionWorkspace(sessionId: string, cwd: string, opts: { allowDuringActiveTurn?: boolean } = {}): {
    cwd: string;
    source: "explicit";
    message: string;
  } {
    if (isAnnexSession(sessionId)) throw new Error("Use paths on the worker, not this device.");
    this.requireAgentsSettled(sessionId);
    return this.workspaceController.setSessionWorkspace(sessionId, cwd, opts);
  }

  resetSessionWorkspace(
    sessionId: string,
    opts: { allowDuringActiveTurn?: boolean; taskCwd?: string; taskId?: string } = {},
  ): {
    cwd: string;
    source: "task-default";
    message: string;
  } {
    if (isAnnexSession(sessionId)) throw new Error("Use paths on the worker, not this device.");
    this.requireAgentsSettled(sessionId);
    return this.workspaceController.resetSessionWorkspace(sessionId, opts);
  }

  private flushPendingSessionEviction(sessionId: string): void {
    const session = this.sessionObjects.get(sessionId);
    if (session && this.isDrainingSession(session)) {
      this.scheduleCacheOperation(this.trimSessionCache("runtime change"), "retiring idle sessions");
    }
    if (!this.pendingSessionEvictions.has(sessionId) || this.isSessionBusy(sessionId)
      || this.agentRegistry.hasProtectedAgents(sessionId)) return;
    this.pendingSessionEvictions.delete(sessionId);
    this.trackPendingEviction(
      sessionId,
      this.evictCachedSession(sessionId, undefined, "flushing pending eviction"),
      `flushing pending eviction for ${sessionId}`,
    );
    this.scheduleCacheOperation(
      this.trimSessionCache("session protection ended"),
      "trimming the session cache after protection ended",
    );
  }

  private markCachedSessionForEviction(sessionId: string, reason: string): void {
    if (!this.sessionObjects.has(sessionId)) return;
    const alreadyPending = this.pendingSessionEvictions.has(sessionId);
    this.pendingSessionEvictions.add(sessionId);
    if (!alreadyPending) {
      console.warn(`[sdk] [${sessionId.slice(0, 8)}] Scheduling cached session refresh after ${reason}`);
    }
    this.flushPendingSessionEviction(sessionId);
  }

  /** Waits for run end: evicting mid-turn makes resume rewrite fc_call items (400 Duplicate). */
  private deferMcpStatusSessionEviction(sessionId: string, reason: string): void {
    if (!this.sessionObjects.has(sessionId)) return;
    const alreadyPending = this.pendingSessionEvictions.has(sessionId);
    this.pendingSessionEvictions.add(sessionId);
    if (!alreadyPending) {
      console.warn(`[sdk] [${sessionId.slice(0, 8)}] Deferring cached session refresh until run completion: ${reason}`);
    }
  }

  private async awaitSessionCleanup(sessionId: string): Promise<void> {
    while (true) {
      const cleanups = await this.enqueueCache("await-cleanup", sessionId, () => {
        const matching = [...this.cleanupOwnership.values()]
          .filter((record) => record.sessionId === sessionId);
        if (matching.some((record) => record.phase !== "release-pending" || !record.promise)) {
          throw new Error(`Session ${sessionId} has cleanup that could not complete`);
        }
        return matching.map((record) => record.promise!);
      });
      if (cleanups.length === 0) return;
      const results = await Promise.all(cleanups);
      if (results.some((completed) => !completed)) {
        throw new Error(`Session ${sessionId} has cleanup that could not complete`);
      }
    }
  }

  private async beginSessionResume(
    sessionId: string,
    sessionConfig: ResumeSettings,
    options: ResumeAdmission = {},
  ): Promise<SessionResumeLease | null> {
    const lease = { sessionId, token: Symbol(sessionId) };
    if (this.backend) this.backendWork.set(lease.token, this.backend);
    try {
      const admitted = await this.admitSessionResume(lease, sessionConfig, options);
      if (!admitted) this.endBackendWork(lease.token);
      return admitted;
    } catch (error) {
      if (this.capacity.hasResume(lease.token)) this.endSessionResume(lease);
      else this.endBackendWork(lease.token);
      throw error;
    }
  }

  private async admitSessionResume(
    lease: SessionResumeLease,
    sessionConfig: ResumeSettings,
    options: ResumeAdmission,
  ): Promise<SessionResumeLease | null> {
    const { sessionId } = lease;
    // Creation holds the runtime handle; a resume now would take its events and tool requests.
    if (this.isSessionCreationPending(sessionId)) {
      throw new Error(`Session ${sessionId} is still being created`);
    }
    if (this.settlingTimedOutSessionResumes.has(sessionId)) {
      throw new Error(BACKEND_RECONNECTING_MESSAGE);
    }
    await this.awaitSessionCleanup(sessionId);
    if (this.settlingTimedOutSessionResumes.has(sessionId)) {
      throw new Error(BACKEND_RECONNECTING_MESSAGE);
    }
    if (this.sessionObjects.has(sessionId) && !options.reserveCachedSession) {
      this.touchSessionTree(sessionId);
      this.resumingSessions.set(sessionId, (this.resumingSessions.get(sessionId) ?? 0) + 1);
      return lease;
    }
    if (
      this.pendingSessionResumeAdmissions.has(sessionId)
      || this.resumingSessions.has(sessionId)
    ) {
      throw new Error(`Session ${sessionId} already has a resume in progress`);
    }
    this.pendingSessionResumeAdmissions.add(sessionId);
    try {
      const admitted = await this.waitForSessionCapacity(sessionConfig, {
        isCancelled: options.isCancelled,
        reserve: (reservation) => {
          this.capacity.reserveResume(lease.token, reservation);
          this.touchSessionTree(sessionId);
          this.resumingSessions.set(sessionId, 1);
        },
      });
      await this.awaitSessionCleanup(sessionId);
      // Only journals predating native tiers need the Bridge sidecar.
      if (admitted && sessionConfig.enableExperimentalMode && sessionConfig.contextTier === undefined) {
        const persisted = this.readPersistedSessionModelState(sessionId);
        if (persisted.contextTier) {
          const native = await deriveModelStateFromEventsFileAsync(this.getSessionEventsPath(sessionId));
          if (native.contextTier === undefined && (!native.model || native.model === persisted.model)) {
            sessionConfig.contextTier = persisted.contextTier;
          }
        }
      }
      return admitted ? lease : null;
    } finally {
      this.pendingSessionResumeAdmissions.delete(sessionId);
    }
  }

  /** A chat the runtime never saved can't resume, so it's recreated under the same id. */
  private async resumeRuntimeSession(
    backend: AgentBackend,
    sessionId: string,
    resumeConfig: AgentSessionConfig,
    recreate?: { model: string; onRecreate: () => void },
  ): Promise<AgentSession> {
    try {
      return await backend.resumeSession(sessionId, resumeConfig);
    } catch (error) {
      if (isAnnexSession(sessionId)) throw error;
      const recreateConfig = await this.configToRecreateUnsavedSession(sessionId, error, recreate?.model);
      if (!recreateConfig) throw error;
      const startedAt = Date.now();
      console.warn(`[sdk] [${sessionId.slice(0, 8)}] The runtime never saved this chat; creating its session again`);
      const session = await backend.createSession(recreateConfig);
      if (session.sessionId !== sessionId) {
        try { await session.disconnect?.(); } catch { /* best-effort */ }
        throw error;
      }
      recreate?.onRecreate();
      this.recordSpan("session.recreateUnsaved", Date.now() - startedAt, sessionId);
      return session;
    }
  }

  /** The create config for a chat that can be made again (see `resumeRuntimeSession`). */
  private async configToRecreateUnsavedSession(
    sessionId: string,
    error: unknown,
    model?: string,
  ): Promise<BuiltSessionConfig | undefined> {
    const message = error instanceof Error ? error.message : String(error);
    // agent-text-audit: error (agent runtime and file system errors)
    if (!/\bSession not found\b/i.test(message) || !this.isSessionStatePathSegment(sessionId)) return undefined;
    const directory = this.getSessionStateDir(sessionId);
    const exists = (name: string) => access(join(directory, name)).then(() => true, () => false);
    const [hasEvents, hasLaunchContext, hasModelState] = await Promise.all([
      exists("events.jsonl"),
      exists(SESSION_LAUNCH_CONTEXT_FILE),
      exists(BRIDGE_SESSION_MODEL_STATE_FILE),
    ]);
    // Failing saved history is another problem; a folder the Bridge did not make is not ours.
    if (hasEvents || !(hasLaunchContext || hasModelState)) return undefined;
    let launch: SessionLaunchContext = {};
    try {
      launch = readSessionLaunchContext(directory);
    } catch { /* made again without its launch details */ }
    // A model switch makes it on the target model: the stored one may be retired.
    const persisted: PersistedSessionModelState = model
      ? { model }
      : this.readPersistedSessionModelState(sessionId);
    const modelMetadata = this.modelMetadata;
    return this.buildSessionConfig({
      sessionId,
      task: this.findLinkedTask(sessionId),
      ...(launch.scheduleContext ? { scheduleContext: launch.scheduleContext } : {}),
      ...(persisted.model ? { modelOverride: persisted.model } : {}),
      ...(persisted.reasoningEffort ? { reasoningEffortOverride: persisted.reasoningEffort } : {}),
      ...(persisted.contextTier ? { contextTierOverride: persisted.contextTier } : {}),
      ...(modelMetadata ? { modelMetadata } : {}),
    });
  }

  private endSessionResume(lease: SessionResumeLease): void {
    const { sessionId } = lease;
    this.capacity.releaseResume(lease.token);
    this.endBackendWork(lease.token);
    const count = this.resumingSessions.get(sessionId) ?? 0;
    if (count <= 1) {
      this.resumingSessions.delete(sessionId);
    } else {
      this.resumingSessions.set(sessionId, count - 1);
    }
    this.sessionRunner.followRuntimeTurn(sessionId);
    this.notifySessionCapacityChanged();
    this.notifySessionReleased(sessionId);
    this.scheduleCacheOperation(
      this.trimSessionCache("session resume ended"),
      "trimming the session cache after a resume",
    );
  }

  private resumeAgentSessionWithTimeout(
    owningBackend: AgentBackend,
    sessionId: string,
    resume: Promise<AgentSession>,
    timeoutMessage: string,
    purpose: ResumePurpose,
  ): Promise<AgentSession> {
    const sid = sessionId.slice(0, 8);
    const owner = this.captureRuntimeOwner(owningBackend);
    const token = Symbol(sessionId);
    const startedAt = Date.now();
    let slow = false;
    let timedOut = false;
    let wrapperEnded = false;
    let pid: number | undefined;
    const diagnostic = (outcome: "slow" | "ping" | "timeout" | "backend-resolved" | "backend-rejected", ping?: string): void => {
      if (!slow) return;
      let connection = "unavailable";
      try {
        const status = owningBackend.getConnectionStatus?.();
        pid ??= status?.pid;
        connection = status?.state ?? "unsupported";
      } catch {
        console.warn(`[sdk] [${sid}] Resume diagnostic snapshot failed`);
      }
      this.recordSpan("session.resume.diagnostic", Date.now() - startedAt, sessionId, {
        attemptId: owner.lease, generation: owner.generation, pid: pid ?? null,
        purpose, outcome, timedOut, wrapperEnded, connection, ping,
      });
    };
    const checkpoint = setTimeout(() => {
      slow = true;
      diagnostic("slow");
      // This probe is observational: never use recovery-capable probeHealth here.
      void Promise.resolve().then(() => owningBackend.diagnosticPing?.() ?? "unsupported").then(
        (ping) => diagnostic("ping", ping),
        () => diagnostic("ping", "failed"),
      );
    }, 30_000);
    checkpoint.unref?.();
    // Observe backend settlement, not awaitOwnedSession's fence race.
    void resume.then(
      () => diagnostic("backend-resolved"),
      () => diagnostic("backend-rejected"),
    );
    const isCurrentBackend = () => this.ownsRuntime(owner);
    const holdsBarrier = () => this.settlingTimedOutSessionResumes.get(sessionId)?.token === token;
    const releaseBarrier = (): void => {
      const barrier = this.settlingTimedOutSessionResumes.get(sessionId);
      if (barrier?.token !== token) return;
      clearTimeout(barrier.watchdog);
      this.settlingTimedOutSessionResumes.delete(sessionId);
      this.notifySessionCapacityChanged();
      this.retireIfDrained(owningBackend);
    };
    const recover = (detail: string) => {
      if (!isCurrentBackend()) return;
      this.handleBackendDisconnect(
        owningBackend,
        { at: new Date().toISOString(), reason: "rpc-timeout", detail },
        { sessionId, operation: "resume", startedAtMs: startedAt },
      );
    };
    const recoverIfStuck = async (detail: string, stuck: () => boolean) => {
      const reason = `rpc-timeout: ${detail}`;
      if (await this.stillNeedsFencing(owningBackend, reason, SESSION_RESUME_TIMEOUT_MS, stuck)) recover(detail);
    };
    return resumeSessionWithTimeout(this.awaitOwnedSession(owner, resume), timeoutMessage, undefined, {
      onTimeout: () => {
        timedOut = true;
        slow = true;
        diagnostic("timeout");
        if (!isCurrentBackend()) return;
        const detail = `session resume exceeded ${SESSION_RESUME_TIMEOUT_MS / 1_000}s for session ${sessionId}`;
        const watchdog = setTimeout(
          () => void recoverIfStuck(`timed-out resume never settled for session ${sessionId}`, holdsBarrier),
          SESSION_RESUME_TIMEOUT_MS,
        );
        watchdog.unref?.();
        this.settlingTimedOutSessionResumes.set(sessionId, { backend: owningBackend, token, watchdog });
        this.notifySessionCapacityChanged();
        const hasProbe = typeof owningBackend.probeHealth === "function";
        const anotherResumeStuck = () => [...this.settlingTimedOutSessionResumes.values()]
          .some((barrier) => barrier.token !== token && barrier.backend === owningBackend);
        // One slow resume on a runtime that still answers fails only its own request.
        if (hasProbe && !anotherResumeStuck()) {
          void this.probeBackendHealth(`rpc-timeout: ${detail}`, owningBackend).then((healthy) => { if (!healthy) recover(detail); });
        } else {
          void recoverIfStuck(detail, () => holdsBarrier() && (!hasProbe || anotherResumeStuck()));
        }
      },
      disconnectLateSession: async (session) => {
        this.sessionRuntimeOwners.set(session, owner);
        // A release that fails or hangs here is judged by its own lease's retirement deadline.
        if (holdsBarrier() && isCurrentBackend()) {
          await this.disposeSession(sessionId, session, "cleaning up timed-out session resume");
        }
      },
      onLateError: (error) => {
        console.warn(`[sdk] [${sid}] Timed-out session resume cleanup failed:`, error);
      },
      onLateSettled: () => {
        // While this runtime is fenced, the barrier is released with everything else it owned.
        if (!this.isRetiring(owningBackend)) releaseBarrier();
      },
    }).finally(() => {
      wrapperEnded = true;
      clearTimeout(checkpoint);
    });
  }

  private releaseTimedOutSessionResumeBarriers(backend?: AgentBackend): void {
    for (const [id, barrier] of this.settlingTimedOutSessionResumes) {
      if (backend && barrier.backend !== backend) continue;
      clearTimeout(barrier.watchdog);
      this.settlingTimedOutSessionResumes.delete(id);
      this.notifySessionCapacityChanged();
    }
  }

  private withSessionResumeLifecycle(options: SessionResumeLifecycleOptions): Promise<AgentSession>;
  private withSessionResumeLifecycle<T>(
    options: SessionResumeLifecycleOptions,
    operation: (session: AgentSession) => T | Promise<T>,
  ): Promise<T>;
  private async withSessionResumeLifecycle<T>(
    options: SessionResumeLifecycleOptions,
    operation?: (session: AgentSession) => T | Promise<T>,
  ): Promise<AgentSession | T> {
    const {
      backend,
      sessionId,
      sessionConfig,
      sessionConfigVersion,
      buildSessionConfig,
      cancellationMessage,
      timeoutMessage,
      purpose,
      reuseCachedSession = false,
      reserveCachedSession = false,
      beforeResume,
      flushPendingEviction = true,
    } = options;
    const owner = this.captureRuntimeOwner(backend);
    const buildFreshConfig = (): { config: { mcpServers?: Record<string, McpServerConfig> }; version: number } => {
      const version = this.getConfigVersion(sessionId);
      const config = buildSessionConfig
        ? buildSessionConfig()
        : this.buildSessionConfig({ sessionId, task: this.findLinkedTask(sessionId), forResume: true });
      return { config, version };
    };
    let prepared = sessionConfig !== undefined
      ? { config: sessionConfig, version: sessionConfigVersion ?? this.getConfigVersion(sessionId) }
      : buildFreshConfig();

    if (this.pendingEvictionPromises.has(sessionId) || this.pendingSessionEvictions.has(sessionId)) {
      await this.awaitPendingConfigRefresh(sessionId);
    }
    if (this.getConfigVersion(sessionId) !== prepared.version) {
      prepared = buildFreshConfig();
    }
    const resumeLease = await this.beginSessionResume(
      sessionId,
      prepared.config,
      { reserveCachedSession, isCancelled: options.isCancelled },
    );
    if (!resumeLease) throw new Error(cancellationMessage);

    try {
      this.assertRuntimeOwner(owner);
      let session: AgentSession | undefined;
      const maxAttempts = 3;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (this.getConfigVersion(sessionId) !== prepared.version) {
          prepared = buildFreshConfig();
        }
        session = attempt === 0 && reuseCachedSession ? this.sessionObjects.get(sessionId) : undefined;
        if (session && !this.isCachedSessionConfigCurrent(sessionId, session)) {
          await this.abandonCachedSession(sessionId, session);
          session = undefined;
        }
        if (!session) {
          if (attempt === 0) await beforeResume?.();
          this.assertRuntimeOwner(owner);
          if (this.getConfigVersion(sessionId) !== prepared.version) {
            prepared = buildFreshConfig();
          }
          const { config: activeConfig, version: capturedVersion } = prepared;
          const resume = this.resumeRuntimeSession(backend, sessionId, activeConfig);
          const resumedSession = timeoutMessage
            ? await this.resumeAgentSessionWithTimeout(backend, sessionId, resume, timeoutMessage, purpose ?? "reload")
            : await this.awaitOwnedSession(owner, resume);
          this.sessionRuntimeOwners.set(resumedSession, owner);
          this.assertRuntimeOwner(owner);
          session = await this.cacheResumedSession(sessionId, resumedSession, activeConfig, capturedVersion);
        }
        if (this.isCachedSessionConfigCurrent(sessionId, session) || attempt === maxAttempts - 1) break;
        console.warn(`[sdk] [${sessionId.slice(0, 8)}] Session config changed during resume; retrying (${attempt + 1}/${maxAttempts - 1})`);
        await this.abandonCachedSession(sessionId, session);
        session = undefined;
        prepared = buildFreshConfig();
      }

      if (!operation) return session!;
      return await operation(session!);
    } finally {
      this.endSessionResume(resumeLease);
      if (flushPendingEviction) {
        this.flushPendingSessionEviction(sessionId);
      }
    }
  }

  private isSessionResuming(sessionId: string): boolean {
    return this.pendingSessionResumeAdmissions.has(sessionId)
      || (this.resumingSessions.get(sessionId) ?? 0) > 0;
  }

  private getPendingInteractionCount(sessionId: string): number {
    const counts = this.pendingInteractionCounts.get(sessionId);
    return (counts?.userInput ?? 0) + (counts?.elicitation ?? 0) + (counts?.shellAuth ?? 0);
  }

  private getPendingUserInputOnlyCount(sessionId: string): number {
    return this.pendingInteractionCounts.get(sessionId)?.userInput ?? 0;
  }

  private emitPendingInteractionStatus(sessionId: string): void {
    const pendingUserInputCount = this.getPendingInteractionCount(sessionId);
    this.deps.globalBus.emit({
      type: "session:user-input",
      sessionId,
      pendingUserInputCount,
      needsUserInput: pendingUserInputCount > 0,
    });
  }

  private setPendingInteractionCounts(
    sessionId: string,
    counts: PendingInteractionCounts,
    emit = true,
  ): void {
    const normalized: PendingInteractionCounts = {
      userInput: Math.max(0, counts.userInput),
      elicitation: Math.max(0, counts.elicitation),
      shellAuth: Math.max(0, counts.shellAuth),
    };
    const current = this.pendingInteractionCounts.get(sessionId) ?? NO_PENDING_INTERACTIONS;
    if (normalized.userInput === 0 && normalized.elicitation === 0 && normalized.shellAuth === 0) {
      this.pendingInteractionCounts.delete(sessionId);
    } else {
      this.pendingInteractionCounts.set(sessionId, normalized);
    }

    if (
      emit
      && (
        current.userInput !== normalized.userInput
        || current.elicitation !== normalized.elicitation
        || current.shellAuth !== normalized.shellAuth
      )
    ) {
      this.emitPendingInteractionStatus(sessionId);
    }
  }

  private nextPendingInteractionReconcileGeneration(sessionId: string): number {
    const generation = (this.pendingInteractionReconcileGeneration.get(sessionId) ?? 0) + 1;
    this.pendingInteractionReconcileGeneration.set(sessionId, generation);
    return generation;
  }

  /** Runtime keeps unanswered requests after an abort and replays them; clear now, cancel async. */
  private cancelPendingInteractions(sessionId: string): void {
    // Bridge holds shell prompts itself, so they are answered (cancelled) here and now.
    this.shellAuthRequests.cancelSession(sessionId, "session_ended");
    // Read the bus now: once the terminal event lands, the registry may return the next run's bus.
    const bus = this.deps.eventBusRegistry.getBus(sessionId);
    const indexed = bus?.getPendingInteractionIndex();
    const hadPendingInteractions = this.getPendingInteractionCount(sessionId) > 0
      || (indexed?.pendingUserInputs.length ?? 0) > 0
      || (indexed?.pendingElicitations.length ?? 0) > 0;
    this.nextPendingInteractionReconcileGeneration(sessionId);
    this.setPendingInteractionCounts(sessionId, NO_PENDING_INTERACTIONS);

    const session = this.sessionObjects.get(sessionId);
    if (!hadPendingInteractions || !session || this.shuttingDown) {
      bus?.clearPendingInteractionIndex();
      return;
    }
    const cleanup = this.cancelRuntimePendingInteractions(sessionId, session, indexed)
      .finally(() => {
        bus?.clearPendingInteractionIndex();
        if (this.pendingInteractionCleanups.get(sessionId) === cleanup) {
          this.pendingInteractionCleanups.delete(sessionId);
        }
      });
    this.pendingInteractionCleanups.set(sessionId, cleanup);
  }

  /** Use only the captured run-scoped index; a later runtime snapshot could hit the next run. */
  private async cancelRuntimePendingInteractions(
    sessionId: string,
    session: AgentSession,
    indexed?: PendingInteractionSnapshot,
  ): Promise<void> {
    const deadline = createDeadline(PENDING_INTERACTION_SNAPSHOT_TIMEOUT_MS);
    const warn = (error: unknown) => {
      console.warn(
        `[sdk] [${sessionId.slice(0, 8)}] Failed to cancel a pending interaction request:`,
        error instanceof Error ? error.message : error,
      );
    };
    const bounded = async <T>(operation: () => Promise<T>): Promise<T> => {
      const outcome = await settleByDeadline(operation, deadline);
      if (outcome.status === "fulfilled") return outcome.value;
      if (outcome.status === "rejected") throw outcome.error;
      throw new Error(
        `Pending interaction cancellation timed out after ${PENDING_INTERACTION_SNAPSHOT_TIMEOUT_MS}ms`,
      );
    };
    const cancelEach = (
      requests: { requestId: string }[],
      cancel: (requestId: string) => Promise<boolean>,
    ): Promise<unknown>[] =>
      requests.map((request) => bounded(() => cancel(request.requestId)).catch(warn));

    await Promise.all([
      ...cancelEach(
        indexed?.pendingUserInputs ?? [],
        (requestId) => session.respondToUserInput(requestId, DISMISSED_USER_INPUT_RESPONSE),
      ),
      ...cancelEach(
        indexed?.pendingElicitations ?? [],
        (requestId) => session.tryRespondToElicitation(requestId, CANCELED_ELICITATION_RESPONSE),
      ),
    ]);
  }

  /** False for a session nobody can answer, such as a background worker. */
  canRequestElicitation(sessionId: string): boolean {
    return typeof this.sessionObjects.get(sessionId)?.requestElicitation === "function";
  }

  /** Asks the chat's user a form for a Bridge tool; handled like the agent's own questions. */
  requestElicitation(
    sessionId: string,
    request: { message: string; requestedSchema: unknown },
  ): Promise<AgentElicitationResponse> {
    const session = this.sessionObjects.get(sessionId);
    if (!session?.requestElicitation) {
      return Promise.reject(new Error("This chat cannot ask its user a question right now."));
    }
    return session.requestElicitation(request);
  }

  /** Auto-answers overdue questions like CLI autopilot; never rejects, retried next tick. */
  private async autoAnswerOverdueInteractions(sessionId: string): Promise<void> {
    const session = this.sessionObjects.get(sessionId);
    const bus = this.deps.eventBusRegistry.getBus(sessionId);
    if (!session || !bus || bus.complete) return;
    const now = Date.now();
    const timestamp = new Date(now).toISOString();
    // A request without a parseable timestamp compares false here and stays with the user.
    const isOverdue = (request: { requestedAt?: string }) =>
      now - Date.parse(request.requestedAt ?? "") >= PENDING_INTERACTION_AUTO_ANSWER_MS;
    const attempt = async (
      kind: "user_input" | "elicitation",
      request: { requestId: string; requestedAt?: string },
      action: string,
      respond: () => Promise<boolean>,
      settle: (answered: boolean) => void,
    ): Promise<void> => {
      try {
        // False means the runtime no longer holds the request, so the entry is dropped either way.
        const answered = await respond();
        settle(answered);
        const waitedMs = now - Date.parse(request.requestedAt ?? "");
        console.warn(
          `[sdk] [${sessionId.slice(0, 8)}] ${answered ? `Auto-answered (${action})` : "Dropped stale"} ${kind} ${request.requestId} after ${Math.round(waitedMs / 60_000)} min without a response`,
        );
        this.recordSpan("session.pending_interaction.auto_answer", 0, sessionId, {
          kind,
          action,
          answered,
          waitedMs,
          reason: "unanswered",
        });
      } catch (error) {
        console.warn(
          `[sdk] [${sessionId.slice(0, 8)}] Failed to auto-answer ${kind} ${request.requestId}:`,
          error instanceof Error ? error.message : error,
        );
      }
    };

    const pending = bus.getPendingInteractionIndex();
    for (const request of pending.pendingUserInputs.filter(isOverdue)) {
      const response = { answer: AUTOMATIC_ANSWERS.unanswered, wasFreeform: true };
      await attempt(
        "user_input",
        request,
        "answer",
        () => session.respondToUserInput(request.requestId, response),
        (answered) => answered
          ? bus.emitUserInputAnswered(request.requestId, response, timestamp)
          : bus.emitUserInputCanceled(request.requestId, { reason: "answered_elsewhere", timestamp }),
      );
    }
    for (const request of pending.pendingElicitations.filter(isOverdue)) {
      // Only the agent's own ask_user form gets a reply. Anything else is cancelled.
      const response: AgentElicitationResponse = automaticFormAnswer(request, "unanswered")
        ?? CANCELED_ELICITATION_RESPONSE;
      await attempt(
        "elicitation",
        request,
        response.action,
        () => session.tryRespondToElicitation(request.requestId, response),
        (answered) => answered && response.action === "accept"
          ? bus.emitElicitationResolved(request.requestId, "accept", timestamp)
          : bus.emitElicitationCanceled(request.requestId, {
              reason: answered ? "session_ended" : "answered_elsewhere",
              timestamp,
            }),
      );
    }
    void this.reconcilePendingInteractionCounts(sessionId, session);
  }

  /** Autopilot reply; undefined if Bridge won't answer it, else whether the runtime took it. */
  private answerQuestionUnshown(
    sessionId: string,
    question: PendingQuestion,
    reason: AutomaticAnswerReason,
  ): Promise<boolean> | undefined {
    const session = this.sessionObjects.get(sessionId);
    if (!session) return undefined;
    const { requestId } = question.request;
    let respond: () => Promise<boolean>;
    let action: "answer" | AgentElicitationResponse["action"];
    if (question.kind === "user_input") {
      const response = { answer: AUTOMATIC_ANSWERS[reason], wasFreeform: true };
      respond = () => session.respondToUserInput(requestId, response);
      action = "answer";
    } else {
      const response = automaticFormAnswer(question.request, reason);
      if (!response) return undefined;
      respond = () => session.tryRespondToElicitation(requestId, response);
      action = response.action;
    }
    return this.sendUnshownReply(sessionId, question.kind, requestId, reason, action, respond);
  }

  /** Answers a question too invalid to show, so the runtime stops waiting; undefined without id. */
  private answerUnshowableQuestion(
    sessionId: string,
    kind: PendingQuestion["kind"],
    request: unknown,
    problem: string,
  ): Promise<boolean> | undefined {
    const session = this.sessionObjects.get(sessionId);
    if (!session || !isRecord(request)) return undefined;
    const requestId = typeof request.requestId === "string" && request.requestId.trim()
      ? request.requestId
      : undefined;
    if (!requestId) return undefined;
    const answer = unshowableQuestionAnswer(problem);
    if (kind === "user_input") {
      const response = { answer, wasFreeform: true };
      return this.sendUnshownReply(sessionId, kind, requestId, "unshowable", "answer", () =>
        session.respondToUserInput(requestId, response));
    }
    const schema = isRecord(request.requestedSchema) ? request.requestedSchema : undefined;
    const properties = schema && isRecord(schema.properties) ? schema.properties : undefined;
    const response = formAnswer(properties, request.elicitationSource, answer) ?? CANCELED_ELICITATION_RESPONSE;
    return this.sendUnshownReply(sessionId, kind, requestId, "unshowable", response.action, () =>
      session.tryRespondToElicitation(requestId, response));
  }

  private sendUnshownReply(
    sessionId: string,
    kind: PendingQuestion["kind"],
    requestId: string,
    reason: AutomaticAnswerReason,
    action: "answer" | AgentElicitationResponse["action"],
    respond: () => Promise<boolean>,
  ): Promise<boolean> {
    const label = `[sdk] [${sessionId.slice(0, 8)}]`;
    const subject = `${kind} ${requestId}`;
    return (async () => {
      const startedAt = Date.now();
      let answered = false;
      try {
        answered = await respond();
        console.log(answered
          ? `${label} Answered ${subject} for the user without showing it (${reason})`
          : `${label} The runtime did not take the automatic reply to ${subject} (${reason})`);
      } catch (error) {
        console.warn(
          `${label} Failed to answer ${subject} for the user (${reason}):`,
          error instanceof Error ? error.message : error,
        );
      }
      this.recordSpan("session.pending_interaction.auto_answer", Date.now() - startedAt, sessionId, {
        kind,
        action,
        answered,
        waitedMs: 0,
        reason,
      });
      return answered;
    })();
  }

  private recordPendingInteractionEvent(
    sessionId: string,
    kind: PendingInteractionKind,
    state: "requested" | "completed",
    at?: string,
  ): void {
    const current = this.pendingInteractionCounts.get(sessionId) ?? NO_PENDING_INTERACTIONS;
    const key = PENDING_COUNT_KEY[kind];
    this.setPendingInteractionCounts(sessionId, {
      ...current,
      [key]: current[key] + (state === "requested" ? 1 : -1),
    });
    this.touchUserInputActivity(sessionId, at);
    const session = this.sessionObjects.get(sessionId);
    if (session) {
      void this.reconcilePendingInteractionCounts(sessionId, session);
    }
  }

  private busPendingInteractionIndex(sessionId: string): PendingInteractionSnapshot {
    const bus = this.deps.eventBusRegistry.getBus(sessionId);
    // A completed run must not revive prompts; terminal cleanup already took the ids it cancels.
    if (!bus || bus.complete) return emptyPendingInteractions();
    return bus.getPendingInteractionIndex();
  }

  /** No runtime method lists these (pendingRequests is permissions only); see contract test. */
  private listPendingUserInputViews(sessionId: string): PendingUserInputRequestView[] {
    return this.busPendingInteractionIndex(sessionId).pendingUserInputs;
  }

  private listPendingElicitationViews(sessionId: string): PendingElicitationRequestView[] {
    return this.busPendingInteractionIndex(sessionId).pendingElicitations;
  }

  private async reconcilePendingInteractionCounts(
    sessionId: string,
    session: AgentSession,
  ): Promise<void> {
    const generation = this.nextPendingInteractionReconcileGeneration(sessionId);
    // Later microtask so event bursts coalesce and a newer read can supersede this.
    await Promise.resolve();
    if (this.sessionObjects.get(sessionId) !== session) return;
    if (this.pendingInteractionReconcileGeneration.get(sessionId) !== generation) return;
    this.setPendingInteractionCounts(sessionId, countPendingInteractions(this.busPendingInteractionIndex(sessionId)));
  }

  /** Waits for terminal cleanup so reconnect never shows an already-resolved prompt. */
  async hydratePendingInteractions(sessionId: string): Promise<PendingInteractionSnapshot> {
    // Drain all cleanups: a run ending while we wait installs a new one.
    await this.settlePendingInteractionCleanups(sessionId);
    if (!this.sessionObjects.has(sessionId)) {
      return emptyPendingInteractions();
    }
    const snapshot = this.busPendingInteractionIndex(sessionId);
    // A cleanup that outlived the drain owns the counts for the run it ended.
    if (!this.pendingInteractionCleanups.has(sessionId)) {
      this.nextPendingInteractionReconcileGeneration(sessionId);
      this.setPendingInteractionCounts(sessionId, countPendingInteractions(snapshot));
    }
    return snapshot;
  }

  /** Drains terminal cleanups, each bounded; a pass cap keeps a reconnect from stalling. */
  private async settlePendingInteractionCleanups(sessionId: string): Promise<void> {
    for (let pass = 0; pass < PENDING_INTERACTION_CLEANUP_DRAIN_PASSES; pass++) {
      const cleanup = this.pendingInteractionCleanups.get(sessionId);
      if (!cleanup) return;
      await cleanup;
    }
  }

  private async runPendingInteractionOperation<T>(
    label: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const outcome = await settleByDeadline(
      operation,
      createDeadline(PENDING_INTERACTION_SNAPSHOT_TIMEOUT_MS),
    );
    if (outcome.status === "timed-out") {
      throw new PendingInteractionError(
        "backend_unavailable",
        `${label} timed out after ${PENDING_INTERACTION_SNAPSHOT_TIMEOUT_MS}ms`,
        { statusCode: 504 },
      );
    }
    if (outcome.status === "rejected") {
      const detail = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
      throw new PendingInteractionError(
        "backend_unavailable",
        `${label} failed: ${detail}`,
        { statusCode: 503 },
      );
    }
    return outcome.value;
  }

  private touchUserInputActivity(sessionId: string, timestamp?: string): void {
    const parsed = timestamp ? Date.parse(timestamp) : Number.NaN;
    this.touchSessionRun(sessionId, Number.isFinite(parsed) ? parsed : Date.now());
  }

  /** True when this manager's chats run on another device's runtime. */
  get isWorkerRuntime(): boolean {
    return !!this.deps.remote;
  }

  /** What a new interactive chat gets and is first sent. Creates, stores and announces nothing. */
  describeNewChat(options: NewChatDescriptionOptions): NewChatDescription {
    const { sessionId, profile, task } = options;
    const provenance = new PromptProvenance();
    const definitions = this.eligibleNativeBridgeToolDefinitions();
    const nativeBridgeTools = createNativeBridgeTools(definitions, { deferRarelyUsed: true });
    const config = this.composeSessionConfig({
      sessionId,
      ...(task ? { task } : {}),
      ...(options.model ? { modelOverride: options.model } : {}),
      ...(options.mcpServerIds ? { mcpServerIds: options.mcpServerIds } : {}),
      modelMetadata: options.modelMetadata,
    }, {
      profile,
      deps: { nativeBridgeTools, shellAuthenticationHandler: async () => ({ action: "cancel" }) },
      // No live run exists for this id, so there is no run state to read.
      runCallbacks: {},
      provenance,
    });
    const { block: contextBlock } = selectBridgeContext(this.deps, {
      isHelmChat: !!profile, task, delivered: emptyBridgeContextHashes(),
    });
    const conversation = profile?.conversationContext?.(sessionId, { afterLoss: false });
    const blocks = [conversation, contextBlock].filter((part): part is string => !!part);
    return {
      config, provenance,
      bridgeToolNames: definitions.map((definition) => definition.name),
      mode: DEFAULT_SEND_MODE,
      message: {
        prompt: [...blocks, options.userMessage].join("\n\n"),
        ...(blocks.length ? { displayPrompt: options.userMessage } : {}),
      },
    };
  }

  private buildSessionConfig(opts: SessionConfigOptions = {}) {
    return this.composeSessionConfig(opts, {
      profile: opts.sessionId ? this.deps.resolveSessionProfile?.(opts.sessionId) : undefined,
      deps: {
        nativeBridgeTools: this.resolveNativeBridgeTools(),
        permissionPolicy: this.backend?.permissionPolicy,
        shellAuthenticationHandler: this.shellAuthRequests.handler,
      },
      runCallbacks: {
        nextPersistentContext: (id, toolId) => this.sessionRunner.nextPersistentContext(id, toolId),
        imageHint: (id, added) => this.imageHints.imageHint(id, added),
        getAgentMode: (id) => this.sessionRunner.getSessionAgentMode(id),
      },
    });
  }

  private composeSessionConfig(opts: SessionConfigOptions, parts: {
    profile: SessionConfigProfile | undefined;
    deps: Pick<SessionConfigBuilderDeps, "nativeBridgeTools" | "permissionPolicy" | "shellAuthenticationHandler">;
    runCallbacks: ToolResultHookCallbacks;
    provenance?: PromptProvenance;
  }) {
    const modelMetadata = opts.modelMetadata ?? this.modelMetadata;
    const { profile } = parts;
    const cfg = buildSessionConfigWithDeps({
      ...(parts.provenance ? { provenance: parts.provenance } : {}),
      deps: { ...this.deps, ...parts.deps },
      options: {
        ...(opts.forResume && opts.sessionId
          ? readSessionLaunchContext(this.getSessionStateDir(opts.sessionId))
          : {}),
        ...opts,
        ...profile?.configOptions?.(),
        ...(this.deps.remote ? { cwdOverride: undefined, deviceGuidance: ANNEX_DEVICE_GUIDANCE } : {}),
        modelMetadata,
      },
      callbacks: {
        ...parts.runCallbacks,
        resolveEffectiveSessionCwd: (cwdOpts) => this.deps.remote ? undefined : this.resolveEffectiveSessionCwd(cwdOpts),
        getCopilotHome: () => this.getCopilotHome(),
        isNeutralWorkspaceCwd: (cwd) => this.workspaceController.isNeutralWorkspaceCwd(cwd),
      },
    });
    if (this.deps.remote) {
      // Count worker-local MCP processes without transporting either machine's credentials.
      cfg.mcpServers = Object.fromEntries(Array.from({ length: this.deps.remote.localServers },
        (_, i) => [`worker-${i}`, { type: "local", command: "worker", args: [], tools: ["*"] }]));
      delete cfg.workingDirectory;
    }
    return profile ? profile.apply(cfg) : cfg;
  }

  private shouldUseNativeBridgeTools(): boolean {
    return Boolean(
      this.deps.bridgeToolsMcpServer
        && this.backend?.capabilities.nativeBridgeTools
        && this.backend.capabilities.eagerNativeTools,
    );
  }

  private eligibleNativeBridgeToolDefinitions(): BridgeToolDefinition[] {
    return this.deps.bridgeToolsMcpServer
      ?.getToolDefinitions("all")
      .filter(tool => !BRIDGE_EXCLUDED_TOOLS.includes(tool.name) && (!this.deps.remote || annexParentTools.has(tool.name))) ?? [];
  }

  private resolveNativeBridgeTools(): BridgeNativeTool[] | undefined {
    if (!this.shouldUseNativeBridgeTools()) return undefined;
    const definitions = this.eligibleNativeBridgeToolDefinitions();
    if (definitions.length === 0) return undefined;
    return createNativeBridgeTools(definitions, { deferRarelyUsed: true });
  }

  private loadModelMetadata(
    client: AgentBackend,
    options: { useCache: boolean },
  ): Promise<ModelMetadataFetchResult> {
    if (client !== this.backend || (options.useCache && this.modelMetadata)) {
      return Promise.resolve({ models: this.modelMetadata ?? [], superseded: client !== this.backend });
    }
    if (this.modelMetadataLoad) return this.modelMetadataLoad;

    const promise = this.holdBackendFor(client, client.listModels()).then((models) => {
      const superseded = client !== this.backend;
      if (!superseded && models.length > 0) {
        this.modelMetadata = models;
      }
      return { models, superseded };
    });
    this.modelMetadataLoad = promise;
    const clear = () => {
      if (this.modelMetadataLoad === promise) this.modelMetadataLoad = null;
    };
    void promise.then(clear, clear);
    return promise;
  }

  private async loadModelMetadataForValidation(
    useCache: boolean,
  ): Promise<ModelMetadataFetchResult | undefined> {
    const outcome = await settleByDeadline(
      () => this.loadModelMetadata(this.getBackend(), { useCache }),
      createDeadline(MODEL_METADATA_VALIDATION_TIMEOUT_MS),
    );
    if (outcome.status === "fulfilled") {
      return !outcome.value.superseded && outcome.value.models.length > 0
        ? outcome.value
        : undefined;
    }
    console.warn(
      "[sdk] Failed to load model metadata:",
      outcome.status === "timed-out"
        ? `timed out after ${MODEL_METADATA_VALIDATION_TIMEOUT_MS}ms`
        : outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
    );
    return undefined;
  }

  private async loadModelMetadataForRuntime(client: AgentBackend): Promise<AgentModelInfo[] | undefined> {
    try {
      const loaded = await this.loadModelMetadata(client, { useCache: true });
      if (loaded.superseded) return this.modelMetadata;
      return loaded.models.length > 0 ? loaded.models : this.modelMetadata;
    } catch (error) {
      console.warn(
        "[sdk] Failed to load model metadata for session configuration:",
        error instanceof Error ? error.message : String(error),
      );
      return this.modelMetadata;
    }
  }

  private validateModelSelectionAgainstMetadata(
    selection: ModelSelection,
    models: readonly AgentModelInfo[],
  ): string | undefined {
    const selected = models.find((candidate) => candidate.id === selection.model);
    if (!selected) {
      return `Model is not available: ${selection.model}`;
    }
    if (selected.policy?.state === "disabled") {
      return `Model is disabled by policy: ${selection.model}`;
    }
    if (
      selection.reasoningEffort
      && !selected.supportedReasoningEfforts?.some((effort) => effort === selection.reasoningEffort)
    ) {
      const available = selected.supportedReasoningEfforts ?? [];
      return available.length > 0
        ? `reasoningEffort must be one of: ${available.join(", ")}`
        : `Model does not expose configurable reasoning effort: ${selection.model}`;
    }
    if (selection.contextTier === "long_context" && !modelSupportsLongContext(selected)) {
      return `Model does not support long context: ${selection.model}`;
    }
    return undefined;
  }

  async validateModelSelection(
    selection: ModelSelection,
  ): Promise<ModelSelectionValidationResult> {
    const normalized: ModelSelection = {
      model: selection.model.trim(),
      ...(selection.reasoningEffort?.trim() ? { reasoningEffort: selection.reasoningEffort.trim() } : {}),
      ...(selection.contextTier ? { contextTier: selection.contextTier } : {}),
    };
    const cached = this.modelMetadata;
    if (!cached) {
      const loaded = await this.loadModelMetadataForValidation(true);
      if (!loaded) return { ok: true };
      const error = this.validateModelSelectionAgainstMetadata(normalized, loaded.models);
      return error ? { ok: false, error } : { ok: true };
    }

    const cachedError = this.validateModelSelectionAgainstMetadata(normalized, cached);
    if (!cachedError) return { ok: true };

    const refreshed = await this.loadModelMetadataForValidation(false);
    if (!refreshed) return { ok: true };
    const refreshedError = this.validateModelSelectionAgainstMetadata(normalized, refreshed.models);
    return refreshedError ? { ok: false, error: refreshedError } : { ok: true };
  }

  private persistSessionModelState(
    sessionId: string,
    state: PersistedSessionModelState,
  ): void {
    try {
      writePersistedSessionModelState(this.getSessionStateDir(sessionId), state);
    } catch (error) {
      console.warn(
        `[sdk] [${sessionId.slice(0, 8)}] Failed to persist Bridge model state: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private readPersistedSessionModelState(sessionId: string): PersistedSessionModelState {
    return readPersistedSessionModelState(this.getSessionStateDir(sessionId));
  }

  private supportsSessionToolInitialization(): boolean {
    return this.shouldUseNativeBridgeTools()
      && this.backend?.capabilities?.toolMetadataWarmup === true;
  }

  private async warmNativeBridgeTools(sessionId: string, session: AgentSession): Promise<void> {
    if (!this.supportsSessionToolInitialization()) return;
    const bridgeTools = this.eligibleNativeBridgeToolDefinitions().map((tool) => tool.name);
    const excluded = new Set(session.excludedTools ?? []);
    const expectedTools = (this.deps.resolveSessionProfile?.(sessionId)?.expectedToolNames(bridgeTools) ?? bridgeTools)
      .filter((name) => !excluded.has(name));
    const startedAt = Date.now();
    let outcome = "ready";
    let phase = "discovery";
    try {
      await session.initializeTools();
      this.recordSpan("session.tools.discovery", Date.now() - startedAt, sessionId);
      phase = "metadata";
      const metadataStartedAt = Date.now();
      const metadata = await session.getCurrentToolMetadata();
      this.recordSpan("session.tools.metadata", Date.now() - metadataStartedAt, sessionId);
      phase = "validation";
      if (!Array.isArray(metadata?.tools) && expectedTools.length > 0) {
        throw new Error("Native Bridge tool metadata unavailable after initialization");
      }
      const tools = metadata?.tools ?? [];
      const toolNames = new Set(tools.map((tool) => tool.name));
      const missing = expectedTools.filter((name) => !toolNames.has(name));
      const deferred = tools
        .filter((tool) => expectedTools.includes(tool.name) && tool.deferLoading === true)
        .filter((tool) => !DEFERRED_BRIDGE_TOOL_NAMES.has(tool.name))
        .map((tool) => tool.name);
      const deferredExternal = tools.filter((tool) => !expectedTools.includes(tool.name) && tool.deferLoading === true);
      if (deferredExternal.length > 0) {
        console.warn(`[sdk] [${sessionId.slice(0, 8)}] Runtime deferred ${deferredExternal.length} tools despite eager-tool configuration: ${deferredExternal.slice(0, 10).map((tool) => tool.name).join(", ")}`);
        this.recordSpan("session.tools.unexpectedDeferral", 0, sessionId, { count: deferredExternal.length });
      }
      const sid = sessionId.slice(0, 8);
      if (missing.length > 0 || deferred.length > 0) {
        throw new Error(
          `Native Bridge tool warmup incomplete: ${
            missing.length > 0 ? `missing=${missing.join(", ")}` : "missing=none"
          }; ${deferred.length > 0 ? `deferred=${deferred.join(", ")}` : "deferred=none"}`,
        );
      } else {
        console.log(`[sdk] [${sid}] Native Bridge tools ready (${expectedTools.length} canonical tools)`);
      }
    } catch (error) {
      outcome = "failed";
      console.warn(
        `[sdk] [${sessionId.slice(0, 8)}] Native Bridge tool warmup failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw error;
    } finally {
      this.recordSpan("session.tools.initialization", Date.now() - startedAt, sessionId, { outcome, phase });
    }
  }

  getSessionToolReadiness(sessionId: string): SessionToolReadinessSnapshot | undefined {
    const session = this.sessionObjects.get(sessionId);
    return session ? this.sessionToolReadiness.getSnapshot(session) : undefined;
  }

  private async waitForSessionToolInitialization(
    sessionId: string,
    session: AgentSession,
  ): Promise<boolean> {
    if (!this.supportsSessionToolInitialization()) return true;
    const outcome = await this.sessionToolReadiness.wait(
      session,
      () => this.warmNativeBridgeTools(sessionId, session),
      {
        timeoutMs: this.sessionToolInitializationWaitTimeoutMs,
        onSlow: () => {
          console.log(`[sdk] [${sessionId.slice(0, 8)}] Session tools still initializing; waiting for MCP discovery`);
          this.recordSpan("session.tools.initialization.slow", 30_000, sessionId);
        },
      },
    );
    if (outcome.status === "fulfilled") return true;
    if (outcome.status === "rejected") return false;
    if (!this.sessionToolInitializationTimeoutWarned.has(session)) {
      this.sessionToolInitializationTimeoutWarned.add(session);
      const detail = `timed out after ${this.sessionToolInitializationWaitTimeoutMs}ms`;
      console.warn(`[sdk] [${sessionId.slice(0, 8)}] Session tool initialization ${detail}`);
    }
    return false;
  }

  private async rejectMismatchedCreatedSession(
    expectedSessionId: string,
    session: AgentSession,
    sessionConfig: { mcpServers?: Record<string, McpServerConfig> },
  ): Promise<never> {
    // Never cached, so record its profile or cleanup counts it with zero local MCPs.
    this.trackSessionCapacityProfile(session, sessionConfig);
    try {
      await this.disposeSession(session.sessionId, session, "rejecting mismatched created session");
    } catch (error) {
      console.warn("[sdk] Failed to reap mismatched created session:", error);
    }
    throw new Error(
      `Agent backend returned session ${session.sessionId} instead of requested Bridge session ${expectedSessionId}`,
    );
  }

  private createBackend(): AgentBackend {

    return this.deps.createBackend?.() ?? createAgentBackend({
      kind: "copilot",
      clientEnv: this.deps.clientEnv,
      ...(this.deps.runtimePaths ? { agentShellDir: join(this.deps.runtimePaths.dataDir, AGENT_SHELL_DIR_NAME) } : {}),
    });
  }

  private captureRuntimeOwner(backend: AgentBackend | null = this.backend): SessionRuntimeOwner {
    const generation = backend && this.drainingBackends.get(backend)?.generation;
    return { backend, generation: generation ?? this.backendGeneration, lease: randomUUID() };
  }

  private isDrainingSession(session: AgentSession): boolean {
    const backend = this.sessionRuntimeOwners.get(session)?.backend;
    return !!backend && this.drainingBackends.has(backend);
  }

  private async holdBackendFor<T>(backend: AgentBackend, work: Promise<T>): Promise<T> {
    const token = Symbol("backend work");
    this.backendWork.set(token, backend);
    try {
      return await work;
    } finally {
      this.endBackendWork(token);
    }
  }

  private endBackendWork(key: string | symbol): void {
    const backend = this.backendWork.get(key);
    this.backendWork.delete(key);
    if (backend) this.retireIfDrained(backend);
  }

  private retireIfDrained(backend: AgentBackend): void {
    const drain = this.drainingBackends.get(backend);
    if (!drain || drain.closing || this.shuttingDown) return;
    for (const owner of this.backendWork.values()) if (owner === backend) return;
    for (const session of this.sessionObjects.values()) {
      if (this.sessionRuntimeOwners.get(session)?.backend === backend) return;
    }
    for (const barrier of this.settlingTimedOutSessionResumes.values()) if (barrier.backend === backend) return;
    let mode: "stop" | "fence" = "stop";
    for (const record of this.cleanupOwnership.values()) {
      if (record.owner.backend !== backend) continue;
      if (record.phase !== "drain-pending") return;
      mode = "fence";
    }
    this.closeDrainingBackend(backend, drain, mode);
  }

  private closeDrainingBackend(backend: AgentBackend, drain: DrainingBackend, mode: "stop" | "fence"): void {
    if (drain.closing) return;
    drain.unsubscribe?.();
    drain.closing = Promise.resolve().then(async () => {
      if (mode === "stop") {
        const stopped = await settleByDeadline(() => backend.stop(), createDeadline(BACKEND_STOP_TIMEOUT_MS));
        if (stopped.status !== "fulfilled") console.warn(`[sdk] Previous runtime stop ${stopped.status}; fencing`);
      }
      const fenced = await this.observeBackendFence(backend);
      if (fenced.status !== "fulfilled") {
        console.error(`[sdk] Previous runtime fence ${fenced.status}; retaining ownership`);
        return;
      }
      if (mode === "fence") await this.dropCachedSessionsForLostBackend(backend);
      this.drainingBackends.delete(backend);
    });
    this.scheduleCacheOperation(drain.closing, "closing the previous runtime");
  }

  /** Throwaway, tool-less, hidden session for Bridge's quick prompts; startup sweeps leaks. */
  async createHelperSession(config: AgentSessionConfig): Promise<{ session: AgentSession; dispose(): Promise<void> }> {
    return this.createHelperSessionOn(await this.getBackendAfterRotation(), config);
  }

  private async createHelperSessionOn(
    backend: AgentBackend,
    config: AgentSessionConfig,
  ): Promise<{ session: AgentSession; dispose(): Promise<void> }> {
    const sessionId = createDisposableTitleSessionId();
    const session = await this.createOwnedSession(backend, {
      ...buildSessionNameHelperBaseConfig(),
      // A helper has no tools; without this its first request waits a second for GitHub's.
      disabledMcpServers: [BUILT_IN_GITHUB_MCP_SERVER],
      infiniteSessions: { enabled: false },
      enableSessionTelemetry: false,
      enableSessionStore: false,
      ...config,
      sessionId,
    });
    return {
      session,
      dispose: async () => {
        try { await session.disconnect?.(); } catch { /* best-effort */ }
        try { await this.deleteOwnedSession(sessionId); } catch { /* already gone */ }
        await rm(join(this.getCopilotHome(), "session-state", sessionId), { recursive: true, force: true }).catch(() => undefined);
        await deleteCliSessionStoreRows(this.getCopilotHome(), sessionId).catch(() => undefined);
      },
    };
  }

  /** A hidden, full-harness agent on the trigger workers' model; nobody can answer it. */
  async createDisposableWorkerSession(options: {
    clientName: string;
    systemPrompt: string;
    tools: BridgeNativeTool[];
    /** Its tag-linked MCP servers and working folder; not its prompt. */
    task?: Pick<Task, "id" | "cwd">;
  }): Promise<{ session: AgentSession; model?: string; reasoningEffort?: string; dispose(): Promise<void> }> {
    if (this.shuttingDown) throw new Error(PROMPT_DELIVERY_SHUTDOWN_MESSAGE);
    const completeLifetime = this.beginSessionCreationLifetime();
    const sessionId = createDisposableDeferWorkerSessionId();
    let reservation: SessionCapacityReservation | undefined;
    let session: AgentSession | undefined;
    const cleanup = async () => {
      if (session) this.disposableWorkerSessions.delete(session);
      try { await session?.disconnect?.(); } catch { /* best-effort */ }
      try {
        await this.deleteOwnedSession(sessionId);
      } catch { /* already gone */ }
      await rm(join(this.getCopilotHome(), "session-state", sessionId), { recursive: true, force: true }).catch(() => undefined);
      await deleteCliSessionStoreRows(this.getCopilotHome(), sessionId).catch(() => undefined);
      if (reservation) this.endSessionCreation(reservation);
      completeLifetime();
    };
    try {
      const models = await this.listModels();
      const settings = this.deps.settingsStore?.getSettings() ?? { mcpServers: {} };
      const { model, reasoningEffort, contextTier } = resolveDisposableWorkerModel(settings, models);
      const { onShellAuthenticationRequest: _noShellPrompts, ...baseConfig } = this.buildSessionConfig({
        sessionId,
        ...(options.task ? { mcpServerTask: options.task } : {}),
        ...(options.task?.cwd ? { cwdOverride: options.task.cwd } : {}),
        ...(model ? { modelOverride: model } : {}),
        ...(reasoningEffort ? { reasoningEffortOverride: reasoningEffort } : {}),
        contextTierOverride: contextTier,
        modelMetadata: models,
      });
      if (!model) {
        delete baseConfig.model;
        delete baseConfig.reasoningEffort;
        delete baseConfig.contextTier;
        delete baseConfig.modelCapabilities;
      }
      const config = {
        ...baseConfig,
        pendingInteractionEvents: false,
        imageGeneration: { enabled: false },
        excludedTools: [...(Array.isArray(baseConfig.excludedTools) ? baseConfig.excludedTools : []), "ask_user"],
        tools: [...(Array.isArray(baseConfig.tools) ? baseConfig.tools : []), ...options.tools],
        sessionId,
        clientName: options.clientName,
        systemMessage: { mode: "replace" as const, content: options.systemPrompt },
        enableConfigDiscovery: false,
        instructionDirectories: [],
        infiniteSessions: { enabled: false },
        enableSessionTelemetry: false,
        enableSessionStore: false,
      };
      reservation = await this.beginSessionCreation(config, { waitTimeoutMs: 0 });
      const backend = await this.getBackendAfterRotation();
      session = await this.createOwnedSession(backend, config as AgentSessionConfig);
      this.disposableWorkerSessions.add(session);
      return { session, ...(model ? { model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}), dispose: cleanup };
    } catch (error) {
      await cleanup();
      throw error;
    }
  }

  private async createOwnedSession(backend: AgentBackend, config: AgentSessionConfig): Promise<AgentSession> {
    const owner = this.captureRuntimeOwner(backend);
    this.assertRuntimeOwner(owner);
    if (typeof config.sessionId !== "string") throw new Error("Disposable sessions need a session id");
    this.backendWork.set(config.sessionId, backend);
    try {
      return await this.awaitOwnedSession(owner, backend.createSession(config));
    } catch (error) {
      this.endBackendWork(config.sessionId);
      throw error;
    }
  }

  private async deleteOwnedSession(sessionId: string): Promise<void> {
    try {
      const backend = this.backendWork.get(sessionId) ?? await this.getBackendAfterRotation();
      await backend.deleteSession(sessionId);
    } finally {
      this.endBackendWork(sessionId);
    }
  }

  private isRetiring(backend: AgentBackend | null): boolean {
    return !!backend && (backend === this.backendTransition?.owner || !!this.drainingBackends.get(backend)?.closing);
  }

  private ownsRuntime({ backend, generation }: SessionRuntimeOwner): boolean {
    if (this.isRetiring(backend)) return false;
    if (backend && backend === this.handoffCandidate) return !this.shuttingDown && !this.backendFences.get(backend)?.operation;
    if (backend === this.backend) return generation === this.backendGeneration;
    return !!backend && this.drainingBackends.get(backend)?.generation === generation;
  }

  private assertRuntimeOwner(owner: SessionRuntimeOwner): void {
    if (!this.ownsRuntime(owner)) throw new Error(BACKEND_DISCONNECTED_MESSAGE);
  }

  private getBackendFence(backend: AgentBackend): BackendFence {
    let fence = this.backendFences.get(backend);
    if (!fence) {
      fence = { waiters: new Set(), confirmed: false };
      this.backendFences.set(backend, fence);
    }
    return fence;
  }

  private async awaitOwnedSession(owner: SessionRuntimeOwner, work: Promise<AgentSession>): Promise<AgentSession> {
    if (!owner.backend) return work;
    const fence = this.getBackendFence(owner.backend);
    let onFence!: () => void;
    const fenced = new Promise<never>((_resolve, reject) => {
      onFence = () => reject(new Error(BACKEND_DISCONNECTED_MESSAGE));
      if (fence.confirmed) onFence();
      else fence.waiters.add(onFence);
    });
    try {
      const session = await Promise.race([work, fenced]);
      this.sessionRuntimeOwners.set(session, owner);
      this.assertRuntimeOwner(owner);
      return session;
    } finally {
      fence.waiters.delete(onFence);
    }
  }

  private fenceBackend(backend: AgentBackend, deadline = createDeadline(RUNTIME_FENCE_BUDGET_MS)): Promise<void> {
    const fence = this.getBackendFence(backend);
    if (fence.operation) return fence.operation;
    fence.deadline = deadline;
    fence.operation = Promise.resolve().then(async () => {
      const startedAt = performance.now();
      let outcome = "failed";
      try {
        await backend.fence({ deadline, onPhase: (phase) => {
          this.recordSpan("backend.fence.phase", phase.durationMs, undefined, {
            phase: phase.phase, outcome: phase.outcome, pid: phase.pid, error: phase.error, backend: backend.id,
          });
          const loss = this.openBackendLoss;
          if (phase.phase === "terminate" && loss?.backend === backend) {
            loss.killedAfterMs ??= Date.now() - loss.lossAtMs;
          }
        } });
        fence.confirmed = true;
        for (const waiter of fence.waiters) waiter();
        fence.waiters.clear();
        outcome = "acknowledged";
      } finally {
        this.recordSpan("backend.fence", performance.now() - startedAt, undefined, { outcome, backend: backend.id });
      }
    });
    return fence.operation;
  }

  private observeBackendFence(backend: AgentBackend): ReturnType<typeof settleByDeadline<void>> {
    const fence = this.getBackendFence(backend);
    const deadline = fence.deadline ?? createDeadline(RUNTIME_FENCE_BUDGET_MS);
    fence.observation ??= settleByDeadline(() => this.fenceBackend(backend, deadline), deadline);
    return fence.observation;
  }

  /** Drop an inconclusive fence; a still-running one is joined by the next observation. */
  private resetBackendFenceAttempt(backend: AgentBackend): void {
    const fence = this.backendFences.get(backend);
    if (!fence || fence.confirmed) return;
    fence.observation = undefined;
    fence.deadline = undefined;
    const operation = fence.operation;
    if (!operation) return;
    void operation.then(() => undefined, () => {
      if (fence.operation === operation && !fence.confirmed) fence.operation = undefined;
    });
  }

  private blockBackendTransition(transition: BackendTransition): void {
    transition.phase = "blocked";
    transition.retry = undefined;
    transition.blockedAtMs ??= Date.now();
  }

  /** Why new work cannot reach the backend right now, or undefined when it can. */
  getBackendUnavailableReason(): string | undefined {
    if (this.shuttingDown) return BRIDGE_RESTARTING_MESSAGE;
    if (this.backendTransition?.phase === "blocked") return BACKEND_RECOVERY_BLOCKED_MESSAGE;
    if (
      this.backendTransition || this.backendRotation
      || [...this.cleanupOwnership.values()].some((record) => record.phase !== "release-pending" && record.phase !== "drain-pending")
    ) {
      return BACKEND_RECONNECTING_MESSAGE;
    }
    if (!this.backend) {
      return this.backendLifecycleState === "disconnected" ? BACKEND_DISCONNECTED_MESSAGE : BACKEND_NOT_INITIALIZED_MESSAGE;
    }
    return undefined;
  }

  private getBackend(): AgentBackend {
    const unavailable = this.getBackendUnavailableReason();
    if (unavailable) throw new Error(unavailable);
    return this.backend!;
  }

  private async getBackendAfterRotation(): Promise<AgentBackend> {
    if (this.backendRotation) {
      await this.backendRotation;
    }
    return this.getBackend();
  }

  private installBackend(backend: AgentBackend, models?: CopilotModelList): void {
    this.backend = backend;
    this.backendCreatedAtMs = Date.now();
    this.backendTransition = null;
    this.lastBackendRecoveryError = null;
    this.modelMetadata = models;
    this.modelMetadataLoad = null;
    this.backendDisconnectUnsubscribe?.();
    this.backendDisconnectUnsubscribe = null;
    if (typeof backend.onDisconnect === "function") {
      this.backendDisconnectUnsubscribe = backend.onDisconnect((info) => {
        this.handleBackendDisconnect(backend, info);
      });
    }
    this.backendGeneration += 1;
    this.backendLifecycleState = "ready";
    this.emitBackendStatus();
  }

  private emitBackendStatus(): void {
    try {
      this.deps.globalBus.emit({ type: "backend:status", agentBackend: this.getBackendStatus() });
    } catch { /* status is advisory */ }
  }

  getBackendStatus(): AgentBackendStatus {
    const connection = this.backend?.getConnectionStatus?.();
    return {
      state: this.backendLifecycleState,
      connection: connection?.state ?? null,
      pid: connection?.pid ?? null,
      createdAt: this.getBackendCreatedAt(),
      lastDisconnect: this.lastBackendDisconnect
        ? {
            at: this.lastBackendDisconnect.at,
            reason: this.lastBackendDisconnect.reason,
            ...(this.lastBackendDisconnect.detail ? { detail: this.lastBackendDisconnect.detail } : {}),
          }
        : null,
      disconnectCount: this.backendDisconnectCount,
      recoveryCount: this.backendRecoveryCount,
      lastRecoveryAt: this.lastBackendRecoveryAtMs == null ? null : new Date(this.lastBackendRecoveryAtMs).toISOString(),
      lastRecoveryError: this.lastBackendRecoveryError,
      recoveryBlockedAt: this.backendTransition?.phase === "blocked" && this.backendTransition.blockedAtMs != null
        ? new Date(this.backendTransition.blockedAtMs).toISOString()
        : null,
      lastInterruptedSessionCount: this.lastInterruptedSessionCount,
      lastAutoResumedSessionCount: this.lastAutoResumedSessionCount,
    };
  }

  getDeferDeliveryReadiness(): { ready: boolean; reason?: string; retryAfterMs?: number } {
    if (this.shuttingDown) return { ready: false, reason: "shutting down" };
    const unavailable = this.getBackendUnavailableReason();
    if (unavailable) return { ready: false, reason: unavailable, retryAfterMs: 5_000 };
    if (this.backendLifecycleState !== "ready") {
      return { ready: false, reason: `agent backend is ${this.backendLifecycleState}`, retryAfterMs: 5_000 };
    }
    if (this.backendCreatedAtMs != null && this.deferStartupHoldMs > 0) {
      const sinceStartMs = Date.now() - this.backendCreatedAtMs;
      if (sinceStartMs < this.deferStartupHoldMs) {
        const retryAfterMs = this.deferStartupHoldMs - sinceStartMs;
        return { ready: false, reason: "agent backend startup hold", retryAfterMs };
      }
    }
    return { ready: true };
  }

  /** Pings the backend RPC channel; a failed probe triggers disconnect recovery. */
  async probeBackendHealth(reason: string, backend = this.backend): Promise<boolean> {
    if (!backend) return false;
    if (typeof backend.probeHealth !== "function") return true;
    try {
      return await backend.probeHealth(undefined, reason);
    } catch {
      return false;
    }
  }

  /** Replies come in order, so an answered ping proves earlier output was handled; else probe. */
  private async catchUpWithRuntime(backend: AgentBackend, reason: string): Promise<"caught-up" | "was-behind" | "lost"> {
    const ping = await Promise.resolve(backend.diagnosticPing?.() ?? "responsive").catch(() => "failed");
    // A ping that fails or can't be sent says nothing about lag; the caller's check decides.
    if (ping !== "timeout") return "caught-up";
    return await this.probeBackendHealth(reason, backend) ? "was-behind" : "lost";
  }

  /** Decide after catching up: a busy Bridge is often the late one, so its clock can't tell. */
  private async stillNeedsFencing(backend: AgentBackend, reason: string, budgetMs: number, needed: () => boolean): Promise<boolean> {
    // A recovery that has begun fences this runtime without the caller.
    const worthAsking = () => needed() && (this.backend === backend || this.drainingBackends.has(backend))
      && !this.isRetiring(backend);
    if (worthAsking() && await this.catchUpWithRuntime(backend, reason) === "was-behind") {
      // A later step may have waited on the Bridge and only gone out now: one more budget, once.
      await new Promise<void>((resolve) => { setTimeout(resolve, budgetMs).unref?.(); });
      if (worthAsking()) await this.catchUpWithRuntime(backend, reason);
    }
    return needed();
  }

  /** A turn started before retirement cannot arm triggers after the user reopens the chat. */
  isAutomationTurnCurrent(sessionId: string, generation = this.activeRunControllers.get(sessionId)?.chatGeneration): boolean {
    const current = this.deps.chatGeneration?.(sessionId);
    return current !== null && (generation === undefined || generation === current);
  }

  /** Snapshot every in-flight run with the metadata callers need to decide what to resume. */
  getActiveRuns(): InterruptedRun[] {
    const records = this.runStateController.getRunRecords();
    return [...this.activeRunControllers]
      .filter(([, controller]) => !controller.isCompleted())
      .map(([sessionId, controller]) => {
        const record = records.get(sessionId);
        return {
          sessionId,
          chatGeneration: controller.chatGeneration,
          promptAccepted: record?.promptAccepted === true,
          attentionMode: record?.attentionMode === "quiet" ? "quiet" : "normal",
          ...(this.stoppedRuns.has(controller) ? { stopped: true as const } : {}),
        };
      });
  }

  private handleBackendDisconnect(
    backend: AgentBackend,
    info: AgentBackendDisconnect,
    trigger?: BackendLossTrigger,
  ): void {
    if (this.shuttingDown) return;
    const drain = this.drainingBackends.get(backend);
    if (drain) {
      if (drain.closing) return;
      console.error(`[sdk] Previous runtime disconnected (${info.reason}); dropping only its sessions`);
      this.closeDrainingBackend(backend, drain, "fence");
      for (const [id, session] of this.sessionObjects) {
        if (this.sessionRuntimeOwners.get(session)?.backend !== backend) continue;
        this.activeRunControllers.get(id)?.completeError(BACKEND_DISCONNECTED_MESSAGE);
      }
      return;
    }
    if (this.backendTransition) return;
    if (this.backend !== backend) {
      console.warn(`[sdk] Ignoring disconnect from a superseded agent backend (${info.reason})`);
      return;
    }
    const lossAtMs = Date.now();
    // Failing a run counts as activity in its session, so read the idle times first.
    const lastActivityAt = new Map(this.sessionTreeLastActivityAt);
    const idleMs = (sessionId: string): number | null => {
      const at = lastActivityAt.get(sessionId);
      return at === undefined ? null : Math.max(0, lossAtMs - at);
    };
    this.backendTransition = { owner: backend, phase: "retiring" };
    this.backendDisconnectCount += 1;
    this.lastBackendDisconnect = info;
    this.backendLifecycleState = "disconnected";
    const belongsToLostBackend = (id: string) => {
      const session = this.sessionObjects.get(id);
      return !session || !this.isDrainingSession(session);
    };
    const cachedSessionIds = [...this.sessionObjects.keys()].filter(belongsToLostBackend);
    const interrupted = this.getActiveRuns().filter((run) => belongsToLostBackend(run.sessionId));
    const code = `${info.reason}${info.detail ? `: ${info.detail}` : ""}`;
    const waited = trigger
      ? `session ${trigger.sessionId} did not ${trigger.operation === "release" ? "release" : "finish resuming"} `
        + `within ${Math.round((lossAtMs - trigger.startedAtMs) / 1_000)}s`
      : undefined;
    console.error(
      (waited
        ? `[sdk] ❌ Bridge is restarting the agent backend: ${waited}. The runtime had not reported a failure (${code}). `
        : `[sdk] ❌ Agent backend lost: ${describeAgentBackendLoss(info.reason)} (${code}). Restarting it. `)
      + `Failing ${interrupted.length} in-flight run(s) and dropping ${cachedSessionIds.length} cached session(s).`,
    );

    // A dead backend can't answer aborts, so fail runs locally; resumes are cooldown-limited.
    const resumable: InterruptedRun[] = [];
    const interruptedRuns: BackendLossRecord["interruptedRuns"] = [];
    for (const run of interrupted) {
      const skipReason = this.getAutoResumeSkipReason(run);
      interruptedRuns.push({
        sessionId: run.sessionId,
        promptAccepted: run.promptAccepted,
        attentionMode: run.attentionMode,
        autoResume: skipReason ?? "queued",
        idleMs: idleMs(run.sessionId),
      });
      try {
        this.activeRunControllers.get(run.sessionId)?.completeError(
          skipReason === "cooldown" ? BACKEND_DISCONNECTED_NOT_RESUMED_MESSAGE : BACKEND_DISCONNECTED_MESSAGE,
        );
      } catch (error) {
        console.error(`[sdk] [${run.sessionId.slice(0, 8)}] Failed to fail the active run locally:`, error);
      }
      if (!skipReason) {
        resumable.push(run);
        this.pendingBackendAutoResumes.add(run.sessionId);
        continue;
      }
      if (skipReason === "cooldown") this.markSessionAttention(run.sessionId);
      this.recordSpan("backend.autoResume", 0, run.sessionId, { outcome: "skipped", reason: skipReason });
    }
    this.lastInterruptedSessionCount = interrupted.length;
    const record = this.openBackendLossRecord(backend, info, trigger, {
      lossAtMs,
      summary: waited
        ? `Bridge restarted the agent backend because ${waited}. The runtime had not reported a failure.`
        : `The agent backend was lost: ${describeAgentBackendLoss(info.reason)}.`,
      interruptedRuns,
      cachedSessions: cachedSessionIds.map((sessionId) => ({ sessionId, idleMs: idleMs(sessionId) })),
    });
    this.recordSpan("backend.disconnect", 0, undefined, {
      reason: info.reason,
      detail: info.detail,
      origin: trigger ? "bridge" : "runtime",
      interruptedRuns: interrupted.length,
      cachedSessions: cachedSessionIds.length,
      disconnectCount: this.backendDisconnectCount,
      ...(record ? { record } : {}),
    });
    this.emitBackendStatus();

    void this.recoverBackendAfterDisconnect(backend, resumable, 0);
  }

  /** Opens the durable loss record before recovery, while the lost backend can still be asked. */
  private openBackendLossRecord(
    backend: AgentBackend,
    info: AgentBackendDisconnect,
    trigger: BackendLossTrigger | undefined,
    seen: Pick<BackendLossRecord, "summary" | "interruptedRuns" | "cachedSessions"> & { lossAtMs: number },
  ): string | undefined {
    const recorder = this.backendLossRecorder;
    if (!recorder) return undefined;
    try {
      const { lossAtMs } = seen;
      const connection = backend.getConnectionStatus?.();
      const backendStartedAtMs = this.backendCreatedAtMs;
      const runtimePids = connection?.runtimePids ?? (connection?.pid === undefined ? [] : [connection.pid]);
      const hostResume = getLastHostResume();
      const lastEvent = this.sessionRunner.getLastRuntimeEvent();
      const pingStartedAt = performance.now();
      const pingElapsedMs = () => Math.round(performance.now() - pingStartedAt);
      // Sent now: once fencing starts the backend refuses it, and soon after the runtime is gone.
      const ping: Promise<BackendLossPing> = typeof backend.diagnosticPing === "function"
        ? backend.diagnosticPing().then(
          (outcome) => ({ outcome, elapsedMs: pingElapsedMs() }),
          () => ({ outcome: "failed", elapsedMs: pingElapsedMs() }),
        )
        : Promise.resolve({ outcome: "unsupported", elapsedMs: 0 });
      const handle = recorder.open({
        version: 1,
        at: info.at,
        reason: info.reason,
        ...(info.detail ? { detail: info.detail } : {}),
        origin: trigger ? "bridge" : "runtime",
        summary: seen.summary,
        trigger: trigger
          ? {
              sessionId: trigger.sessionId,
              operation: trigger.operation,
              startedAt: new Date(trigger.startedAtMs).toISOString(),
              waitedMs: lossAtMs - trigger.startedAtMs,
              ...(trigger.retirementReason ? { retirementReason: trigger.retirementReason } : {}),
            }
          : null,
        server: {
          pid: process.pid,
          startedAt: new Date(this.processStartedAtMs).toISOString(),
          uptimeMs: lossAtMs - this.processStartedAtMs,
        },
        backend: {
          generation: this.backendGeneration,
          startedAt: backendStartedAtMs === null ? null : new Date(backendStartedAtMs).toISOString(),
          uptimeMs: backendStartedAtMs === null ? null : lossAtMs - backendStartedAtMs,
          connection: connection?.state ?? null,
          pid: connection?.pid ?? null,
          runtimePids,
        },
        host: {
          lastResumeAt: hostResume ? new Date(hostResume.resumedAtMs).toISOString() : null,
          msSinceResume: hostResume ? lossAtMs - hostResume.resumedAtMs : null,
          sleptMs: hostResume?.sleptMs ?? null,
        },
        lastRuntimeEvent: lastEvent && (backendStartedAtMs === null || lastEvent.receivedAtMs >= backendStartedAtMs)
          ? {
              at: new Date(lastEvent.receivedAtMs).toISOString(),
              msBeforeLoss: Math.max(0, lossAtMs - lastEvent.receivedAtMs),
              sessionId: lastEvent.sessionId,
              type: lastEvent.type,
            }
          : null,
        interruptedRuns: seen.interruptedRuns,
        cachedSessions: seen.cachedSessions,
        pendingReleases: [...this.cleanupOwnership.values()].map((cleanup) => ({
          sessionId: cleanup.sessionId,
          phase: cleanup.phase,
          waitedMs: lossAtMs - cleanup.startedAt,
        })),
        ping: null,
        runtimeKilledAfterMs: null,
        recovery: null,
        runtimeLog: null,
      });

      let finished = false;
      const open: OpenBackendLoss = {
        backend,
        lossAtMs,
        killedAfterMs: null,
        // Runs inside recovery and from a timer, so it must not throw or reject.
        finish: (recovery) => {
          if (finished) return;
          finished = true;
          clearTimeout(cap);
          if (this.openBackendLoss === open) this.openBackendLoss = null;
          const complete = async (): Promise<void> => {
            const [pingResult, excerpt] = await Promise.all([
              ping,
              readRuntimeLogExcerpt({
                logsDir: join(this.getCopilotHome(), "logs"),
                pids: runtimePids,
                backendStartedAtMs,
                lossAtMs,
              }).catch((error): RuntimeLogExcerpt => ({
                status: "unavailable",
                reason: error instanceof Error ? error.message : String(error),
              })),
            ]);
            handle.update({
              ping: pingResult,
              runtimeKilledAfterMs: open.killedAfterMs,
              recovery,
              runtimeLog: excerpt,
            });
          };
          void complete().catch((error) => {
            console.warn("[sdk] Could not complete the backend loss record:", error);
          });
        },
      };
      const cap = setTimeout(() => open.finish(null), BACKEND_LOSS_RECORD_CAP_MS);
      cap.unref?.();
      this.openBackendLoss = open;
      return handle.fileName;
    } catch (error) {
      console.warn("[sdk] Could not record the backend loss:", error);
      return undefined;
    }
  }

  /** Only after the runtime is fenced; a closed RPC channel says nothing about ownership. */
  private dropCachedSessionsForLostBackend(backend: AgentBackend): Promise<void> {
    return this.enqueueCache("backend-lost", undefined, () => {
      let dropped = 0;
      for (const [id, session] of [...this.sessionObjects]) {
        const owner = this.sessionRuntimeOwners.get(session);
        if (owner ? owner.backend !== backend : this.drainingBackends.has(backend)) continue;
        if (this.removeReadySessionUnsafe(id)) {
          this.pendingSessionEvictions.delete(id);
          this.agentRegistry.forgetIfOwnedBy(id, session);
          dropped += 1;
        }
      }
      let releasedCleanups = 0;
      for (const [session, record] of [...this.cleanupOwnership]) {
        if (record.owner.backend !== backend) continue;
        if (record.timer) clearTimeout(record.timer);
        this.cleanupOwnership.delete(session);
        this.agentRegistry.forgetIfOwnedBy(record.sessionId, session);
        releasedCleanups += 1;
      }
      this.releaseTimedOutSessionResumeBarriers(backend);
      this.notifySessionCapacityChanged();
      console.warn(`[sdk] Dropped ${dropped} cached session handle(s) and ${releasedCleanups} pending cleanup(s) owned by the lost backend`);
    });
  }

  private async recoverBackendAfterDisconnect(
    deadBackend: AgentBackend,
    interrupted: InterruptedRun[],
    attempt: number,
    progress: BackendRecoveryProgress = { startedAtMs: Date.now(), startRetries: 0 },
  ): Promise<void> {
    if (this.shuttingDown) return;
    if (this.plannedHandoff) {
      await this.plannedHandoff.promise.catch(() => undefined);
      if (this.shuttingDown) return;
    }
    if (this.backendRotation) {
      try {
        await this.backendRotation;
      } catch { /* the rotation owner reports its own failure */ }
      if (this.backendTransition?.phase === "blocked") return;
      if (this.backend && this.backend !== deadBackend) {
        return;
      }
    }

    this.backendLifecycleState = "reconnecting";
    this.emitBackendStatus();
    const startedAt = Date.now();
    let recovered: AgentBackend | undefined;
    let recoveryError: string | undefined;
    try {
      recovered = await this.replaceLostBackend(deadBackend);
      this.backendRecoveryCount++;
      this.lastBackendRecoveryAtMs = this.backendCreatedAtMs;
      this.recordSpan("backend.recover", Date.now() - startedAt, undefined, {
        outcome: "recovered", attempt: attempt + 1, reason: this.lastBackendDisconnect?.reason,
      });
    } catch (error) {
      const message = this.lastBackendRecoveryError ?? String(error);
      recoveryError = message;
      console.error(`[sdk] Agent backend recovery attempt ${attempt + 1} failed: ${message}`);
      this.recordSpan("backend.recover", Date.now() - startedAt, undefined, {
        outcome: "failed",
        attempt: attempt + 1,
        error: message,
      });
    }
    if (this.openBackendLoss?.backend === deadBackend) {
      this.openBackendLoss.finish({
        outcome: recovered ? "recovered" : "failed",
        durationMs: Date.now() - startedAt,
        ...(recoveryError === undefined ? {} : { error: recoveryError }),
      });
    }
    this.emitBackendStatus();

    if (!recovered) {
      if (this.shuttingDown) return;
      const transition = this.backendTransition;
      const retry = transition?.phase === "retrying" ? transition.retry : undefined;
      const canRetry = retry === "fence"
        ? Date.now() - progress.startedAtMs < BACKEND_FENCE_RETRY_WINDOW_MS
        : retry === "start" && progress.startRetries < BACKEND_RECOVERY_MAX_START_RETRIES;
      if (!transition || !canRetry) {
        if (transition) this.blockBackendTransition(transition);
        this.pendingBackendAutoResumes.clear();
        for (const record of this.cleanupOwnership.values()) {
          record.phase = "operator-blocked";
          if (record.timer) clearTimeout(record.timer);
        }
        console.error(
          "[sdk] Runtime recovery blocked; ownership retained. A server restart is required "
          + "(a supervising launcher performs it automatically).",
        );
        this.notifySessionCapacityChanged();
        this.emitBackendStatus();
        return;
      }
      const delayMs = Math.min(
        BACKEND_RECOVERY_RETRY_INITIAL_MS * Math.pow(2, attempt),
        BACKEND_RECOVERY_RETRY_MAX_MS,
      );
      console.error(
        `[sdk] Retrying agent backend recovery in ${Math.round(delayMs / 1000)}s after `
        + (retry === "fence" ? "a transient runtime fencing failure" : "a replacement start failure"),
      );
      const nextProgress = retry === "start" ? { ...progress, startRetries: progress.startRetries + 1 } : progress;
      this.backendRecoveryRetryTimer = setTimeout(() => {
        this.backendRecoveryRetryTimer = null;
        void this.recoverBackendAfterDisconnect(deadBackend, interrupted, attempt + 1, nextProgress);
      }, delayMs);
      this.backendRecoveryRetryTimer.unref?.();
      return;
    }

    this.lastAutoResumedSessionCount = await this.autoResumeInterruptedRuns(interrupted);
    this.emitBackendStatus();
  }

  private getAutoResumeSkipReason(
    run: InterruptedRun,
  ): "stopped" | "prompt_not_accepted" | "quiet_turn" | "cooldown" | undefined {
    if (run.stopped) return "stopped";
    if (!run.promptAccepted) return "prompt_not_accepted";
    if (run.attentionMode === "quiet") return "quiet_turn";
    const lastAt = this.backendAutoResumeAt.get(run.sessionId);
    return lastAt !== undefined && Date.now() - lastAt < BACKEND_AUTO_RESUME_COOLDOWN_MS ? "cooldown" : undefined;
  }

  /** Re-sends a continue prompt to interactive runs the disconnect cut off after acceptance. */
  private async autoResumeInterruptedRuns(resumable: InterruptedRun[]): Promise<number> {
    let resumed = 0;
    for (const run of resumable) {
      if (this.shuttingDown) break;
      const sid = run.sessionId.slice(0, 8);
      const idleDeadline = createDeadline(BACKEND_AUTO_RESUME_IDLE_WAIT_MS);
      while (this.isSessionBusy(run.sessionId) && remainingMs(idleDeadline) > 0) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(250, remainingMs(idleDeadline))));
      }
      if (this.shuttingDown) break;
      // Stop withdraws the pending resume.
      if (!this.pendingBackendAutoResumes.delete(run.sessionId)) continue;
      if (this.isSessionBusy(run.sessionId)) {
        console.warn(`[sdk] [${sid}] Skipping backend-recovery resume: session is still busy`);
        this.markSessionAttention(run.sessionId);
        this.recordSpan("backend.autoResume", 0, run.sessionId, { outcome: "skipped", reason: "still_busy" });
        continue;
      }
      const canDeliver = () => this.isAutomationTurnCurrent(run.sessionId, run.chatGeneration);
      if (!canDeliver()) {
        this.deps.interruptedRunStore?.clear(run.sessionId);
        continue;
      }
      try {
        this.backendAutoResumeAt.set(run.sessionId, Date.now());
        this.startWork(run.sessionId, BACKEND_RECOVERY_CONTINUE_PROMPT, undefined, {
          completionAttention: true, promptSource: "automation-recovery", canDeliver,
        });
        resumed += 1;
        console.warn(`[sdk] [${sid}] Re-sent continue prompt after backend recovery`);
        this.recordSpan("backend.autoResume", 0, run.sessionId, { outcome: "resumed" });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[sdk] [${sid}] Backend-recovery resume failed: ${message}`);
        this.deps.interruptedRunStore?.clear(run.sessionId);
        this.markSessionAttention(run.sessionId);
        this.recordSpan("backend.autoResume", 0, run.sessionId, { outcome: "failed", error: message });
      }
    }
    return resumed;
  }

  /** An unreachable runtime must be fenced before any of its sessions can resume. */
  private async replaceLostBackend(previousBackend: AgentBackend): Promise<AgentBackend> {
    if (this.backendRotation) return this.backendRotation;
    const rotation = Promise.resolve().then(async () => {
      this.backendDisconnectUnsubscribe?.();
      this.backendDisconnectUnsubscribe = null;
      const transition: BackendTransition = { owner: previousBackend, phase: "retiring" };
      this.backendTransition = transition;
      this.backend = null;
      this.backendCreatedAtMs = null;
      let retry: BackendTransition["retry"];
      let fencingError: string | undefined;
      try {
        const fenced = await this.observeBackendFence(previousBackend);
        if (fenced.status !== "fulfilled") {
          fencingError = `Runtime fencing ${fenced.status}`
            + (fenced.status === "rejected" ? `: ${String(fenced.error)}` : "");
          const transient = fenced.status === "timed-out" || isRetryableRuntimeFenceError(fenced.error);
          if (transient && !this.shuttingDown) {
            retry = "fence";
            this.resetBackendFenceAttempt(previousBackend);
          }
          throw new Error(fencingError);
        }
        await this.dropCachedSessionsForLostBackend(previousBackend);
        if (this.shuttingDown) throw new Error("shutting down");
        if (this.backendTransition !== transition) throw new Error(BACKEND_DISCONNECTED_MESSAGE);
        const nextBackend = this.createBackend();
        transition.owner = nextBackend;
        transition.phase = "starting";
        let started = false;
        try {
          await startReplacement(nextBackend);
          started = true;
          if (this.shuttingDown) throw new Error("shutting down");
          if (this.backendTransition !== transition) throw new Error(BACKEND_DISCONNECTED_MESSAGE);
          this.installBackend(nextBackend);
        } catch (error) {
          if (!this.backendTransition) this.backendTransition = transition;
          const cleanup = await this.observeBackendFence(nextBackend);
          if (cleanup.status !== "fulfilled") {
            fencingError = `Candidate fencing ${cleanup.status}`
              + (cleanup.status === "rejected" ? `: ${String(cleanup.error)}` : "");
          }
          retry = !started && !this.shuttingDown && cleanup.status === "fulfilled"
            ? "start"
            : undefined;
          throw error;
        }
        console.log("[sdk] Agent backend recovered");
        return nextBackend;
      } catch (error) {
        if (this.backendTransition === transition) {
          if (retry) {
            transition.phase = "retrying";
            transition.retry = retry;
          } else {
            this.blockBackendTransition(transition);
          }
          this.backend = null;
          this.backendCreatedAtMs = null;
          this.backendLifecycleState = this.shuttingDown ? "stopped" : "disconnected";
          const message = error instanceof Error ? error.message : String(error);
          this.lastBackendRecoveryError = fencingError && fencingError !== message
            ? `${message}; ${fencingError}` : message;
          this.emitBackendStatus();
        }
        throw error;
      }
    });

    this.backendRotation = rotation;
    try {
      return await rotation;
    } finally {
      if (this.backendRotation === rotation) {
        this.backendRotation = null;
      }
    }
  }

  async initialize(): Promise<void> {
    console.log("[sdk] Initializing agent backend...");
    const backend = this.createBackend();
    this.backend = backend;
    try {
      await backend.start();
    } catch (error) {
      this.backend = null;
      throw error;
    }
    this.installBackend(backend);
    console.log("[sdk] Agent backend ready");
    await this.sweepLeakedDisposableTitleSessions();
    await this.sweepLeakedDisposableDeferWorkerSessions();
  }

  private async sweepLeakedDisposableTitleSessions(): Promise<void> {
    const start = Date.now();
    try {
      const sweptIds = await sweepLeakedCliSessionStoreRows({
        copilotHome: this.getCopilotHome(),
        idPrefix: DISPOSABLE_TITLE_SESSION_ID_PREFIX,
        cutoffTimestampMs: this.processStartedAtMs - SessionManager.DISPOSABLE_TITLE_SWEEP_GRACE_MS,
      });
      this.recordSpan("session.name.cleanupSweep", Date.now() - start, undefined, {
        result: "ok",
        count: sweptIds.length,
      });
      if (sweptIds.length > 0) {
        console.warn(`[sdk] Cleaned up ${sweptIds.length} leaked disposable title session row(s)`);
      }
    } catch (error) {
      this.recordSpan("session.name.cleanupSweep", Date.now() - start, undefined, {
        result: "error",
        error: error instanceof Error ? error.message : String(error),
      });
      console.warn(`[sdk] Disposable title session sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async sweepLeakedDisposableDeferWorkerSessions(): Promise<void> {
    const start = Date.now();
    try {
      const sweptIds = await sweepLeakedCliSessionStoreRows({
        copilotHome: this.getCopilotHome(),
        idPrefix: DISPOSABLE_DEFER_WORKER_SESSION_ID_PREFIX,
        cutoffTimestampMs: this.processStartedAtMs - SessionManager.DISPOSABLE_TITLE_SWEEP_GRACE_MS,
      });
      this.recordSpan("defer.worker.cleanupSweep", Date.now() - start, undefined, {
        result: "ok",
        count: sweptIds.length,
      });
      if (sweptIds.length > 0) {
        console.warn(`[sdk] Cleaned up ${sweptIds.length} leaked disposable defer worker row(s)`);
      }
    } catch (error) {
      this.recordSpan("defer.worker.cleanupSweep", Date.now() - start, undefined, {
        result: "error",
        error: error instanceof Error ? error.message : String(error),
      });
      console.warn(`[sdk] Disposable defer worker sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  getReportedModelVendor(modelId: string): string | undefined {
    return reviewVendor({ catalog: this.modelMetadata ?? [] }, modelId);
  }

  /** List available models from the Copilot SDK */
  async listModels() {
    const client = await this.getBackendAfterRotation();
    const t0 = Date.now();
    const { models } = await this.loadModelMetadata(client, { useCache: false });
    this.recordSpan("session.listModels", Date.now() - t0);
    return models;
  }

  /** Live account quota counter from the agent backend, when the SDK exposes it. */
  async getAccountQuota() {
    const client = await this.getBackendAfterRotation();
    if (typeof client.getAccountQuota !== "function") {
      throw new Error("Account quota lookup is not supported by the active agent backend");
    }
    const t0 = Date.now();
    const quota = await client.getAccountQuota();
    this.recordSpan("session.getAccountQuota", Date.now() - t0);
    return quota;
  }

  async askDecision(request: AgentDecisionRequest) {
    const client = this.getBackend();
    if (!client.askDecision) throw new Error("The agent backend does not offer decision models.");
    return this.holdBackendFor(client, client.askDecision(request));
  }

  /** Runs the runtime's trajectory classifiers over a recorded chat (chat-grading.ts). */
  async classifyTrajectory(request: AgentTrajectoryClassifyRequest): Promise<AgentTrajectoryClassifyResult> {
    const client = await this.getBackendAfterRotation();
    if (typeof client.classifyTrajectory !== "function") {
      throw new Error("Trajectory classification is not supported by the active agent backend");
    }
    const t0 = Date.now();
    const result = await this.holdBackendFor(client, client.classifyTrajectory(request));
    this.recordSpan(request.validateOnly ? "session.validateTrajectory" : "session.classifyTrajectory", Date.now() - t0);
    return result;
  }

  private usesFixedCopilotToken(): boolean {
    return Boolean(resolveBridgeCopilotGitHubToken(this.deps.clientEnv));
  }

  /** The Copilot accounts the runtime has signed in, without tokens. */
  async listCopilotAccounts(): Promise<CopilotAccountsStatus> {
    return this.accountsOn(await this.getBackendAfterRotation());
  }

  private async accountsOn(client: AgentBackend): Promise<CopilotAccountsStatus> {
    if (typeof client.listAccounts !== "function") {
      throw new Error("Account listing is not supported by the active agent backend");
    }
    const t0 = Date.now();
    const accounts = await client.listAccounts();
    this.recordSpan("session.listCopilotAccounts", Date.now() - t0, undefined, { count: accounts.length });
    return { accounts, fixedToken: this.usesFixedCopilotToken() };
  }

  /** Order changes, not chat admissions. A failed request does not cancel its successor. */
  private queueHandoff<T>(work: (current: AgentBackend) => Promise<T>): Promise<T> {
    const prior = this.plannedHandoff?.promise ?? this.backendRotation;
    const run = () => work(this.getBackend());
    const promise = Promise.resolve(prior).then(run, run).finally(() => {
      if (this.plannedHandoff?.promise === promise) this.plannedHandoff = undefined;
    });
    return promise;
  }

  private async swapBackend<T extends CopilotAccountsStatus | { models: CopilotModelList }>(
    previous: AgentBackend,
    prepare: (candidate: AgentBackend) => Promise<T>,
  ): Promise<T> {
    // A timed-out SDK call can still write the login until its process has exited.
    if (this.handoffCandidate) {
      await this.discardCandidate(this.handoffCandidate);
      if (this.handoffCandidate) throw new Error("Copilot could not finish the previous change. Restart Bridge to retry.");
    }
    if (this.getBackend() !== previous) throw new Error(BACKEND_DISCONNECTED_MESSAGE);
    const candidate = this.createBackend();
    this.handoffCandidate = candidate;
    try {
      const settled = await settleByDeadline(async () => {
        await startReplacement(candidate);
        if (this.getBackend() !== previous) throw new Error(BACKEND_DISCONNECTED_MESSAGE);
        return prepare(candidate);
      }, createDeadline(BACKEND_HANDOFF_TIMEOUT_MS));
      if (settled.status === "rejected") throw settled.error;
      if (settled.status === "timed-out") throw new Error("Copilot took too long to respond. Try again.");
      const ready = settled.value;
      await this.enqueueCache("swap-backend", undefined, () => {
        if (this.getBackend() !== previous) throw new Error(BACKEND_DISCONNECTED_MESSAGE);
        const connection = candidate.getConnectionStatus?.();
        if (connection?.lastDisconnect || connection?.state === "disconnected" || connection?.state === "error") {
          throw new Error("The new Copilot runtime disconnected. Try again.");
        }
        this.drainingBackends.set(previous, {
          generation: this.backendGeneration, unsubscribe: this.backendDisconnectUnsubscribe,
        });
        this.backendDisconnectUnsubscribe = null;
        this.handoffCandidate = null;
        this.installBackend(candidate, "models" in ready ? ready.models : undefined);
        this.trimSessionCacheUnsafe("Copilot runtime changed");
        this.retireIfDrained(previous);
      });
      return ready;
    } finally {
      if (this.handoffCandidate === candidate) await this.discardCandidate(candidate);
    }
  }

  private async discardCandidate(candidate: AgentBackend): Promise<void> {
    const fence = await this.observeBackendFence(candidate);
    if (fence.status === "fulfilled") {
      this.handoffCandidate = null;
    } else {
      this.resetBackendFenceAttempt(candidate);
      console.error(`[sdk] Candidate fence ${fence.status}; retaining ownership`);
    }
  }

  async switchCopilotAccount(accountId: string): Promise<CopilotAccountsStatus> {
    if (this.usesFixedCopilotToken()) {
      throw new CopilotAccountSwitchError("BRIDGE_COPILOT_GITHUB_TOKEN fixes the account; remove it and restart to switch.", 409);
    }
    const t0 = Date.now();
    const promise = this.queueHandoff(async (previous) => {
      const before = await this.accountsOn(previous);
      const target = before.accounts.find((account) => account.id === accountId);
      if (!target) throw new CopilotAccountSwitchError("That account is not signed in.", 404);
      if (target.active) return before;
      // Switching on a shared CLI invalidates the auth owner of its other sessions.
      return this.swapBackend(previous, async (candidate) => {
        await this.switchAccountOn(candidate, target);
        const after = await this.accountsOn(candidate);
        if (!after.accounts.some((row) => row.active && row.id === accountId)) {
          throw new Error("Copilot did not activate that account. Sign in again.");
        }
        return after;
      });
    });
    this.plannedHandoff = { kind: "account", promise };
    let ok = false;
    try {
      const result = await promise;
      ok = true;
      return result;
    } finally {
      this.recordSpan("session.switchCopilotAccount", Date.now() - t0, undefined, { ok });
    }
  }

  private async switchAccountOn(backend: AgentBackend, target: CopilotAccount): Promise<void> {
    const helper = await this.createHelperSessionOn(backend, { clientName: "Copilot Bridge account switch" });
    try {
      if (typeof helper.session.switchAccount !== "function") {
        throw new Error("Account switching is not supported by the active agent backend");
      }
      await helper.session.switchAccount(target);
    } finally {
      await settleByDeadline(() => helper.dispose(), createDeadline(ACCOUNT_SWITCH_HELPER_DISPOSE_MS));
    }
  }

  getBackendCreatedAt(): string | null {
    return this.backendCreatedAtMs == null
      ? null
      : new Date(this.backendCreatedAtMs).toISOString();
  }

  refreshModels(): Promise<ModelRefreshResult> {
    // A refresh queued after an account change must load that account's catalog.
    if (this.plannedHandoff?.kind === "refresh") return this.plannedHandoff.promise;
    const promise = this.queueHandoff<ModelRefreshResult>(async (previous) => {
      const t0 = Date.now();
      const { models } = await this.swapBackend(previous, async (candidate) => {
        const [current, next] = await Promise.all([currentAccountKey(previous), currentAccountKey(candidate)]);
        if (!current || current !== next) throw new Error("Copilot couldn't confirm the same account. Check your login.");
        // The shared metadata cache still belongs to the runtime serving chats.
        const models = await candidate.listModels();
        if (!models.some((model) => model.id.trim() && model.policy?.state !== "disabled")) {
          throw new Error("Copilot returned no available models. Try refreshing again.");
        }
        return { models };
      });
      this.recordSpan("session.refreshModels", Date.now() - t0, undefined, { count: models.length });
      return {
        models,
        refreshed: true,
        activeSessions: this.getLifecycleBlockingSessionCount(),
        refreshedAt: new Date().toISOString(),
        clientCreatedAt: this.getBackendCreatedAt(),
      };
    });
    this.plannedHandoff = { kind: "refresh", promise };
    return promise;
  }

  /** Reader deps for reads of several sessions: effective cwds come from one shared resolver. */
  private sessionListReaderDeps(): SessionDiskReaderDeps {
    return {
      copilotHome: this.deps.copilotHome,
      sessionMetaStore: this.deps.sessionMetaStore,
      eventBusRegistry: this.deps.eventBusRegistry,
      resolveEffectiveSessionCwdFromWorkspaceYaml: this.workspaceController.createWorkspaceYamlCwdResolver(),
      recordSpan: (name, duration, sessionId, metadata) => this.recordSpan(name, duration, sessionId, metadata),
      persistLastVisibleActivityAt: (sessionId, lastVisibleActivityAt) =>
        this.persistLastVisibleActivityAt(sessionId, lastVisibleActivityAt),
    };
  }

  /** Uncached: session-list.ts owns the cache. For specific sessions use readSessionsFromDisk. */
  listSessionsFromDisk(options: { includeArchived?: boolean; skip?: ReadonlySet<string> } = {}) {
    return listSessionsFromDiskWithDeps(this.sessionListReaderDeps(), options).then(rows => rows.filter(row => !isAnnexSession(row.sessionId)).concat(
      this.deps.annex?.list().filter(row => !options.skip?.has(row.sessionId)
        && (options.includeArchived || !this.deps.sessionMetaStore?.getMeta(row.sessionId)?.archived)) ?? []));
  }

  /** The given sessions as their folders describe them; gone folders are left out. */
  readSessionsFromDisk(sessionIds: readonly string[], options: SessionsFromDiskOptions = {}) {
    const ids = sessionIds.filter(isAnnexSession);
    if (!ids.length) return readSessionsFromDiskWithDeps(this.sessionListReaderDeps(), sessionIds, options);
    return readSessionsFromDiskWithDeps(this.sessionListReaderDeps(), sessionIds.filter(id => !isAnnexSession(id)), options)
      .then(rows => rows.concat(this.deps.annex?.list(ids) ?? []));
  }

  private emitSessionNameChanged(sessionId: string, name: string): void {
    this.deps.eventBusRegistry.getBus(sessionId)?.emit({ type: "title_changed", title: name });
    this.deps.globalBus.emit({ type: "session:title", sessionId, title: name });
  }

  private async withSessionNameRpc<T>(sessionId: string, operation: (session: AgentSession) => Promise<T>): Promise<T> {
    const client = this.getBackend();
    const owner = this.captureRuntimeOwner(client);

    // A session still being created is named through the handle its creation caches.
    if (!this.sessionObjects.has(sessionId)) await this.awaitPendingSessionCreation(sessionId);
    const cachedSession = this.sessionObjects.get(sessionId);
    if (cachedSession) return operation(cachedSession);

    if (!this.isSessionStatePathSegment(sessionId)) {
      throw new Error(`Session not found: ${sessionId}`);
    }

    const sessionConfig = buildSessionNameResumeConfig(this.backend?.permissionPolicy);
    const resumeLease = await this.beginSessionResume(sessionId, sessionConfig);
    if (!resumeLease) throw new Error("Session name resume cancelled before admission");
    let session: AgentSession | undefined;
    try {
      this.assertRuntimeOwner(owner);
      session = await this.resumeAgentSessionWithTimeout(
        client,
        sessionId,
        client.resumeSession(sessionId, sessionConfig),
        "name resume timed out after 60s",
        "name",
      );
      this.trackSessionCapacityProfile(session, sessionConfig);
      return await operation(session);
    } finally {
      if (session) {
        try {
          await this.disposeSession(sessionId, session, "closing temporary session-name RPC");
        } catch (error) {
          console.warn(`[sdk] [${sessionId.slice(0, 8)}] Temporary session-name cleanup failed:`, error);
        }
      }
      this.endSessionResume(resumeLease);
      this.flushPendingSessionEviction(sessionId);
    }
  }

  async getSessionName(sessionId: string): Promise<string | undefined> {
    if (isAnnexSession(sessionId)) return this.deps.annex?.chat(sessionId)?.title ?? undefined;
    return this.sessionNameRpc.getSessionName(sessionId);
  }

  async setSessionName(sessionId: string, name: string, opts: SetSessionNameOptions = {}): Promise<void> {
    if (this.deps.annex && isAnnexSession(sessionId)) {
      this.deps.annex.title(sessionId, name);
      this.emitSessionNameChanged(sessionId, name);
      return;
    }
    await this.sessionNameRpc.setSessionName(sessionId, name, opts);
    this.deps.sessionMetaStore?.clearPendingAutoName(sessionId);
  }

  maybeAutoNameSession(
    sessionId: string,
    options: SessionAutoNameOptions<AgentSession> = {},
  ): void {
    if (isAnnexSession(sessionId)) return;
    const pendingForkName = this.deps.sessionMetaStore?.consumePendingAutoName(sessionId);
    this.sessionNameAutogenerator.maybeAutoNameSession(
      sessionId,
      pendingForkName
        ? {
            ...options,
            includeHistory: false,
            replaceExistingName: pendingForkName.replaceTitle ?? true,
          }
        : options,
    );
  }

  private async cacheResumedSession(
    sessionId: string,
    session: AgentSession,
    sessionConfig?: PromptFingerprintConfig,
    configVersion?: number,
  ): Promise<AgentSession> {
    const cachedSession = await this.cacheSession(sessionId, session, sessionConfig, "resume", configVersion);
    if (cachedSession === session) {
      await this.restoreUnclaimedLevel(sessionId, session);
      this.maybeAutoNameSession(sessionId, { session });
    }
    return cachedSession;
  }

  /** Fusion keeps a staged level only in memory until the next turn, so re-stage it on resume. */
  private async restoreUnclaimedLevel(sessionId: string, session: AgentSession): Promise<void> {
    const chosen = this.readPersistedSessionModelState(sessionId);
    const chosenAt = chosen.updatedAt ? Date.parse(chosen.updatedAt) : Number.NaN;
    if (!chosen.model || !chosen.reasoningEffort || !Number.isFinite(chosenAt)) return;
    const sid = sessionId.slice(0, 8);
    try {
      const modelMetadata = this.modelMetadata ?? (this.backend ? await this.loadModelMetadataForRuntime(this.backend) : undefined);
      const metadata = modelMetadata?.find((candidate) => candidate.id === chosen.model);
      if (!modelUsesDynamicSelection(metadata) || !metadata?.supportedReasoningEfforts?.includes(chosen.reasoningEffort)) return;
      const current = await session.getCurrentModel();
      if (current?.modelId !== chosen.model || !current.reasoningEffort || current.reasoningEffort === chosen.reasoningEffort) return;
      if (await turnOrModelChangeSince(this.getSessionEventsPath(sessionId), chosenAt) !== false) return;
      await session.setReasoningEffort(chosen.reasoningEffort);
      console.log(`[sdk] [${sid}] Restored level ${chosen.reasoningEffort}, which the runtime dropped before the chat's next turn (resumed on ${current.reasoningEffort})`);
    } catch (error) {
      console.warn(`[sdk] [${sid}] Could not restore the chat's level: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** A new handle may bring another Fusion context limit (`session-context-budget.ts`). */
  private noteFusionContextLimit(sessionId: string, sessionConfig: PromptFingerprintConfig | undefined): void {
    if (!sessionConfig) return;
    const requested = (sessionConfig as { fusionContextTokens?: unknown }).fusionContextTokens;
    try {
      recordFusionContextLimit(this.getSessionStateDir(sessionId), typeof requested === "number" ? requested : undefined, new Date());
    } catch (error) {
      console.warn(`[sdk] [${sessionId.slice(0, 8)}] Could not record the Fusion context limit: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async listSlashCommands(sessionId: string): Promise<{ supported: boolean; commands: AgentSlashCommandInfo[] }> {
    const cached = this.slashCommandListCache.get(sessionId);
    if (cached) return { supported: true, commands: cached };

    const session = this.sessionObjects.get(sessionId);
    if (!session) {
      return { supported: false, commands: [] };
    }

    const outcome = await settleByDeadline(
      () => session.listSlashCommands(),
      createDeadline(SESSION_DETAIL_RPC_TIMEOUT_MS),
    );
    if (outcome.status === "rejected") throw outcome.error;
    if (outcome.status === "timed-out") {
      this.recordSpan("session.detail.rpcTimeout", SESSION_DETAIL_RPC_TIMEOUT_MS, sessionId, { rpc: "listSlashCommands" });
      // Unknown rather than unsupported: the client keeps its cached list and retries later.
      return { supported: false, commands: [] };
    }
    const result = outcome.value;
    if (!result) return { supported: false, commands: [] };
    const commands = result.commands;
    this.slashCommandListCache.set(sessionId, commands);
    return { supported: true, commands };
  }

  async getSessionUsageMetrics(sessionId: string): Promise<SessionUsageMetrics> {
    const { changedAt } = readContextBudget(this.getSessionStateDir(sessionId));
    const budgetChange = changedAt ? { budgetChangedAt: changedAt } : {};
    const unavailable: SessionUsageMetrics = {
      available: false,
      totalNanoAiu: null,
      aiCredits: null,
      costUsd: null,
      totalPremiumRequestCost: null,
      totalUserRequests: null,
      ...budgetChange,
    };
    const session = this.sessionObjects.get(sessionId);
    if (!session) return unavailable;

    const deadline = createDeadline(SESSION_DETAIL_RPC_TIMEOUT_MS);
    const [outcome, contextOutcome] = await Promise.all([
      settleByDeadline(() => session.getUsageMetrics(), deadline),
      // The split is a nicety beside the counters: a failure or a slow answer only leaves it out.
      settleByDeadline(() => session.getContextInfo(), deadline),
    ]);
    if (outcome.status === "rejected") throw outcome.error;
    if (outcome.status === "timed-out") {
      this.recordSpan("session.detail.rpcTimeout", SESSION_DETAIL_RPC_TIMEOUT_MS, sessionId, { rpc: "getUsageMetrics" });
      return unavailable;
    }
    const metrics = outcome.value;
    if (!metrics) return unavailable;
    const contextInfo = contextOutcome.status === "fulfilled" ? contextOutcome.value : undefined;
    const aiCredits = metrics.totalNanoAiu === undefined
      ? null
      : metrics.totalNanoAiu / 1_000_000_000;
    return {
      available: true,
      totalNanoAiu: metrics.totalNanoAiu ?? null,
      aiCredits,
      costUsd: aiCredits === null ? null : aiCredits * COPILOT_AI_CREDIT_USD,
      totalPremiumRequestCost: metrics.totalPremiumRequestCost,
      totalUserRequests: metrics.totalUserRequests,
      ...(metrics.modelRequests !== undefined ? { modelRequests: metrics.modelRequests } : {}),
      ...(metrics.tokens ? { tokens: metrics.tokens } : {}),
      ...(metrics.apiDurationMs !== undefined ? { apiDurationMs: metrics.apiDurationMs } : {}),
      ...(metrics.codeChanges ? { codeChanges: metrics.codeChanges } : {}),
      ...(contextInfo ? { contextInfo } : {}),
      ...budgetChange,
    };
  }

  /** Refresh expired or provisional MCP observations without resuming a cold session. */
  async getMcpStatus(sessionId: string): Promise<McpServerStatus[]> {
    const cached = this.mcpStatus.get(sessionId);
    if (cached?.complete && isMcpStatusFresh(cached)) return cached.servers;

    const session = this.sessionObjects.get(sessionId);
    if (session) {
      const startingSnapshot = cached;
      // Bounded: a session still initializing tools returns a partial snapshot; the client polls.
      const initOutcome = await settleByDeadline(
        () => this.waitForSessionToolInitialization(sessionId, session),
        createDeadline(SESSION_DETAIL_RPC_TIMEOUT_MS),
      );
      const initialized = initOutcome.status === "fulfilled" && initOutcome.value;
      if (!initialized || this.sessionObjects.get(sessionId) !== session) {
        if (initOutcome.status === "timed-out") {
          this.recordSpan("session.detail.rpcTimeout", SESSION_DETAIL_RPC_TIMEOUT_MS, sessionId, { rpc: "toolInitialization" });
        }
        return this.mcpStatus.get(sessionId)?.servers ?? [];
      }
      const listOutcome = await settleByDeadline(
        () => session.listMcpServers(),
        createDeadline(SESSION_DETAIL_RPC_TIMEOUT_MS),
      );
      if (listOutcome.status === "rejected") throw listOutcome.error;
      if (listOutcome.status === "timed-out") {
        this.recordSpan("session.detail.rpcTimeout", SESSION_DETAIL_RPC_TIMEOUT_MS, sessionId, { rpc: "listMcpServers" });
        return this.mcpStatus.get(sessionId)?.servers ?? [];
      }
      const result = listOutcome.value;
      if (Array.isArray(result?.servers) && this.sessionObjects.get(sessionId) === session) {
        const current = this.mcpStatus.get(sessionId);
        const concurrentUpdates = current && current !== startingSnapshot ? current : undefined;
        const isPending = (server: McpServerStatus) => server.status === "pending" || server.status === "unknown";
        if (concurrentUpdates?.complete && !concurrentUpdates.servers.some(isPending)) return concurrentUpdates.servers;
        const probed = stampMcpStatusSnapshot({ servers: normalizeMcpServerStatuses(result.servers), complete: true }, sessionId, "probe");
        const snapshot = {
          ...probed,
          // Keep newer changes, but a repeated startup placeholder must not drop a live probe.
          servers: concurrentUpdates
            ? mergeMcpServerStatuses(probed.servers, concurrentUpdates.servers.filter((server) =>
              !isPending(server) || !probed.servers.some((observed) => observed.name === server.name)))
            : probed.servers,
        };
        this.mcpStatus.set(sessionId, snapshot);
        return snapshot.servers;
      }
    }
    return this.mcpStatus.get(sessionId)?.servers ?? [];
  }
  async loginMcpServer(
    sessionId: string,
    serverName: string,
    options: { forceReauth?: boolean } = {},
  ): Promise<McpLoginResult> {
    const client = this.getBackend();
    if (this.isSessionBusy(sessionId)) {
      throw new Error("Cannot authenticate MCP server for a busy session");
    }

    const requestedServerName = serverName.trim();
    if (!requestedServerName) throw new Error("MCP server name is required");

    const sid = sessionId.slice(0, 8);
    const configVersion = this.getConfigVersion(sessionId);
    const linkedTask = this.findLinkedTask(sessionId);
    const resumeConfig = this.buildSessionConfig({
      sessionId,
      task: linkedTask,
      forResume: true,
    });
    const configuredServerName = Object.keys(resumeConfig.mcpServers ?? {})
      .find((name) => name.toLocaleLowerCase() === requestedServerName.toLocaleLowerCase());
    if (!configuredServerName) {
      throw new Error(`MCP server "${requestedServerName}" is not configured for this session`);
    }

    return this.withSessionResumeLifecycle({
      backend: client,
      sessionId,
      sessionConfig: resumeConfig,
      sessionConfigVersion: configVersion,
      buildSessionConfig: () => this.buildSessionConfig({
        sessionId,
        task: this.findLinkedTask(sessionId),
        forResume: true,
      }),
      cancellationMessage: "MCP authentication resume cancelled before admission",
      timeoutMessage: "MCP auth resume timed out after 60s",
      purpose: "mcp-auth",
      reuseCachedSession: true,
      beforeResume: () => {
        console.log(`[sdk] [${sid}] Resuming session for MCP auth...`);
      },
    }, async (session) => {
      const initialized = await this.waitForSessionToolInitialization(sessionId, session);
      if (!initialized) {
        throw new Error("Session tool initialization did not complete before MCP authentication");
      }
      if (this.sessionObjects.get(sessionId) !== session) {
        throw new Error("Session changed while preparing MCP authentication");
      }
      const rawResult = await session.startMcpOauthLogin({
        serverName: configuredServerName,
        forceReauth: options.forceReauth,
        clientName: "Copilot Bridge",
        callbackSuccessMessage: "Authentication complete. You can return to Copilot Bridge.",
      });
      const result = rawResult as { authorizationUrl?: string } | undefined;
      const servers = await this.getMcpStatus(sessionId);
      console.log(`[sdk] [${sid}] MCP auth started for ${configuredServerName}${result?.authorizationUrl ? " (browser required)" : ""}`);
      return {
        serverName: configuredServerName,
        ...(typeof result?.authorizationUrl === "string" && result.authorizationUrl.trim()
          ? { authorizationUrl: result.authorizationUrl }
          : {}),
        servers,
      };
    });
  }


  getCachedMcpStatus(sessionId: string): McpServerStatus[] {
    return this.mcpStatus.get(sessionId)?.servers ?? [];
  }

  /** Latest observed session snapshot, not a global service-health assertion. */
  getLatestMcpStatus(): McpServerStatus[] {
    return latestMcpStatus(this.mcpStatus.values());
  }

  private normalizeUserInputIdentifier(value: string, fieldName: string): string {
    return normalizeInteractionIdentifier(value, fieldName);
  }

  private isSessionStatePathSegment(sessionId: string): boolean {
    return sessionId !== "." && sessionId !== ".." && !sessionId.includes("/") && !sessionId.includes("\\");
  }

  private hasWorkspaceYamlOnDisk(sessionId: string): boolean {
    if (!this.isSessionStatePathSegment(sessionId)) return false;
    return existsSync(join(this.getSessionStateDir(sessionId), "workspace.yaml"));
  }

  private async hasCliCatalogSession(sessionId: string): Promise<boolean> {
    if (!this.isSessionStatePathSegment(sessionId)) return false;
    try {
      return await this.deps.cliSessionCatalog?.hasSession(sessionId) === true;
    } catch (error) {
      console.warn(
        `[sdk] [${sessionId.slice(0, 8)}] Failed to check CLI session catalog:`,
        error instanceof Error ? error.message : error,
      );
      return false;
    }
  }

  private async hasKnownPersistedSession(sessionId: string): Promise<boolean> {
    return await this.hasCliCatalogSession(sessionId) || this.hasWorkspaceYamlOnDisk(sessionId);
  }

  private async canAddressSession(sessionId: string): Promise<boolean> {
    if (
      this.sessionObjects.has(sessionId)
      || this.runStateController.hasSessionRun(sessionId)
      || this.isSessionResuming(sessionId)
      || this.sessionHolds.has(sessionId)
      || this.getPendingInteractionCount(sessionId) > 0
    ) {
      return true;
    }

    return this.hasKnownPersistedSession(sessionId);
  }

  async submitUserInputResponse(
    sessionId: string,
    requestId: UserInputRequestId,
    payload: unknown,
  ): Promise<{ requestId: UserInputRequestId; answer: string; wasFreeform: boolean; timestamp: string }> {
    const normalizedSessionId = this.normalizeUserInputIdentifier(sessionId, "sessionId");
    const normalizedRequestId = this.normalizeUserInputIdentifier(requestId, "requestId");

    if (!(await this.canAddressSession(normalizedSessionId))) {
      throw new PendingInteractionError("request_not_found", "Session not found", { statusCode: 404 });
    }
    const session = this.sessionObjects.get(normalizedSessionId);
    if (!session) {
      throw new PendingInteractionError(
        "request_not_found",
        "Pending user input request not found",
        { statusCode: 404 },
      );
    }
    const view = this.listPendingUserInputViews(normalizedSessionId)
      .find((request) => request.requestId === normalizedRequestId);
    if (!view) {
      throw new PendingInteractionError(
        "request_not_found",
        "Pending user input request not found",
        { statusCode: 404 },
      );
    }
    const response = validateUserInputResponse(view, payload);
    const accepted = await this.runPendingInteractionOperation(
      "Pending user input response",
      () => session.respondToUserInput(normalizedRequestId, response),
    );
    if (!accepted) {
      throw new PendingInteractionError(
        "request_not_found",
        "Pending user input request not found",
        { statusCode: 404 },
      );
    }
    const timestamp = new Date().toISOString();
    this.deps.eventBusRegistry.getBus(normalizedSessionId)?.emitUserInputAnswered(
      normalizedRequestId,
      response,
      timestamp,
    );
    void this.reconcilePendingInteractionCounts(normalizedSessionId, session);
    return { requestId: normalizedRequestId, ...response, timestamp };
  }

  async submitElicitationResponse(
    sessionId: string,
    requestId: ElicitationRequestId,
    payload: unknown,
  ): Promise<SubmittedElicitationResponse> {
    const normalizedSessionId = this.normalizeUserInputIdentifier(sessionId, "sessionId");
    const normalizedRequestId = this.normalizeUserInputIdentifier(requestId, "requestId");

    if (!(await this.canAddressSession(normalizedSessionId))) {
      throw new PendingInteractionError("request_not_found", "Session not found", { statusCode: 404 });
    }
    const session = this.sessionObjects.get(normalizedSessionId);
    if (!session) {
      throw new PendingInteractionError(
        "request_not_found",
        "Pending elicitation request not found",
        { statusCode: 404 },
      );
    }
    const view = this.listPendingElicitationViews(normalizedSessionId)
      .find((request) => request.requestId === normalizedRequestId);
    if (!view) {
      throw new PendingInteractionError(
        "request_not_found",
        "Pending elicitation request not found",
        { statusCode: 404 },
      );
    }
    const result = validateElicitationResponse(view, payload);
    const accepted = await this.runPendingInteractionOperation(
      "Pending elicitation response",
      () => session.tryRespondToElicitation(normalizedRequestId, result),
    );
    if (!accepted) {
      throw new PendingInteractionError(
        "request_not_found",
        "Pending elicitation request not found",
        { statusCode: 404 },
      );
    }
    const timestamp = new Date().toISOString();
    this.deps.eventBusRegistry.getBus(normalizedSessionId)?.emitElicitationResolved(
      normalizedRequestId,
      result.action,
      timestamp,
    );
    void this.reconcilePendingInteractionCounts(normalizedSessionId, session);
    return {
      requestId: normalizedRequestId,
      action: result.action,
      timestamp,
    };
  }

  /** The user's answer to a shell command's prompt. The answer goes to the waiting command only. */
  submitShellAuthResponse(
    sessionId: string,
    requestId: ShellAuthRequestId,
    payload: unknown,
  ): SubmittedShellAuthResponse {
    const normalizedSessionId = this.normalizeUserInputIdentifier(sessionId, "sessionId");
    const normalizedRequestId = this.normalizeUserInputIdentifier(requestId, "requestId");
    return this.shellAuthRequests.respond(normalizedSessionId, normalizedRequestId, payload);
  }

  async createSession(options: {
    worker?: string;
    workerRequestId?: string;
    background?: boolean;
    model?: string;
    reasoningEffort?: string;
    contextTier?: CopilotContextTier;
    /** The user's launch choice: a playbook name, or NO_PLAYBOOK for the direct path. */
    playbook?: string;
    expectedSessionId?: string;
    onCreateStarting?: () => void;
  } = {}): Promise<{ sessionId: string }> {
    if (options.worker !== undefined) {
      if (!this.deps.annex || options.expectedSessionId || this.shuttingDown) throw new Error("Start a listed worker chat.");
      const { worker, workerRequestId, ...params } = options;
      return this.deps.annex.create(worker, params.model, workerRequestId, (manager, id) =>
        manager.createSession({ ...params, expectedSessionId: id, background: false }));
    }
    if (options.expectedSessionId !== undefined && !isCanonicalSessionId(options.expectedSessionId)) {
      throw new Error("expectedSessionId must be a canonical session ID");
    }
    if (this.shuttingDown) {
      throw new Error("Session manager is shutting down");
    }
    const completeLifetime = this.beginExpectedSessionCreationLifetime(options.expectedSessionId);
    let backgroundOwnsLifetime = false;
    try {
      const client = this.getBackend();

      const t0 = Date.now();
      const bridgeSessionId = options.expectedSessionId ?? (this.deps.bridgeToolsMcpServer ? createListedSessionId() : undefined);
      const modelMetadata = await this.loadModelMetadataForRuntime(client);
      const configVersion = bridgeSessionId ? this.getConfigVersion(bridgeSessionId) : undefined;
      const sessionConfig = this.buildSessionConfig({
        ...(bridgeSessionId ? { sessionId: bridgeSessionId } : {}),
        ...(options.model ? { modelOverride: options.model } : {}),
        ...(options.reasoningEffort ? { reasoningEffortOverride: options.reasoningEffort } : {}),
        ...(options.contextTier ? { contextTierOverride: options.contextTier } : {}),
        ...(modelMetadata ? { modelMetadata } : {}),
      });
      const creationReservation = await this.beginSessionCreation(sessionConfig);
      const creation = this.finishSessionCreation({
        client,
        ...(bridgeSessionId ? { expectedSessionId: bridgeSessionId } : {}),
        sessionConfig,
        creationReservation,
        startedAt: t0,
        ...(options.playbook ? { playbook: { playbook: options.playbook, source: "user" as const } } : {}),
        ...(configVersion !== undefined ? { configVersion } : {}),
        spanName: "session.create",
        logMessage: (sessionId, duration) => `[sdk] Created session ${sessionId} (${duration}ms)`,
        cleanupLabel: "session",
        // Also marks the chat Bridge-made, so a lost runtime session can be made again.
        launchContext: {},
        onCreateStarting: options.onCreateStarting,
      });
      if (bridgeSessionId && (options.background || options.expectedSessionId)) {
        this.trackPendingSessionCreation(bridgeSessionId, creation, options.background === true);
      }
      if (bridgeSessionId && options.background) {
        backgroundOwnsLifetime = true;
        void creation.then(completeLifetime, completeLifetime);
        return { sessionId: bridgeSessionId };
      }
      const session = await creation;
      return { sessionId: session.sessionId };
    } finally {
      if (!backgroundOwnsLifetime) completeLifetime();
    }
  }

  /** Atomically switches a chat's task link, cwd pin, Helm ownership and reload barrier. */
  async setSessionContext(
    sessionId: string,
    opts: SetSessionContextOptions,
  ): Promise<SetSessionContextResult> {
    return this.withContextMutationLock(sessionId, async () => {
      if (isAnnexSession(sessionId)) {
        throw new Error("Cannot switch context for a worker session.");
      }
      if (this.deps.isThinkerRunSession?.(sessionId)) {
        throw new Error("Cannot switch context for a Helm thinker run session.");
      }

      const normalizedTaskId = opts.taskId === null ? null : opts.taskId.trim();
      if (normalizedTaskId !== null && !normalizedTaskId) {
        throw new Error("taskId must be a valid task ID or null");
      }
      if (normalizedTaskId !== null && !this.deps.taskStore.getTask(normalizedTaskId)) {
        throw new Error(`Task ${normalizedTaskId} not found`);
      }

      const explicitCwd = opts.cwd !== undefined ? opts.cwd.trim() : undefined;
      if (opts.cwd !== undefined) {
        if (!explicitCwd) throw new Error("cwd is required");
        if (!this.workspaceController.isAvailableWorkspaceCwd(explicitCwd)) {
          throw new Error(`Workspace directory does not exist: ${explicitCwd}`);
        }
      }

      this.requireAgentsSettled(sessionId);
      const { previousTaskIds, task } = this.deps.taskStore.setSessionTask(sessionId, normalizedTaskId);
      // Joining a first task ends the role; one turned on inside a task moves with the chat.
      const promotedFromHelm = normalizedTaskId !== null && !previousTaskIds.length && this.releaseHelmRole(sessionId);

      const targetCwd = explicitCwd
        ?? this.workspaceController.resolveAvailableTaskOrNeutralCwd(task?.cwd);
      const effectiveCwd = this.workspaceController.setSessionContextWorkspace(sessionId, targetCwd, {
        allowDuringActiveTurn: true,
        explicit: opts.cwd !== undefined,
      });

      this.invalidateSessionConfig(sessionId, "session context changed");
      this.resetTurnContext(sessionId);

      const deferredReload = this.isSessionBusy(sessionId);
      if (!deferredReload) {
        await this.awaitPendingConfigRefresh(sessionId);
      }

      this.deps.globalBus.emit({ type: "sessions:changed", sessionId });
      const affectedTaskIds = new Set([
        ...previousTaskIds,
        ...(normalizedTaskId ? [normalizedTaskId] : []),
      ]);
      for (const affectedTaskId of affectedTaskIds) {
        this.deps.globalBus.emit({ type: "task:changed", taskId: affectedTaskId });
      }

      return {
        sessionId,
        taskId: task?.id ?? null,
        taskTitle: task?.title ?? null,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        promotedFromHelm,
        deferredReload,
      };
    });
  }

  /** The caller invalidates the chat's config, which carries the role. */
  releaseHelmRole(sessionId: string): boolean {
    if (!this.deps.helmStore?.release(sessionId).released) return false;
    if (this.deps.sessionPlaybookStore?.get(sessionId)?.playbook === HELM_PLAYBOOK) this.deps.sessionPlaybookStore.clear(sessionId);
    this.deps.onHelmPresentationChanged?.(sessionId);
    return true;
  }

  /** Turns Helm's role and tools on or off for a chat, from its next message. */
  async setSessionHelm(sessionId: string, enabled: boolean): Promise<void> {
    await this.withContextMutationLock(sessionId, async () => {
      const store = this.deps.helmStore;
      if (!store || isAnnexSession(sessionId) || isUnlistedSessionId(sessionId) || this.deps.isThinkerRunSession?.(sessionId)) {
        throw new SessionHelmError("Helm can't be used in this chat.", 400);
      }
      if (!await this.sessionExists(sessionId)) throw new SessionHelmError("Chat not found.", 404);
      if (store.isHelmSession(sessionId) === enabled) return;
      // A running turn keeps its tools, and its reply would be filed under the new role.
      if (this.isSessionBusy(sessionId) || this.isSessionCreatingOrDeleting(sessionId) || this.agentRegistry.hasProtectedAgents(sessionId)) {
        throw new SessionHelmError("Wait for this chat to finish first.", 409);
      }
      if (enabled) {
        const activity = this.deps.sessionMetaStore?.getMeta(sessionId)?.lastVisibleActivityAt;
        store.create(sessionId, activity, undefined, { turnCount: activity ? 1 : 0, current: false });
        if (activity) store.recordReply(sessionId, activity);
        this.deps.onHelmPresentationChanged?.(sessionId);
      } else this.releaseHelmRole(sessionId);
      this.invalidateSessionConfig(sessionId, "helm role changed");
      this.resetTurnContext(sessionId);
      await this.awaitPendingConfigRefresh(sessionId);
      // Without an id, which would refresh only the active lists.
      this.deps.globalBus.emit({ type: "sessions:changed" });
    });
  }

  private async forkSessionCore(
    sourceSessionId: string,
    options: ForkSessionOptions = {},
  ): Promise<{ sessionId: string }> {
    if (isAnnexSession(sourceSessionId)) throw new Error("Mirrored sessions cannot fork locally.");
    if (this.deletingSessions.has(sourceSessionId)) throw new Error("Session is being deleted");
    if (this.isSessionBusy(sourceSessionId)) throw new Error("Cannot fork a busy session");
    const backend = this.getBackend();
    if (typeof backend.forkSession !== "function") {
      throw new Error("Session fork is not available in this Copilot SDK build");
    }

    const hasTargetTaskOverride = options.targetTaskId !== undefined;
    const normalizedTargetTaskId = options.targetTaskId === undefined
      ? undefined
      : (options.targetTaskId === null ? null : options.targetTaskId.trim());
    if (normalizedTargetTaskId !== undefined && normalizedTargetTaskId !== null && !normalizedTargetTaskId) {
      throw new Error("targetTaskId must be a valid task ID or null");
    }
    const targetTask = hasTargetTaskOverride
      ? (normalizedTargetTaskId ? this.deps.taskStore.getTask(normalizedTargetTaskId) : undefined)
      : undefined;
    if (hasTargetTaskOverride && normalizedTargetTaskId !== null && !targetTask) {
      throw new Error(`Task ${normalizedTargetTaskId} not found`);
    }

    const sourceTask = this.findLinkedTask(sourceSessionId);
    const forkTask = hasTargetTaskOverride ? targetTask : sourceTask;
    const forkCwd = hasTargetTaskOverride
      ? this.workspaceController.resolveAvailableTaskOrNeutralCwd(targetTask?.cwd)
      : this.resolveEffectiveSessionCwd({ sessionId: sourceSessionId, task: sourceTask });

    this.startSessionHold(sourceSessionId, "fork-source");
    let result: { sessionId: string };
    const t0 = Date.now();
    try {
      await this.awaitPendingConfigRefresh(sourceSessionId);
      await this.awaitSessionCleanup(sourceSessionId);
      if (this.deletingSessions.has(sourceSessionId)) {
        throw new Error("Session is being deleted");
      }
      // Load the source first: the CLI overwrites an unloaded source's events.jsonl on fork.
      if (!this.sessionObjects.has(sourceSessionId) && typeof backend.resumeSession === "function") {
        await this.withSessionResumeLifecycle({
          backend,
          sessionId: sourceSessionId,
          buildSessionConfig: () => this.buildSessionConfig({
            sessionId: sourceSessionId,
            task: this.findLinkedTask(sourceSessionId),
            forResume: true,
          }),
          cancellationMessage: "Fork source resume cancelled before admission",
          timeoutMessage: "fork source resume timed out after 60s",
          purpose: "reload",
          flushPendingEviction: false,
        });
      }
      if (this.deletingSessions.has(sourceSessionId)) {
        throw new Error("Session is being deleted");
      }
      if (typeof backend.resumeSession === "function" && !this.sessionObjects.has(sourceSessionId)) {
        throw new Error("Source session is not loaded for fork");
      }

      const toEventId = options.toEventId?.trim();
      const forkOpts = toEventId ? { toEventId } : undefined;
      result = await backend.forkSession(sourceSessionId, forkOpts);
    } finally {
      this.endSessionHold(sourceSessionId);
      this.sessionRunner.followRuntimeTurn(sourceSessionId);
      this.flushPendingSessionEviction(sourceSessionId);
    }

    const duration = Date.now() - t0;
    let linkedTaskForFork = false;
    let pinnedFork = false;
    let helmFork = false;
    try {
      // Pin workspace and task before first resume so the fork starts in its target context.
      this.persistSessionWorkspace(result.sessionId, forkCwd);
      if (hasTargetTaskOverride && targetTask) {
        this.deps.taskStore.setSessionTask(result.sessionId, targetTask.id);
        linkedTaskForFork = true;
      }
      // Before the first resume, which gives a Helm chat its role and tools.
      const sourceHelm = targetTask ? undefined : this.deps.helmStore?.get(sourceSessionId);
      if (sourceHelm) {
        this.deps.helmStore!.create(result.sessionId, undefined, undefined, { turnCount: sourceHelm.turnCount, current: false });
        helmFork = true;
      }
      const sourcePlaybook = this.deps.sessionPlaybookStore?.get(sourceSessionId);
      if (sourcePlaybook && !(targetTask && sourcePlaybook.playbook === HELM_PLAYBOOK)) {
        this.deps.sessionPlaybookStore?.set(result.sessionId, sourcePlaybook.playbook, sourcePlaybook.source);
      }
      // Like any new Helm chat, a fork of one opens in Multiview.
      if ((options.pinInMultiview ?? helmFork) && this.deps.helmStore) {
        if (this.deps.helmStore.setPin(result.sessionId, "pinned") === "changed") {
          pinnedFork = true;
          this.deps.onHelmPresentationChanged?.(result.sessionId);
        }
      }
      if ((this.deps.bridgeToolsMcpServer || hasTargetTaskOverride) && typeof backend.resumeSession === "function") {
        await this.withSessionResumeLifecycle({
          backend,
          sessionId: result.sessionId,
          buildSessionConfig: () => this.buildSessionConfig({
            sessionId: result.sessionId,
            task: forkTask,
            forResume: true,
          }),
          cancellationMessage: "Fork resume cancelled before admission",
        });
      }
    } catch (error) {
      if (linkedTaskForFork) {
        try {
          this.deps.taskStore.setSessionTask(result.sessionId, null);
        } catch { /* best-effort */ }
      }
      if ((pinnedFork || helmFork) && this.deps.helmStore) {
        try {
          this.deps.helmStore.remove(result.sessionId);
          this.deps.helmStore.setPin(result.sessionId, "deleted");
          this.deps.onHelmPresentationChanged?.(result.sessionId);
        } catch { /* best-effort */ }
      }
      this.deps.sessionWorkspaceStore?.deleteWorkspace(result.sessionId);
      this.deps.sessionPlaybookStore?.clear(result.sessionId);
      try { await backend.deleteSession(result.sessionId); } catch { /* best-effort */ }
      throw error;
    }

    if (hasTargetTaskOverride) {
      this.deps.globalBus.emit({ type: "sessions:changed", sessionId: result.sessionId });
      if (targetTask) {
        this.deps.globalBus.emit({ type: "task:changed", taskId: targetTask.id });
      }
    }

    console.log(`[sdk] Forked session ${sourceSessionId.slice(0, 8)} → ${result.sessionId.slice(0, 8)}`);
    this.recordSpan("session.fork", duration, result.sessionId, {
      sourceSessionId,
      bounded: Boolean(options.toEventId?.trim()),
      ...(hasTargetTaskOverride ? { targetTaskId: targetTask?.id ?? null } : {}),
    });
    return result;
  }

  async forkSession(sourceSessionId: string, options: ForkSessionOptions = {}): Promise<{ sessionId: string }> {
    const completeLifetime = this.beginSessionCreationLifetime();
    try {
      return await this.forkSessionCore(sourceSessionId, options);
    } finally {
      completeLifetime();
    }
  }

  async forkSessionWithFinalizer(
    sourceSessionId: string,
    options: ForkSessionOptions,
    finalize: (result: { sessionId: string }) => Promise<void>,
  ): Promise<{ sessionId: string }> {
    const completeLifetime = this.beginSessionCreationLifetime();
    try {
      const result = await this.forkSessionCore(sourceSessionId, options);
      await finalize(result);
      return result;
    } finally {
      completeLifetime();
    }
  }

  /** Schedules a fork-to-task to run as soon as the source session's active turn settles. */
  schedulePostTurnFork(
    sourceSessionId: string,
    options: SchedulePostTurnForkOptions,
  ): { scheduled: true } {
    if (isAnnexSession(sourceSessionId)) {
      throw new Error("Mirrored sessions cannot fork locally.");
    }
    const normalizedTargetTaskId = options.targetTaskId === null ? null : options.targetTaskId.trim();
    if (normalizedTargetTaskId !== null) {
      if (!normalizedTargetTaskId) throw new Error("targetTaskId must be a valid task ID or null");
      if (!this.deps.taskStore.getTask(normalizedTargetTaskId)) {
        throw new Error(`Task ${normalizedTargetTaskId} not found`);
      }
    }

    const runFork = async () => {
      try {
        const idle = await this.waitForSessionIdle(sourceSessionId, options.idleTimeoutMs ?? 60_000);
        if (this.shuttingDown) return;
        if (!idle) {
          throw new Error(
            this.deletingSessions.has(sourceSessionId)
              ? "Source session is being deleted."
              : "Timed out waiting for the session to become idle before forking.",
          );
        }
        const result = await this.forkSession(sourceSessionId, {
          targetTaskId: normalizedTargetTaskId,
          pinInMultiview: options.pinInMultiview,
        });
        this.deps.sessionMetaStore?.setPendingAutoName(result.sessionId);
        this.maybeAutoNameSession(result.sessionId, {
          session: this.sessionObjects.get(result.sessionId),
        });
        this.deps.globalBus.emit({ type: "sessions:changed", sessionId: result.sessionId });
        this.deps.globalBus.emit({
          type: "sessions:changed",
          sessionId: sourceSessionId,
          reason: "post-turn-fork",
        });
        if (normalizedTargetTaskId) {
          this.deps.globalBus.emit({ type: "task:changed", taskId: normalizedTargetTaskId });
        }
        options.onComplete?.(result.sessionId);
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        console.error(`[sdk] [${sourceSessionId.slice(0, 8)}] Post-turn fork failed:`, err.message);
        const noticeMessage = `Post-turn fork failed: ${err.message}`;
        if (!this.shuttingDown && !this.hasRunInFlight(sourceSessionId)) {
          this.deps.eventBusRegistry.getOrCreateBus(sourceSessionId).emit({
            type: "error",
            message: noticeMessage,
            timestamp: new Date().toISOString(),
          });
        }
        this.deps.globalBus.emit({
          type: "sessions:changed",
          sessionId: sourceSessionId,
          reason: "post-turn-fork-failed",
        });
        options.onError?.(err);
      }
    };

    void runFork();
    return { scheduled: true };
  }

  private handleContextCleared(sessionId: string): void {
    if (this.toolResetPending.delete(sessionId)) return;
    this.resetTurnContext(sessionId);
  }

  /** Clears a live session's context window from inside a tool call and seeds the fresh turn. */
  async clearActiveSessionContext(
    sessionId: string,
    opts: ClearActiveSessionContextOptions,
  ): Promise<{ messagesCleared: number }> {
    if (isAnnexSession(sessionId)) {
      throw new Error("Context reset is unavailable for this session");
    }
    const nextPrompt = opts.nextPrompt.trim();
    if (!nextPrompt) throw new Error("nextPrompt is required");
    const session = this.sessionObjects.get(sessionId);
    if (!session || typeof session.clearContext !== "function") {
      throw new Error("Context reset is unavailable for this session");
    }

    this.resetTurnContext(sessionId);
    this.toolResetPending.add(sessionId);
    const turnCtx = this.prepareBridgeContext(sessionId);
    const carryForward = opts.carryForward?.trim();
    const handoffBlock = carryForward ? formatContextHandoffBlock(carryForward) : undefined;
    const composedPrompt = [turnCtx.block, handoffBlock, nextPrompt].filter(Boolean).join("\n\n");
    try {
      const result = await session.clearContext(composedPrompt);
      turnCtx.commit();
      return result;
    } catch (error) {
      this.toolResetPending.delete(sessionId);
      throw error;
    }
  }

  /** Validates and acquires the hold synchronously; run() or cancel() always releases it once. */
  beginSessionReset(
    sessionId: string,
    opts: ResetSessionOptions,
  ): { holdReason: SessionHoldReason; run: () => Promise<ResetSessionResult>; cancel: () => void } {
    if (isAnnexSession(sessionId)) {
      throw new SessionResetError("unsupported", "Context reset is unavailable for worker sessions.");
    }
    if (this.deps.isThinkerRunSession?.(sessionId)) {
      throw new SessionResetError("unsupported", "Context reset is unavailable for Helm thinker run sessions.");
    }
    if (this.deletingSessions.has(sessionId)) {
      throw new SessionResetError("busy", "Session is being deleted");
    }
    if (this.isSessionBusy(sessionId)) {
      throw new SessionResetError("busy", "Cannot reset context on a busy session");
    }

    const holdReason: SessionHoldReason = opts.mode === "compact" ? "context-compact" : "context-handoff";
    // Acquire the hold before any await so concurrent turns or resets cannot slip in.
    this.startSessionHold(sessionId, holdReason);
    let started = false;
    let settled = false;
    const releaseHold = () => {
      if (settled) return;
      settled = true;
      this.endSessionHold(sessionId, () => {
        try {
          this.sessionRunner.followRuntimeTurn(sessionId);
        } catch (error) {
          console.warn(`[sdk] [${sessionId.slice(0, 8)}] Follow runtime turn after hold failed:`, error instanceof Error ? error.message : error);
        }
        if (opts.afterHold && !this.isSessionBusy(sessionId)) {
          try {
            opts.afterHold();
          } catch (error) {
            console.warn(`[sdk] [${sessionId.slice(0, 8)}] Post-hold callback failed:`, error instanceof Error ? error.message : error);
          }
        }
      });
      this.flushPendingSessionEviction(sessionId);
    };

    const run = (): Promise<ResetSessionResult> => {
      started = true;
      return this.withContextMutationLock(sessionId, async () => {
      try {
        if (opts.mode === "compact") {
          const backend = this.getBackend();
          let session = this.sessionObjects.get(sessionId);
          if (!session) {
            session = await this.withSessionResumeLifecycle({
              backend,
              sessionId,
              buildSessionConfig: () => this.buildSessionConfig({
                sessionId,
                task: this.findLinkedTask(sessionId),
                forResume: true,
              }),
              cancellationMessage: "Context compaction resume cancelled before admission",
              timeoutMessage: "context compaction resume timed out after 60s",
              purpose: "reload",
              flushPendingEviction: false,
            });
          }
          if (typeof session.compactHistory !== "function") {
            throw new SessionResetError("unsupported", "History compaction is unavailable for this session.", 501);
          }
          const customInstructions = opts.customInstructions?.trim();
          const compactResult = await session.compactHistory(
            customInstructions ? { customInstructions } : undefined,
          );
          if (!compactResult || compactResult.success === false) {
            throw new Error("Context compaction did not complete.");
          }
          this.resetTurnContext(sessionId);
          this.deps.globalBus.emit({ type: "sessions:changed", sessionId });
          return {
            mode: "compact",
            sessionId,
            ...(compactResult.summaryContent !== undefined ? { summary: compactResult.summaryContent } : {}),
            tokensRemoved: compactResult.tokensRemoved ?? 0,
            messagesRemoved: compactResult.messagesRemoved ?? 0,
          };
        }

        const task = this.findLinkedTask(sessionId);
        const cwd = this.getEffectiveSessionCwd(sessionId);
        const triggersRemainOnPrevious = this.deps.hasActiveTriggersForSession?.(sessionId) === true;
        const sourcePlaybook = this.deps.sessionPlaybookStore?.get(sessionId);
        const modelState = await this.getSessionModelState(sessionId).catch(() => ({
          model: undefined,
          reasoningEffort: undefined,
          contextTier: undefined,
          source: "unknown" as const,
        }));

        let handoffSummary = "";
        if (opts.carryForward !== false) {
          let session = this.sessionObjects.get(sessionId);
          if (!session && this.backend && typeof this.backend.resumeSession === "function") {
            session = await this.withSessionResumeLifecycle({
              backend: this.backend,
              sessionId,
              buildSessionConfig: () => this.buildSessionConfig({
                sessionId,
                task: this.findLinkedTask(sessionId),
                forResume: true,
              }),
              cancellationMessage: "Context handoff resume cancelled before admission",
              timeoutMessage: "context handoff resume timed out after 60s",
              purpose: "reload",
              flushPendingEviction: false,
            });
          }
          if (!session || typeof session.summarizeForHandoff !== "function") {
            throw new SessionResetError(
              "unsupported",
              "Carry-forward summarization is unavailable for this session.",
              501,
            );
          }
          try {
            const summarized = await session.summarizeForHandoff();
            handoffSummary = summarized?.summary?.trim() ?? "";
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(`Could not summarize session for carry-forward handoff: ${detail}`, {
              cause: error,
            });
          }
        }

        const newSessionId = createListedSessionId();
        if (cwd) this.persistSessionWorkspace(newSessionId, cwd);
        const createOptions = {
          expectedSessionId: newSessionId,
          ...(modelState.model ? { model: modelState.model } : {}),
          ...(modelState.reasoningEffort ? { reasoningEffort: modelState.reasoningEffort } : {}),
          ...(modelState.contextTier ? { contextTier: modelState.contextTier } : {}),
          ...(sourcePlaybook?.source === "user" ? { playbook: sourcePlaybook.playbook } : {}),
        };

        try {
          if (task) {
            await this.createTaskSession(
              task.id,
              task.title,
              task.workItems,
              task.notes,
              cwd,
              undefined,
              createOptions,
            );
            this.deps.taskStore.setSessionTask(newSessionId, task.id);
          } else {
            await this.createSession(createOptions);
          }
        } catch (error) {
          this.deps.sessionWorkspaceStore?.deleteWorkspace(newSessionId);
          throw error;
        }

        if (handoffSummary) {
          this.setPendingHandoffSummary(newSessionId, handoffSummary);
        }

        const replaced = this.deps.helmStore?.replaceSessionSlot(sessionId, newSessionId);
        if (replaced?.replacedHelm) {
          // Re-apply Helm's profile on the successor's first turn now that it owns the Helm slot.
          this.invalidateSessionConfig(newSessionId, "helm slot replaced");
          await this.awaitPendingConfigRefresh(newSessionId);
        }
        if (replaced?.replacedPin || replaced?.replacedHelm) {
          this.deps.onHelmPresentationChanged?.(newSessionId);
        }

        this.deps.globalBus.emit({ type: "sessions:changed", sessionId: newSessionId });
        if (task) {
          this.deps.globalBus.emit({ type: "task:changed", taskId: task.id });
        }
        return {
          mode: "fresh",
          previousSessionId: sessionId,
          sessionId: newSessionId,
          taskId: task?.id ?? null,
          ...(handoffSummary ? { handoffSummary } : {}),
          triggersRemainOnPrevious,
        };
      } finally {
        releaseHold();
      }
      });
    };

    return {
      holdReason,
      run,
      cancel: () => {
        if (!started) releaseHold();
      },
    };
  }

  /** Resets an idle session via native history compaction or a fresh-window successor chat. */
  async resetSession(
    sessionId: string,
    opts: ResetSessionOptions,
  ): Promise<ResetSessionResult> {
    const { run } = this.beginSessionReset(sessionId, opts);
    return run();
  }

  async undoSessionTurn(
    sessionId: string,
    eventId: string,
  ): Promise<{ eventsRemoved: number; lastVisibleActivityAt?: string }> {
    if (isAnnexSession(sessionId)) throw new Error("Undo is unavailable for worker history.");
    if (this.deletingSessions.has(sessionId)) throw new Error("Session is being deleted");
    if (this.isSessionBusy(sessionId)) {
      throw new SessionHistoryUndoError("busy", "Cannot undo history on a busy session");
    }

    const boundaryEventId = eventId.trim();
    if (!boundaryEventId) {
      throw new SessionHistoryUndoError("stale-boundary", "Undo boundary is missing or no longer available");
    }

    const backend = this.getBackend();
    const startedAt = Date.now();
    this.startSessionHold(sessionId, "history-undo");

    try {
      let session = this.sessionObjects.get(sessionId);
      if (!session) {
        session = await this.withSessionResumeLifecycle({
          backend,
          sessionId,
          buildSessionConfig: () => this.buildSessionConfig({
            sessionId,
            task: this.findLinkedTask(sessionId),
            forResume: true,
          }),
          cancellationMessage: "History undo resume cancelled before admission",
          timeoutMessage: "undo history resume timed out after 60s",
          purpose: "history-undo",
          flushPendingEviction: false,
        });
      }

      // Stream events.jsonl to bound memory; the CLI's eventsRemoved wins, this only cross-checks.
      const eventsPath = this.getSessionEventsPath(sessionId);
      const remainingActivity = createVisibleActivityTracker(sessionId);
      const remainingReply = createLastReplyTracker({ assumeCompleteFromStart: true });
      let boundary: Awaited<ReturnType<typeof findSessionEventIndex>>;
      try {
        boundary = await findSessionEventIndex(eventsPath, boundaryEventId, {
          matches: (event) => getUndoBoundaryEventId(event) === boundaryEventId,
          onEventBefore: (event) => {
            remainingActivity.observe(event);
            remainingReply.observe(event);
          },
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          throw new SessionHistoryUndoError(
            "stale-boundary",
            "This turn is no longer available to undo. Refresh the chat and try again.",
          );
        }
        throw error;
      }
      if (!boundary) {
        throw new SessionHistoryUndoError(
          "stale-boundary",
          "This turn is no longer available to undo. Refresh the chat and try again.",
        );
      }

      const expectedEventsRemoved = boundary.eventsAfter + 1;
      let truncateResult: { eventsRemoved?: number } | undefined;
      try {
        truncateResult = await session.truncateHistory({ eventId: boundaryEventId });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // agent-text-audit: error (agent runtime and file system errors)
        if (/event.*not found|eventId.*not found/i.test(message)) {
          throw new SessionHistoryUndoError(
            "stale-boundary",
            "This turn is no longer available to undo. Refresh the chat and try again.",
          );
        }
        throw error;
      }

      // Whatever the outcome, the removed turns may have carried the last bridge_context block.
      this.resetTurnContext(sessionId);
      void this.imageHints.reload(sessionId);
      const eventsRemoved = truncateResult?.eventsRemoved;
      if (typeof eventsRemoved !== "number") {
        throw new SessionHistoryUndoError(
          "unsupported",
          "Session history undo is not available in this agent backend",
        );
      }
      if (eventsRemoved <= 0) {
        throw new SessionHistoryUndoError(
          "stale-boundary",
          "This turn was already removed. Refresh the chat and try again.",
        );
      }

      if (eventsRemoved !== expectedEventsRemoved) {
        console.warn(
          `[sdk] [${sessionId.slice(0, 8)}] Undo removed ${eventsRemoved} event(s), expected ${expectedEventsRemoved}`,
        );
      }

      const lastVisibleActivityAt = remainingActivity.getLastVisibleActivityAt();
      const boundaryEvent = isRecord(boundary.event) ? boundary.event : undefined;
      const boundaryData = isRecord(boundaryEvent?.data) ? boundaryEvent.data : undefined;
      const boundaryOccurredAt = boundaryData?.timestamp ?? boundaryEvent?.timestamp;
      try {
        clearEventLogStatsCache(sessionId);
        // A rewritten transcript invalidates any bridge-native run notice from the removed turns.
        this.deps.sessionMetaStore?.clearTerminalOverlay(sessionId);
      } catch (error) {
        console.warn(`[sdk] [${sessionId.slice(0, 8)}] Failed to clear message stats after undo:`, error);
      }
      try {
        this.deps.sessionMetaStore?.replaceLastVisibleActivityAt(sessionId, lastVisibleActivityAt);
        const retainedReply = remainingReply.getLastReply();
        if (retainedReply) {
          this.deps.sessionMetaStore?.setLastReplyPreview(sessionId, formatReplyPreview(retainedReply));
        } else if (lastVisibleActivityAt) {
          this.deps.sessionMetaStore?.setLastReplyPreview(sessionId, "");
        } else {
          this.deps.sessionMetaStore?.clearLastReplyPreview(sessionId);
        }
        const lastAttentionAt = this.deps.sessionMetaStore?.getMeta(sessionId)?.lastAttentionAt;
        if (
          lastAttentionAt
          && (
            typeof boundaryOccurredAt !== "string"
            || lastAttentionAt >= boundaryOccurredAt
          )
        ) {
          this.deps.sessionMetaStore?.replaceLastAttentionAt(sessionId, undefined);
        }
      } catch (error) {
        console.warn(`[sdk] [${sessionId.slice(0, 8)}] Failed to refresh session activity after undo:`, error);
      }
      try {
        this.deps.sessionContextStore?.recordContextEvent(createSessionContextTruncationMarker({
          sessionId,
          provider: "copilot",
          providerSessionId: sessionId,
          eventId: boundaryEventId,
          eventsRemoved,
          candidateEventsToRemove: expectedEventsRemoved,
          reason: "user-undo",
        }));
      } catch (error) {
        console.warn(`[sdk] [${sessionId.slice(0, 8)}] Failed to record context truncation after undo:`, error);
      }
      try {
        this.deps.globalBus.emit({ type: "session:history-truncated", sessionId });
        this.deps.globalBus.emit({ type: "sessions:changed", sessionId });
      } catch (error) {
        console.warn(`[sdk] [${sessionId.slice(0, 8)}] Failed to publish history undo:`, error);
      }

      this.recordSpan("session.history.undo", Date.now() - startedAt, sessionId, {
        outcome: "truncated",
        eventId: boundaryEventId,
        eventsRemoved,
        expectedEventsRemoved,
      });
      console.log(
        `[sdk] [${sessionId.slice(0, 8)}] Undid chat history from ${boundaryEventId} (${eventsRemoved} event(s))`,
      );
      return {
        eventsRemoved,
        ...(lastVisibleActivityAt ? { lastVisibleActivityAt } : {}),
      };
    } catch (error) {
      this.recordSpan("session.history.undo", Date.now() - startedAt, sessionId, {
        outcome: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      this.endSessionHold(sessionId);
      this.sessionRunner.followRuntimeTurn(sessionId);
      this.flushPendingSessionEviction(sessionId);
    }
  }

  async createTaskSession(
    taskId: string,
    taskTitle: string,
    workItems: WorkItemRef[],
    notes: string,
    cwd?: string,
    scheduleContext?: ScheduleContext,
    options: {
      worker?: string;
      workerRequestId?: string;
      background?: boolean;
      model?: string;
      reasoningEffort?: string;
      contextTier?: CopilotContextTier;
      /** The user's launch choice: a playbook name, or NO_PLAYBOOK for the direct path. */
      playbook?: string;
      expectedSessionId?: string;
      onCreateStarting?: () => void;
    } = {},
  ): Promise<{ sessionId: string }> {
    if (options.worker !== undefined) {
      if (!this.deps.annex || options.expectedSessionId || this.shuttingDown) throw new Error("Start a listed worker chat.");
      const { worker, workerRequestId, ...params } = options;
      return this.deps.annex.create(worker, params.model, workerRequestId, (manager, id) =>
        manager.createTaskSession(taskId, taskTitle, workItems, notes, undefined, scheduleContext,
          { ...params, expectedSessionId: id, background: false }));
    }
    if (options.expectedSessionId !== undefined && !isCanonicalSessionId(options.expectedSessionId)) {
      throw new Error("expectedSessionId must be a canonical session ID");
    }
    if (this.shuttingDown) {
      throw new Error("Session manager is shutting down");
    }
    const completeLifetime = this.beginExpectedSessionCreationLifetime(options.expectedSessionId);
    let backgroundOwnsLifetime = false;
    try {
      const client = this.getBackend();

      // Look up the full task so the initial session context matches later resumes.
      const fullTask = this.deps.taskStore.getTask(taskId);

      const task = {
        id: taskId,
        title: taskTitle,
        kind: fullTask?.kind ?? "task",
        muted: fullTask?.muted ?? false,
        deferred: fullTask?.deferred ?? false,
        status: fullTask?.status ?? "active" as const,
        parentId: fullTask?.parentId,
        cwd: fullTask?.cwd ?? cwd,
        notes: notes || "",
        instructions: fullTask?.instructions ?? "",
        ...(fullTask?.playbook ? { playbook: fullTask.playbook } : {}),
        doneWhen: fullTask?.doneWhen,
        nextAction: fullTask?.nextAction,
        waitingOn: fullTask?.waitingOn,
        nextTouchAt: fullTask?.nextTouchAt,
        priority: 0,
        order: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        sessionIds: [] as string[],
        workItems,
        pullRequests: fullTask?.pullRequests ?? [],
      };

      const t0 = Date.now();
      const bridgeSessionId = options.expectedSessionId ?? (this.deps.bridgeToolsMcpServer ? createListedSessionId() : undefined);
      const modelMetadata = await this.loadModelMetadataForRuntime(client);
      const initialPlaybook = options.playbook
        ? { playbook: options.playbook, source: "user" as const }
        : scheduleContext?.playbook ? { playbook: scheduleContext.playbook, source: "schedule" as const } : undefined;
      const effectivePlaybook = resolveSessionPlaybook(initialPlaybook, fullTask?.playbook);
      // Only playbooks that compare runs (Watch, Sweep) read the previous run's report.
      const comparesRuns = !!effectivePlaybook && this.installedSkills().some((skill) =>
        skill.id === effectivePlaybook.playbook && skill.kind === "playbook" && skill.comparePrevious);
      const runScheduleContext = scheduleContext && comparesRuns
        && scheduleContext.previousSessionId && !scheduleContext.previousRunReport
        ? {
          ...scheduleContext,
          previousRunReport: await this.readPreviousRunReport(scheduleContext.previousSessionId),
        }
        : scheduleContext;
      const configVersion = bridgeSessionId ? this.getConfigVersion(bridgeSessionId) : undefined;
      const sessionConfig = this.buildSessionConfig({
        ...(bridgeSessionId ? { sessionId: bridgeSessionId } : {}),
        task,
        scheduleContext: runScheduleContext,
        ...(options.model ? { modelOverride: options.model } : {}),
        ...(options.reasoningEffort ? { reasoningEffortOverride: options.reasoningEffort } : {}),
        ...(options.contextTier ? { contextTierOverride: options.contextTier } : {}),
        ...(modelMetadata ? { modelMetadata } : {}),
      });
      const creationReservation = await this.beginSessionCreation(sessionConfig);
      const creation = this.finishSessionCreation({
        client,
        ...(bridgeSessionId ? { expectedSessionId: bridgeSessionId } : {}),
        sessionConfig,
        creationReservation,
        startedAt: t0,
        spanName: "session.createTask",
        spanMetadata: { taskId },
        logMessage: (sessionId, duration) =>
          `[sdk] Created task session ${sessionId} for "${taskTitle}" (${duration}ms)`,
        cleanupLabel: "task session",
        launchContext: { scheduleContext: runScheduleContext },
        ...(initialPlaybook ? { playbook: initialPlaybook } : {}),
        ...(configVersion !== undefined ? { configVersion } : {}),
        onCreateStarting: options.onCreateStarting,
      });
      if (bridgeSessionId && (options.background || options.expectedSessionId)) {
        this.trackPendingSessionCreation(bridgeSessionId, creation, options.background === true);
      }
      if (bridgeSessionId && options.background) {
        backgroundOwnsLifetime = true;
        void creation.then(completeLifetime, completeLifetime);
        return { sessionId: bridgeSessionId };
      }
      const session = await creation;
      return { sessionId: session.sessionId };
    } finally {
      if (!backgroundOwnsLifetime) completeLifetime();
    }
  }

  /** `expected` is the run that was asked to stop; a run started since is never ended by this. */
  private completeSessionAbortLocally(sessionId: string, content: string, expected?: SessionRunController): void {
    const bus = this.deps.eventBusRegistry.getBus(sessionId);
    const assistantSourceEventId = bus?.getLastAssistantSegment()?.sourceEventId;
    const runController = expected ?? this.activeRunControllers.get(sessionId);
    if (runController) {
      runController.completeAborted(content, {
        ...(assistantSourceEventId ? { assistantSourceEventId } : {}),
      });
      return;
    }
    this.cancelPendingInteractions(sessionId);
    bus?.emit({
      type: "aborted",
      content,
      ...(assistantSourceEventId ? { assistantSourceEventId } : {}),
    });
    this.setSessionRunState(sessionId, "idle");
    this.flushPendingSessionEviction(sessionId);
  }

  private readonly pendingStops = new WeakMap<AgentSession, Promise<unknown>>();

  /** Chats whose cut-off run waits for a replacement backend. */
  getPendingBackendResumeIds(): string[] {
    return [...this.pendingBackendAutoResumes];
  }

  /** Withdraws every way the chat's cut-off run could resume; true when a resume was waiting. */
  cancelRunRecovery(sessionId: string): boolean {
    const run = this.activeRunControllers.get(sessionId);
    if (run) this.stoppedRuns.add(run);
    this.shutdownInterruptedSessions.delete(sessionId);
    const pending = this.pendingBackendAutoResumes.delete(sessionId);
    const { deferredPromptStore, globalBus, interruptedRunStore } = this.deps;
    try {
      const cancelled = deferredPromptStore
        ? cancelScheduledRestartResume({ deferredPromptStore, globalBus }, sessionId, { includeRunning: true })
        : 0;
      interruptedRunStore?.clear(sessionId);
      return pending || cancelled > 0;
    } catch (error) {
      console.error(`[restart-resume] [${sessionId.slice(0, 8)}] Could not withdraw the resume:`, error);
      return pending;
    }
  }

  // Bounded so a hung SDK abort never blocks teardown or an HTTP request.
  async abortSession(
    sessionId: string,
    deadline: Deadline = createDeadline(ABORT_REQUEST_TIMEOUT_MS),
    /** `forShutdown`: the service is stopping, not the user, so the run may resume on boot. */
    options: { forShutdown?: boolean } = {},
  ): Promise<boolean> {
    const withdrawn = !options.forShutdown && this.cancelRunRecovery(sessionId);
    if (!this.shuttingDown) this.deps.deferredPromptStore?.cancelPendingPeers(sessionId);
    this.sessionRunner.cancelCustomAutopilot(sessionId);
    if (this.sessionRunner.cancelProviderRetry(sessionId)) return true;
    if (!this.runStateController.hasSessionRun(sessionId)) return withdrawn;

    const runController = this.activeRunControllers.get(sessionId);
    const bus = this.deps.eventBusRegistry.getBus(sessionId);
    const getAbortContent = () => {
      const terminal = bus?.getTerminalState();
      return terminal?.finalContent
        ?? bus?.getLastAssistantSegment()?.content
        ?? bus?.getStreamingContent()
        ?? "";
    };
    const getAbortAssistantSourceEventId = () => bus?.getLastAssistantSegment()?.sourceEventId;
    if (!runController) {
      console.warn(`[sdk] [${sessionId.slice(0, 8)}] 🛑 Missing run controller during abort — resolving locally`);
      this.completeSessionAbortLocally(sessionId, getAbortContent());
      return true;
    }

    // Nothing reached the runtime: the pre-send check stops the prompt and the chat is free now.
    if (runController.isBeforeSend()) {
      console.log(`[sdk] [${sessionId.slice(0, 8)}] 🛑 Stopped before the prompt was sent`);
      const assistantSourceEventId = getAbortAssistantSourceEventId();
      runController.completeAborted(getAbortContent(), {
        ...(assistantSourceEventId ? { assistantSourceEventId } : {}),
      });
      return true;
    }

    const session = this.sessionObjects.get(sessionId);
    if (!session) {
      console.warn(`[sdk] [${sessionId.slice(0, 8)}] 🛑 No session object during abort — resolving locally`);
      const assistantSourceEventId = getAbortAssistantSourceEventId();
      runController.completeAborted(getAbortContent(), {
        ...(assistantSourceEventId ? { assistantSourceEventId } : {}),
      });
      return true;
    }

    const sid = sessionId.slice(0, 8);
    console.log(`[sdk] [${sid}] 🛑 Aborting session...`);
    try {
      const abortResult = await settleByDeadline(() => {
        const pending = this.pendingStops.get(session);
        if (pending) return pending;
        const stop = session.abort().finally(() => {
          this.pendingStops.delete(session);
          // Idle can arrive before Stop settles. Let blocked handoffs retry on the free handle.
          if (!this.shuttingDown && !this.isSessionBusy(sessionId)) {
            this.deps.globalBus.emit({ type: "sessions:changed", sessionId });
          }
        });
        this.pendingStops.set(session, stop);
        return stop;
      }, deadline);
      if (abortResult.status === "timed-out") {
        if (this.deps.remote) throw new Error("Worker did not confirm Stop. Check the device.");
        console.error(`[sdk] [${sid}] 🛑 Abort timed out; resolving locally and probing the backend channel`);
        this.completeSessionAbortLocally(sessionId, getAbortContent(), runController);
        if (!this.shuttingDown) void this.probeBackendHealth("abort-timeout");
        return true;
      }
      if (abortResult.status === "rejected") throw abortResult.error;
      console.log(`[sdk] [${sid}] 🛑 Abort sent`);
      const confirmationDeadline = capDeadline(
        deadline,
        Math.min(ABORT_CONFIRMATION_TIMEOUT_MS, remainingMs(deadline)),
      );
      const confirmation = await settleByDeadline(
        () => runController.awaitAbortConfirmation(
          Math.max(1, remainingMs(confirmationDeadline)),
          getAbortContent,
          getAbortAssistantSourceEventId,
        ),
        confirmationDeadline,
      );
      if (confirmation.status !== "fulfilled") {
        this.completeSessionAbortLocally(sessionId, getAbortContent(), runController);
      }
    } catch (err) {
      console.error(`[sdk] [${sid}] 🛑 Abort failed:`, err);
      if (this.deps.remote) throw err;
      this.completeSessionAbortLocally(sessionId, getAbortContent(), runController);
      if (!this.shuttingDown && isTransientBackendError(err)) void this.probeBackendHealth("abort-failed");
    }
    return true;
  }

  /** Non-image attachments go to the agent as file paths; images stay inline blobs. */
  private persistAndRouteAttachments(
    sessionId: string,
    attachments?: StartWorkAttachment[],
  ): RoutedSdkAttachment[] | undefined {
    return persistAndRouteSessionAttachments(sessionId, attachments, {
      copilotHome: this.deps.remote?.uploads ?? this.deps.copilotHome,
      logger: console,
    });
  }

  /** Generate a unique filename in dir, appending (1), (2) etc. if needed */
  private deduplicateFilename(dir: string, name: string): string {
    return deduplicateAttachmentFilename(dir, name);
  }

  // Fire and forget — starts work and emits events to the session's EventBus
  startWork(sessionId: string, prompt: string, attachments?: StartWorkAttachment[], options?: StartWorkOptions): void {
    if (this.deletingSessions.has(sessionId)) {
      throw new Error("Session is being deleted");
    }
    this.sessionRunner.startWork(sessionId, prompt, attachments, this.withTurnDefaults(sessionId, options));
    this.noteUserPrompt(sessionId, options);
  }

  /** Fills in what the profile wants for a turn that didn't say (Helm: effort for typed turns). */
  private withTurnDefaults(sessionId: string, options?: StartWorkOptions): StartWorkOptions | undefined {
    // A timed-out Stop can still reach this handle, even after local confirmation.
    const handle = this.sessionObjects.get(sessionId);
    if (handle && this.pendingStops.has(handle)) throw new Error("Stop is still pending. Try again shortly.");
    if (options?.reasoningEffort) return options;
    const reasoningEffort = this.deps.resolveSessionProfile?.(sessionId)?.defaultTurnReasoningEffort?.();
    return reasoningEffort ? { ...options, reasoningEffort } : options;
  }

  /** Last effort applied per live session, so an unchanged one costs no RPC. */
  private readonly appliedTurnEfforts = new WeakMap<AgentSession, string>();

  /** Runs just before send, the one point all routes share; never fails the turn. */
  private async applyTurnReasoningEffort(sessionId: string, session: AgentSession, requested: string): Promise<void> {
    if (this.appliedTurnEfforts.get(session) === requested) return;
    const startedAt = Date.now();
    const sid = sessionId.slice(0, 8);
    try {
      const current = await session.getCurrentModel();
      const model = current?.modelId;
      if (!model) return;
      const modelMetadata = this.modelMetadata ?? (this.backend ? await this.loadModelMetadataForRuntime(this.backend) : undefined);
      const supported = modelMetadata?.find((candidate) => candidate.id === model)?.supportedReasoningEfforts;
      const reasoningEffort = resolveSupportedReasoningEffort(requested, supported);
      if (!reasoningEffort) return;
      if (reasoningEffort !== current.reasoningEffort) {
        await session.setReasoningEffort(reasoningEffort);
        const contextTier = normalizeCopilotContextTier(current.contextTier);
        this.persistSessionModelState(sessionId, {
          model,
          reasoningEffort,
          ...(contextTier ? { contextTier } : {}),
        });
        const duration = Date.now() - startedAt;
        console.log(`[sdk] [${sid}] Turn effort ${current.reasoningEffort ?? "default"} -> ${reasoningEffort} (${duration}ms)`);
        this.recordSpan("session.turn.reasoningEffort", duration, sessionId, {
          from: current.reasoningEffort,
          to: reasoningEffort,
          ...(reasoningEffort !== requested ? { requested } : {}),
        });
      }
      this.appliedTurnEfforts.set(session, requested);
    } catch (error) {
      console.warn(`[sdk] [${sid}] Could not set turn effort ${requested}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private noteUserPrompt(sessionId: string, options?: StartWorkOptions): void {
    if (!options?.origin && (options?.peer || options?.promptSource)) return;
    try {
      if (options?.origin) this.deps.unattendedRunStore?.noteTurn(sessionId, options.origin);
      else if (options?.attentionMode !== "quiet") this.deps.unattendedRunStore?.clear(sessionId);
    } catch (error) {
      console.warn(`[sdk] [${sessionId.slice(0, 8)}] Could not record unattended work:`, error instanceof Error ? error.message : error);
    }
    if (options?.origin || options?.attentionMode === "quiet") return;
    try {
      this.deps.onUserPrompt?.(sessionId);
    } catch (error) {
      console.warn(`[sdk] [${sessionId.slice(0, 8)}] onUserPrompt failed:`, error);
    }
  }

  tryAcquireDeferWorker(): TriggerWorkerLease | undefined {
    return this.triggerWorker.tryAcquire();
  }

  /** Undefined when a context is free; probes the smallest session and reserves nothing. */
  getSessionCapacityWait(sessionId?: string): string | undefined {
    if (sessionId && this.sessionObjects.has(sessionId)) return undefined;
    try {
      this.assertSessionCapacityAvailable({ localMcpInstances: 0, capacityUnits: 1 });
      return undefined;
    } catch (error) {
      if (error instanceof SessionCapacityError) return error.message;
      throw error;
    }
  }

  async startWorkAndWaitForDelivery(
    sessionId: string,
    prompt: string,
    attachments?: StartWorkAttachment[],
    options?: StartWorkOptions,
  ): Promise<void> {
    if (this.deletingSessions.has(sessionId)) {
      throw new Error("Session is being deleted");
    }
    await this.sessionRunner.startWorkAndWaitForDelivery(sessionId, prompt, attachments, this.withTurnDefaults(sessionId, options));
    this.noteUserPrompt(sessionId, options);
  }

  hasPersistedPeerMessage(sessionId: string, peer: PeerDelivery): Promise<boolean> {
    return hasRecordedPeerMessage(this.getSessionEventsPath(sessionId), peer);
  }

  private readonly peerRuntimePrefix = randomUUID();

  ownsPeerRuntime(runtime: string): boolean {
    const matches = (generation: number) => `${this.peerRuntimePrefix}:${generation}` === runtime;
    return matches(this.backendGeneration) || [...this.drainingBackends.values()].some((drain) => matches(drain.generation));
  }

  /** Lease the real sender, including its normal tools and hooks if it needs resuming. */
  private async dispatchPeerMessage(target: AgentSession, dispatch: PeerDispatch, claimSend: () => void): Promise<void> {
    const store = this.deps.deferredPromptStore;
    if (!store) throw new Error("Peer delivery requires a durable outbox");
    const message = encodePeerMessage(dispatch.peer, dispatch.content);
    if (this.deps.remote) {
      claimSend();
      store.beginPeerSend(target.sessionId, dispatch, `${this.peerRuntimePrefix}:${this.backendGeneration}`);
      await target.send({ prompt: message, source: "automation-annex-peer" });
      return;
    }
    const senderId = dispatch.peer.sender.sessionId;
    if (!this.isSessionStatePathSegment(senderId) || senderId === target.sessionId || this.deletingSessions.has(senderId)) {
      throw new Error("Peer delivery needs an existing, distinct sender");
    }
    const run = this.activeRunControllers.get(target.sessionId);
    const isCancelled = () => !run || run.isCompleted() || this.deletingSessions.has(senderId);
    await this.awaitPendingSessionCreation(senderId);
    await this.warmSessionPromises.get(senderId);
    if (isCancelled()) throw new Error("Peer delivery was cancelled before sender admission");
    const backend = this.getBackend();
    await this.withSessionResumeLifecycle({
      backend, sessionId: senderId, reuseCachedSession: true, purpose: "send", isCancelled,
      buildSessionConfig: () => this.buildSessionConfig({ sessionId: senderId, task: this.findLinkedTask(senderId), forResume: true }),
      cancellationMessage: "Peer sender resume cancelled before admission",
      timeoutMessage: "Peer sender resume timed out after 60s",
    }, (sender) => {
      if (isCancelled()) throw new Error("Peer delivery was cancelled while resuming the sender");
      if (sender.sessionId !== senderId || !sender.sendPeerMessage) throw new Error("Native peer delivery is unavailable");
      let retained: string | undefined;
      return sender.sendPeerMessage(target, message, () => {
        if (this.getBackend() !== backend || this.sessionObjects.get(senderId) !== sender
          || this.deletingSessions.has(senderId) || this.deletingSessions.has(target.sessionId)) throw new Error("Peer session is no longer ready");
        claimSend();
        retained = store.beginPeerSend(target.sessionId, dispatch, `${this.peerRuntimePrefix}:${this.backendGeneration}`);
      }).catch((error: unknown) => {
        if (retained && error instanceof PeerRejectedError) {
          store.fail(retained, error.message, { claimToken: dispatch.claim?.token });
        }
        throw error;
      });
    });
  }

  private persistAttachments(sessionId: string, attachments: StartWorkAttachment[] | undefined) {
    return persistSessionAttachments(sessionId, attachments, {
      copilotHome: this.deps.remote?.uploads ?? this.deps.copilotHome,
      logger: console,
    });
  }

  /** Saves a queued message's files with the chat, for its turn to pick up later. */
  saveAttachments(sessionId: string, attachments: StartWorkAttachment[]): SavedSessionAttachment[] {
    return this.persistAttachments(sessionId, attachments).saved;
  }

  async hasPersistedUserMessage(sessionId: string, prompt: string): Promise<boolean> {
    const messages = await readRecentUserMessages(
      resolveSessionEventsPath(this.getCopilotHome(), sessionId),
      100,
    );
    return messages.includes(prompt);
  }

  async steerSession(
    sessionId: string,
    prompt: string,
    attachments?: StartWorkAttachment[],
    clientMessageId?: string,
    options: SteerSessionOptions = {},
  ): Promise<void> {
    // Only the questions open when the message was sent.
    const sender = options.peer?.sender ?? options.sender;
    const open = sender ? this.busPendingInteractionIndex(sessionId) : undefined;
    const openQuestions = open && {
      pendingUserInputs: [...open.pendingUserInputs],
      pendingElicitations: [...open.pendingElicitations],
      // A command waiting for a password keeps waiting; only the user answers it.
      pendingShellAuths: [],
    };
    await this.sessionRunner.steerSession(sessionId, prompt, attachments, clientMessageId, options);
    if (!options.peer) this.noteUserPrompt(sessionId, sender?.kind === "trigger" ? { origin: "defer" } : undefined);
    // After the send, so the runtime has the message when ask_user returns to the agent.
    if (openQuestions && sender) await this.setAsideOpenQuestions(sessionId, openQuestions, sender);
  }

  /** MCP forms are cancelled, never answered with invented input. Never rejects. */
  private async setAsideOpenQuestions(
    sessionId: string,
    open: PendingInteractionSnapshot,
    sender: MessageSender,
  ): Promise<void> {
    if (open.pendingUserInputs.length === 0 && open.pendingElicitations.length === 0) return;
    const session = this.sessionObjects.get(sessionId);
    const bus = this.deps.eventBusRegistry.getBus(sessionId);
    if (!session || !bus || bus.complete) return;
    const timestamp = new Date().toISOString();
    const notice = setAsideQuestionAnswer(sender);
    const skip = async (
      kind: "user_input" | "elicitation",
      requestId: string,
      respond: () => Promise<boolean>,
      settle: (answered: boolean) => void,
    ): Promise<void> => {
      const startedAt = Date.now();
      try {
        const answered = await this.runPendingInteractionOperation("Skipping a question", respond);
        settle(answered);
        this.recordSpan("session.pending_interaction.auto_answer", Date.now() - startedAt, sessionId, {
          kind,
          action: "skip",
          answered,
          waitedMs: 0,
          reason: sender.kind === "user" ? "skipped" : "set_aside",
        });
      } catch (error) {
        console.warn(
          `[sdk] [${sessionId.slice(0, 8)}] Could not skip ${kind} ${requestId} for a sent message:`,
          error instanceof Error ? error.message : error,
        );
      }
    };

    await Promise.all([
      ...open.pendingUserInputs.map((request) => {
        const response = { answer: notice, wasFreeform: true };
        return skip(
          "user_input",
          request.requestId,
          () => session.respondToUserInput(request.requestId, response),
          (answered) => answered
            ? bus.emitUserInputAnswered(request.requestId, response, timestamp)
            : bus.emitUserInputCanceled(request.requestId, { reason: "answered_elsewhere", timestamp }),
        );
      }),
      ...open.pendingElicitations.map((request) => {
        const response: AgentElicitationResponse = formAnswer(
          request.requestedSchema?.properties, request.elicitationSource, notice,
        ) ?? CANCELED_ELICITATION_RESPONSE;
        return skip(
          "elicitation",
          request.requestId,
          () => session.tryRespondToElicitation(request.requestId, response),
          (answered) => answered && response.action === "accept"
            ? bus.emitElicitationResolved(request.requestId, "accept", timestamp)
            : bus.emitElicitationCanceled(request.requestId, {
                reason: answered ? "superseded" : "answered_elsewhere",
                timestamp,
              }),
        );
      }),
    ]);
    void this.reconcilePendingInteractionCounts(sessionId, session);
  }

  /** @internal Test seam — delegates to the SessionRunner. */
  _doWork(
    sessionId: string,
    prompt: string,
    bus: SessionEventBus,
    runController?: SessionRunController,
    attachments?: StartWorkAttachment[],
    options?: StartWorkOptions,
  ): Promise<void> {
    return this.sessionRunner.doWork(sessionId, prompt, bus, runController, attachments, options);
  }

  /** Reads messages from events.jsonl without an SDK resume, for the fast-load path. */
  async readMessagesFromDisk(
    sessionId: string,
    opts?: { limit?: number; before?: number },
  ): Promise<ReadMessagesFromDiskResult> {
    const result = await readMessagesFromDiskWithDeps({
      copilotHome: this.deps.copilotHome,
      sessionMetaStore: this.deps.sessionMetaStore,
      eventBusRegistry: this.deps.eventBusRegistry,
      resolveEffectiveSessionCwdFromWorkspaceYaml: (sessionId, content) =>
        this.workspaceController.resolveEffectiveSessionCwdFromWorkspaceYaml(sessionId, content),
      recordSpan: (name, duration, sessionId, metadata) => this.recordSpan(name, duration, sessionId, metadata),
      persistLastVisibleActivityAt: (sessionId, lastVisibleActivityAt) =>
        this.persistLastVisibleActivityAt(sessionId, lastVisibleActivityAt),
    }, sessionId, opts);
    // The log cannot say an agent stopped when its process died or its run was cut short.
    const agents = settleTranscriptAgents(result.agents, this.agentRegistry.getSnapshot(sessionId));
    return agents === result.agents ? result : { ...result, agents };
  }

  waitForSessionWatchdogIdle(sessionId: string): Promise<void> {
    return this.sessionRunner.waitForWatchdogIdle(sessionId);
  }

  /** Resumes the session in the background; resolves once it is ready. */
  async warmSession(sessionId: string, options: SessionWarmOptions = {}): Promise<void> {
    if (this.deletingSessions.has(sessionId)) {
      throw new Error("Session is being deleted");
    }
    await this.awaitPendingSessionCreation(sessionId);
    if (this.deletingSessions.has(sessionId)) {
      throw new Error("Session is being deleted");
    }
    const client = this.getBackend();
    if (this.sessionObjects.has(sessionId)) {
      this.recordSpan("session.warm.alreadyCached", 0, sessionId);
      return;
    }

    const existingWarm = this.warmSessionPromises.get(sessionId);
    if (existingWarm) {
      const tWait = Date.now();
      await existingWarm;
      this.recordSpan("session.warm.coalesced", Date.now() - tWait, sessionId);
      return;
    }

    const skipReason = this.sessionHolds.get(sessionId)
      ?? (
        this.isSessionResuming(sessionId)
          ? "resuming"
          : this.runStateController.isSessionBusy(sessionId)
            ? "running"
            : undefined
      );
    if (skipReason) {
      this.recordSpan("session.warm.skipped", 0, sessionId, { reason: skipReason });
      return;
    }

    const sid = sessionId.slice(0, 8);
    const t0 = Date.now();
    console.log(`[sdk] [${sid}] Warming session...`);

    const suppressResumeEvent = options.source === "chat-open"
      && this.suppressPassiveResumeEvents
      && client.id === "copilot";
    const buildWarmConfig = () => {
      const cfg = this.buildSessionConfig({
        sessionId,
        task: this.findLinkedTask(sessionId),
        forResume: true,
      });
      if (suppressResumeEvent) cfg.suppressResumeEvent = true;
      return cfg;
    };

    const warmPromise = this.withSessionResumeLifecycle({
      backend: client,
      sessionId,
      buildSessionConfig: buildWarmConfig,
      cancellationMessage: "Session warmup cancelled before admission",
      timeoutMessage: "warmSession timed out after 60s",
      purpose: "warmup",
    }, () => {
      this.deps.globalBus.emit({ type: "sessions:changed", sessionId });

      const duration = Date.now() - t0;
      const metadata = { source: options.source ?? "lifecycle", resumeEventSuppressed: suppressResumeEvent };
      this.recordSpan("session.warm.coldResume", duration, sessionId, metadata);
      this.recordSpan("session.warm", duration, sessionId, metadata);
      console.log(`[sdk] [${sid}] Session warm (${duration}ms${suppressResumeEvent ? ", resume event suppressed" : ""})`);
    });
    this.warmSessionPromises.set(sessionId, warmPromise);
    try {
      await warmPromise;
    } finally {
      if (this.warmSessionPromises.get(sessionId) === warmPromise) {
        this.warmSessionPromises.delete(sessionId);
      }
    }
  }

  /** Check if a session object is cached and ready for interaction */
  isSessionWarm(sessionId: string): boolean {
    return this.sessionObjects.has(sessionId);
  }

  /** Sessions with an id handed out but creation unfinished; their folder may not exist yet. */
  listPendingSessionCreationIds(): string[] {
    return [...this.pendingSessionCreations.keys()];
  }

  isSessionCreatingOrDeleting(sessionId: string): boolean {
    return this.isSessionCreationPending(sessionId) || this.deletingSessions.has(sessionId);
  }

  /** Whether a session exists in memory, on disk, in Bridge stores, or on the backend. */
  async sessionExists(sessionId: string): Promise<boolean> {
    if (!sessionId || !this.isSessionStatePathSegment(sessionId)) return false;
    if (isAnnexSession(sessionId)) return Boolean(this.deps.annex?.chat(sessionId));
    if (
      this.isSessionCreationPending(sessionId)
      || await this.canAddressSession(sessionId)
      || existsSync(this.getSessionEventsPath(sessionId))
      || Boolean(this.deps.helmStore?.isHelmSession(sessionId))
      || Boolean(this.deps.taskStore.findTaskBySessionId(sessionId))
      || Boolean(this.deps.sessionMetaStore?.getMeta(sessionId))
    ) {
      return true;
    }
    if (this.backend && typeof this.backend.listSessions === "function") {
      try {
        const sessions = await this.backend.listSessions();
        if (sessions.some((session) => session.sessionId === sessionId)) return true;
      } catch { /* backend unavailable; rely on local state */ }
    }
    return false;
  }

  async getSessionCreationState(sessionId: string): Promise<"pending" | "present" | "absent"> {
    if (!isCanonicalSessionId(sessionId)) throw new Error("A canonical session ID is required");
    if (isAnnexSession(sessionId)) return this.deps.annex?.chat(sessionId) ? "present" : "absent";
    if (this.isSessionCreationPending(sessionId)) return "pending";
    if (this.sessionObjects.has(sessionId) || await this.hasKnownPersistedSession(sessionId)) return "present";
    const sessions = await this.getBackend().listSessions();
    return sessions.some((session) => session.sessionId === sessionId) ? "present" : "absent";
  }

  async deleteSession(sessionId: string): Promise<void> {
    if (this.deps.annex && isAnnexSession(sessionId)) return this.deps.annex.remove(sessionId);
    const client = this.getBackend();
    if (this.deletingSessions.has(sessionId)) {
      throw new Error("Session is already being deleted");
    }
    if (this.sessionHolds.has(sessionId) || this.isSessionBusy(sessionId)) {
      throw new Error("Cannot delete a busy session");
    }
    try {
      this.deletingSessions.add(sessionId);
      const pendingCreation = this.pendingSessionCreations.get(sessionId);
      if (pendingCreation) {
        await pendingCreation.catch(() => undefined);
      }
      const pendingWarm = this.warmSessionPromises.get(sessionId);
      if (pendingWarm) {
        await pendingWarm.catch(() => undefined);
      }
      if (this.sessionHolds.has(sessionId)) {
        throw new Error("Cannot delete a busy session");
      }
      let sdkDeleteError: unknown;
      this.pendingSessionEvictions.delete(sessionId);
      await this.evictCachedSession(sessionId);
      this.deps.eventBusRegistry.deleteBus(sessionId);
      this.agentRegistry.forget(sessionId);
      clearEventLogStatsCache(sessionId);
      try {
        await client.deleteSession(sessionId);
      } catch (err: unknown) {
        if (isMissingSessionError(err)) {
          console.log(`[sdk] Session ${sessionId} already gone, continuing cleanup`);
        } else {
          sdkDeleteError = err;
          console.warn(`[sdk] Delete session ${sessionId} failed before local cleanup:`, err);
        }
      }
      this.deps.sessionWorkspaceStore?.deleteWorkspace(sessionId);
      this.deliveredTurnContext.delete(sessionId);
      this.deliveredProfileContext.delete(sessionId);
      this.configVersions.delete(sessionId);
      this.pendingEvictionPromises.delete(sessionId);
      this.toolResetPending.delete(sessionId);
      this.clearPendingHandoffSummary(sessionId);
      this.deps.backgroundCommandStore?.forgetSession(sessionId);
      this.deps.chatMessageIdStore?.forgetSession(sessionId);
      this.deps.unsentMessageStore?.forgetSession(sessionId);

      // Remove the session-state directory from disk so listSessionsFromDisk() won't resurrect it
      const copilotHome = this.getCopilotHome();
      const sessionDir = join(copilotHome, "session-state", sessionId);
      try {
        await rm(sessionDir, { recursive: true, force: true });
      } catch (err) {
        console.warn(`[sdk] Failed to remove session dir ${sessionId}:`, err);
      }
      try {
        await deleteCliSessionStoreRows(copilotHome, sessionId);
      } catch (err) {
        console.warn(`[sdk] Failed to remove session ${sessionId} from CLI catalog:`, err);
        throw err;
      }
      // Local state is gone; still throw so callers clean up task links, defers and context rows.
      if (sdkDeleteError) throw new SessionBackendDeleteError(sessionId, sdkDeleteError);

      console.log(`[sdk] Deleted session ${sessionId}`);
    } finally {
      this.deletingSessions.delete(sessionId);
    }
  }

  async reloadSession(sessionId: string): Promise<McpServerStatus[]> {
    const client = this.getBackend();
    if (this.isSessionBusy(sessionId)) {
      throw new Error("Cannot reload a busy session");
    }

    const sid = sessionId.slice(0, 8);

    return this.withSessionResumeLifecycle({
      backend: client,
      sessionId,
      buildSessionConfig: () => this.buildSessionConfig({
        sessionId,
        task: this.findLinkedTask(sessionId),
        forResume: true,
      }),
      cancellationMessage: "Session reload cancelled before admission",
      timeoutMessage: "reloadSession timed out after 60s",
      purpose: "reload",
      reserveCachedSession: true,
      beforeResume: async () => {
        const cached = this.sessionObjects.get(sessionId);
        if (cached) await this.disposeSession(sessionId, cached, "reloading session");
        this.mcpStatus.delete(sessionId);
        console.log(`[sdk] [${sid}] Reloading session with fresh config...`);
      },
    }, () => this.getMcpStatus(sessionId));
  }

  getPendingHandoffSummary(sessionId: string): string | undefined {
    const inMemory = this.pendingHandoffSummaries.get(sessionId);
    if (inMemory) return inMemory;
    const persisted = this.deps.sessionMetaStore?.getPendingHandoffSummary?.(sessionId);
    if (persisted) this.pendingHandoffSummaries.set(sessionId, persisted);
    return persisted;
  }

  private setPendingHandoffSummary(sessionId: string, summary: string): void {
    this.pendingHandoffSummaries.set(sessionId, summary);
    try {
      this.deps.sessionMetaStore?.setPendingHandoffSummary?.(sessionId, summary);
    } catch (error) {
      console.warn(
        `[sdk] [${sessionId.slice(0, 8)}] Failed to persist pending handoff summary:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  private clearPendingHandoffSummary(sessionId: string, expectedSummary?: string): void {
    const current = this.pendingHandoffSummaries.get(sessionId)
      ?? this.deps.sessionMetaStore?.getPendingHandoffSummary?.(sessionId);
    if (expectedSummary !== undefined && current !== expectedSummary) return;
    this.pendingHandoffSummaries.delete(sessionId);
    try {
      this.deps.sessionMetaStore?.clearPendingHandoffSummary?.(sessionId);
    } catch (error) {
      console.warn(
        `[sdk] [${sessionId.slice(0, 8)}] Failed to clear pending handoff summary:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  /** Context hashes sent per chat; bump generation when a block may be lost (compact, undo). */
  private readonly deliveredTurnContext = new Map<string, { generation: number; hashes: Map<BridgeContextSectionName, string> }>();

  /** Sent with the message, not the system prompt, so the cached prompt prefix stays stable. */
  prepareTurnContext(sessionId: string): { block?: string; commit(): void } {
    const context = this.prepareBridgeContext(sessionId);
    const handoffSummary = this.getPendingHandoffSummary(sessionId);
    const handoffBlock = handoffSummary ? formatContextHandoffBlock(handoffSummary) : undefined;
    const store = this.deps.backgroundCommandStore;
    let stopped: ReturnType<NonNullable<typeof store>["listStopped"]> = [];
    if (store) {
      try {
        stopped = store.listStopped(sessionId);
      } catch (error) {
        console.warn(`[sdk] [${sessionId.slice(0, 8)}] Could not read stopped background commands:`, error);
      }
    }
    const notice = stopped.length > 0 ? buildStoppedCommandsNotice(stopped) : undefined;
    const blocks = [notice, handoffBlock, context.block].filter((part): part is string => !!part);
    if (blocks.length === 0) return context;
    return {
      block: blocks.join("\n\n"),
      commit: () => {
        context.commit();
        if (handoffSummary) {
          this.clearPendingHandoffSummary(sessionId, handoffSummary);
        }
        if (store && stopped.length > 0) {
          try {
            store.clearStopped(sessionId, stopped);
          } catch (error) {
            console.warn(`[sdk] [${sessionId.slice(0, 8)}] Could not clear delivered background-command notice:`, error);
          }
        }
      },
    };
  }

  /** The bridge_context block to put in front of this user message, if anything changed. */
  private prepareBridgeContext(sessionId: string): { block?: string; commit(): void } {
    const none = { commit: () => {} };
    // Helm's looks read the Bridge through their own tools.
    const profile = this.deps.resolveSessionProfile?.(sessionId);
    if (profile && !profile.usesPlaybooks) return this.prepareProfileContext(sessionId, profile);
    const task = this.findLinkedTask(sessionId) ?? null;
    const delivered = this.deliveredTurnContext.get(sessionId) ?? { generation: 0, hashes: emptyBridgeContextHashes() };
    this.deliveredTurnContext.set(sessionId, delivered);
    const { changed, block } = selectBridgeContext(this.deps, {
      isHelmChat: !!profile,
      task,
      pinnedPlaybook: this.deps.sessionPlaybookStore?.get(sessionId),
      delivered: delivered.hashes,
    });
    const generation = delivered.generation;
    const own: { block?: string; commit(): void } = block ? {
      block,
      commit: () => {
        const current = this.deliveredTurnContext.get(sessionId);
        if (!current || current.generation !== generation) return;
        for (const section of changed) current.hashes.set(section.name, section.hash);
      },
    } : none;
    if (!profile) return own;
    const conversation = this.prepareProfileContext(sessionId, profile);
    const blocks = [conversation.block, own.block].filter((part): part is string => !!part);
    return {
      ...(blocks.length > 0 ? { block: blocks.join("\n\n") } : {}),
      commit: () => {
        conversation.commit();
        own.commit();
      },
    };
  }

  /** The ledger generation at which each profiled chat last received its conversation context. */
  private readonly deliveredProfileContext = new Map<string, number>();

  private prepareProfileContext(sessionId: string, profile: SessionConfigProfile): { block?: string; commit(): void } {
    const none = { commit: () => {} };
    if (!profile.conversationContext) return none;
    const generation = this.deliveredTurnContext.get(sessionId)?.generation ?? 0;
    if (this.deliveredProfileContext.get(sessionId) === generation) return none;
    let block: string | undefined;
    try {
      block = profile.conversationContext(sessionId, { afterLoss: generation > 0 });
    } catch (error) {
      console.warn(`[sdk] [${sessionId.slice(0, 8)}] Could not build the conversation context:`, error);
      return none;
    }
    if (!block) return none;
    return {
      block,
      commit: () => {
        if ((this.deliveredTurnContext.get(sessionId)?.generation ?? 0) !== generation) return;
        this.deliveredProfileContext.set(sessionId, generation);
      },
    };
  }

  private installedSkills(): readonly SkillSummary[] {
    return this.deps.skillCatalog?.current() ?? [];
  }

  /** The conversation may lack the last block, so the next message resends everything. */
  resetTurnContext(sessionId: string): void {
    const current = this.deliveredTurnContext.get(sessionId);
    this.deliveredTurnContext.set(sessionId, { generation: (current?.generation ?? 0) + 1, hashes: emptyBridgeContextHashes() });
  }

  /** The chat's playbook and who chose it; undefined for Helm's looks, which have none. */
  getSessionPlaybook(sessionId: string): SessionPlaybookView | undefined {
    const profile = this.deps.resolveSessionProfile?.(sessionId);
    if (profile && !profile.usesPlaybooks) return undefined;
    const task = this.findLinkedTask(sessionId);
    const resolved = resolveSessionPlaybook(this.deps.sessionPlaybookStore?.get(sessionId), task?.playbook);
    return toSessionPlaybookView(resolved, (name) =>
      this.installedSkills().find((skill) => skill.kind === "playbook" && skill.id === name)?.label);
  }

  /** Sets or clears a chat's playbook; it reaches the agent next message, so the cache is kept. */
  async setSessionPlaybook(
    sessionId: string,
    playbook: string | null,
    source: Extract<PlaybookSource, "user" | "agent">,
  ): Promise<SessionPlaybookView> {
    const store = this.deps.sessionPlaybookStore;
    if (!store) throw new Error("Playbooks are not available");
    const profile = this.deps.resolveSessionProfile?.(sessionId);
    if (profile && !profile.usesPlaybooks) {
      throw new Error("This chat does not use playbooks");
    }
    if (playbook !== null && playbook !== NO_PLAYBOOK) {
      const catalog = this.deps.skillCatalog;
      if (catalog && !catalog.scannedAt && catalog.current().length === 0) await catalog.refresh();
      if (!this.installedSkills().some((skill) => skill.kind === "playbook" && skill.id === playbook)) {
        throw new Error(`Playbook "${playbook}" is not installed`);
      }
    }
    // Creation stores the launch playbook; wait so this choice is not overwritten.
    const pendingCreation = this.pendingSessionCreations.get(sessionId);
    if (pendingCreation) {
      try {
        await pendingCreation;
      } catch {
        throw new Error("Session not found: its creation failed");
      }
    }
    const known = this.sessionObjects.has(sessionId)
      || await stat(this.getSessionStateDir(sessionId)).then(() => true, () => false);
    if (!known) throw new Error("Session not found");
    if (playbook === null) store.clear(sessionId);
    else store.set(sessionId, playbook, source);
    const view = this.getSessionPlaybook(sessionId) ?? {};
    this.deps.globalBus?.emit({ type: "session:playbook", sessionId, playbook: view });
    return view;
  }

  /** A finished scheduled run's report: its last main-agent reply without tool requests. */
  async readPreviousRunReport(sessionId: string): Promise<PreviousRunReport | undefined> {
    if (this.isSessionBusy(sessionId) || this.pendingSessionCreations.has(sessionId)) return { status: "running" };
    const isMainReply = (event: unknown): event is { type: string; timestamp?: string; data: { content: string } } => {
      if (!isRecord(event) || event.type !== "assistant.message" || event.agentId) return false;
      const data = event.data;
      return isRecord(data)
        && !data.parentToolCallId
        && (!Array.isArray(data.toolRequests) || data.toolRequests.length === 0)
        && typeof data.content === "string"
        && data.content.trim() !== "";
    };
    const isMainTurnEnd = (event: unknown) => isRecord(event) && event.type === "assistant.turn_end" && !event.agentId;
    let events: unknown[];
    try {
      events = (await readSessionEventsTail(this.getSessionEventsPath(sessionId), {
        maxBytes: 4 * 1024 * 1024,
        hasEnough: (tail) => tail.some(isMainReply),
      })).events;
    } catch (error) {
      if (isRecord(error) && error.code === "ENOENT") return undefined;
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[scheduler] Could not read the previous run report from ${sessionId.slice(0, 8)}: ${reason}`);
      return { status: "unavailable", reason };
    }
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (!isMainReply(event)) continue;
      if (!events.slice(index + 1).some(isMainTurnEnd)) return { status: "running" };
      return {
        status: "completed",
        content: event.data.content,
        ...(typeof event.timestamp === "string" ? { completedAt: event.timestamp } : {}),
      };
    }
    return undefined;
  }

  isSessionBusy(sessionId: string): boolean {
    return this.sessionHolds.has(sessionId)
      || this.isSessionResuming(sessionId)
      || this.runStateController.isSessionBusy(sessionId);
  }

  /** Busy but about to free up: a message can't steer or start now, but can start soon. */
  isSessionSettling(sessionId: string): boolean {
    if (!this.isSessionBusy(sessionId) || this.sessionHolds.has(sessionId)) return false;
    if (this.runStateController.getSessionRunState(sessionId) === "stalled") return false;
    const run = this.activeRunControllers.get(sessionId);
    if (run) return run.isCompleted();
    return !this.runStateController.isSessionBusy(sessionId);
  }

  /** Waits out `isSessionSettling`; true means settled, not free (a new run may have started). */
  async waitWhileSessionSettles(sessionId: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.isSessionSettling(sessionId)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await new Promise<void>((resolve) => {
        const waiters = this.sessionReleaseWaiters.get(sessionId) ?? new Set<() => void>();
        const done = () => {
          clearTimeout(timer);
          waiters.delete(done);
          if (waiters.size === 0 && this.sessionReleaseWaiters.get(sessionId) === waiters) {
            this.sessionReleaseWaiters.delete(sessionId);
          }
          resolve();
        };
        const timer = setTimeout(done, remaining);
        waiters.add(done);
        this.sessionReleaseWaiters.set(sessionId, waiters);
      });
    }
    return true;
  }

  /** Loops until the session is genuinely idle across back-to-back turns, holds, and resumes. */
  private async waitForSessionIdle(sessionId: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const maxWaitIterations = 32;
    for (let iteration = 0; iteration < maxWaitIterations; iteration += 1) {
      if (this.shuttingDown || this.deletingSessions.has(sessionId)) return false;
      const controller = this.activeRunControllers.get(sessionId);
      if (controller) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            controller.completion,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, remaining);
              timer.unref?.();
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
        continue;
      }
      if (!this.isSessionBusy(sessionId)) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await new Promise<void>((resolve) => {
        const waiters = this.sessionReleaseWaiters.get(sessionId) ?? new Set<() => void>();
        const done = () => {
          clearTimeout(timer);
          waiters.delete(done);
          if (waiters.size === 0 && this.sessionReleaseWaiters.get(sessionId) === waiters) {
            this.sessionReleaseWaiters.delete(sessionId);
          }
          resolve();
        };
        const timer = setTimeout(done, remaining);
        timer.unref?.();
        waiters.add(done);
        this.sessionReleaseWaiters.set(sessionId, waiters);
      });
    }
    return !this.isSessionBusy(sessionId);
  }

  private notifySessionReleased(sessionId: string): void {
    const waiters = this.sessionReleaseWaiters.get(sessionId);
    if (!waiters) return;
    for (const wake of [...waiters]) wake();
  }

  isRunAwaitingPrompt(sessionId: string): boolean {
    return this.hasRunInFlight(sessionId) && this.sessionRuns.get(sessionId)?.promptAccepted !== true;
  }

  /** Whether a run is in flight; loading and Bridge's own holds do not count. */
  hasRunInFlight(sessionId: string): boolean {
    return this.runStateController.isSessionBusy(sessionId);
  }

  /** User-visible agent work state; passive lifecycle work such as warmup is excluded. */
  getSessionRunState(sessionId: string): SessionRunState {
    if (this.sessionHolds.has(sessionId)) return "busy";
    return this.runStateController.getSessionRunState(sessionId);
  }

  /** Why Bridge holds the session outside a run (session-holds.ts); undefined when not held. */
  getSessionHold(sessionId: string): SessionHoldReason | undefined {
    return this.sessionHolds.get(sessionId);
  }

  getSessionHoldStartedAt(sessionId: string): string | undefined {
    return this.sessionHolds.getStartedAt(sessionId);
  }

  subscribeSessionHold(sessionId: string, listener: () => void): () => void {
    return this.sessionHolds.subscribe(sessionId, listener);
  }

  private startSessionHold(sessionId: string, reason: SessionHoldReason): void {
    this.sessionHolds.start(sessionId, reason);
    this.deps.globalBus.emit({
      type: "session:hold",
      sessionId,
      hold: reason,
      intent: SESSION_HOLD_INTENT[reason],
    });
  }

  /** `resume` runs first, so a stream waiting on the hold finds the holder's turn, not an end. */
  private endSessionHold(sessionId: string, resume?: () => void): void {
    const ended = this.sessionHolds.end(sessionId);
    try {
      resume?.();
    } finally {
      if (ended) {
        this.sessionHolds.notify(sessionId);
        this.notifySessionReleased(sessionId);
        this.deps.globalBus.emit({
          type: "session:hold",
          sessionId,
          hold: null,
          runState: this.getSessionRunState(sessionId),
        });
      }
    }
  }

  isSessionStalled(sessionId: string): boolean {
    return this.runStateController.isSessionStalled(sessionId);
  }

  /** Applies an Autopilot policy to a working run. */
  applyCustomAutopilot(sessionId: string, runId: string, mode: CustomAutopilot): void | Promise<void> {
    return this.sessionRunner.applyCustomAutopilot(sessionId, runId, mode);
  }

  /** While working, a Bridge-owned mode takes precedence over the underlying CLI mode. */
  getSessionAgentMode(sessionId: string): SendMode | undefined {
    const bus = this.deps.eventBusRegistry.getBus(sessionId);
    if (bus && !bus.complete) return bus.getRunMode() ?? this.sessionRunner.getSessionAgentMode(sessionId);
    return this.sessionRunner.getSessionAgentMode(sessionId);
  }

  /** Counts for the session-list DTO, with a `source` so stale data never passes as live. */
  getBackgroundAgentsSummary(sessionId: string): BackgroundAgentsSummary {
    return this.agentRegistry.getSummary(sessionId);
  }

  /** Asks the runtime whether it will start a turn by itself (a running or unheard agent). */
  getRuntimeWake(sessionId: string): Promise<RuntimeAnswer> {
    return this.sessionRunner.getRuntimeWake(sessionId);
  }

  /** Cached only, no SDK/process/disk reads; an unchecked or unloaded chat reports no work. */
  getSessionContinuationState(sessionId: string): {
    runningAgentCount: number;
    runningCommandCount: number;
    held: boolean;
  } {
    const loaded = this.sessionObjects.has(sessionId);
    return {
      runningAgentCount: loaded ? this.agentRegistry.getSummary(sessionId).running : 0,
      runningCommandCount: loaded ? this.agentRegistry.getRunningCommands(sessionId).length : 0,
      held: this.sessionHolds.has(sessionId) || this.isSessionResuming(sessionId)
        || this.pendingSessionCreations.has(sessionId) || this.agentRegistry.hasProtectedCommand(sessionId),
    };
  }

  getRuntimeActivity(): {
    sessions: {
      active: number;
      stalled: number;
      waitingForUserInput: number;
    };
    agents: BackgroundAgentsAggregate;
    capacity: SessionCapacityRuntimeStatus;
  } {
    const activeSessionIds = this.getActiveSessions();
    return {
      sessions: {
        active: activeSessionIds.length,
        stalled: activeSessionIds.filter((sessionId) => this.isSessionStalled(sessionId)).length,
        waitingForUserInput: activeSessionIds.filter(
          (sessionId) => this.getPendingUserInputCount(sessionId) > 0,
        ).length,
      },
      agents: this.agentRegistry.getAggregate(),
      capacity: this.getSessionCapacityRuntimeStatus(),
    };
  }

  async getExternalSessionUse(sessionIds: readonly string[]): Promise<ExternalSessionUseSnapshot> {
    const checkedAt = new Date().toISOString();
    // The CLI sees our draining runtimes as external processes.
    const uniqueSessionIds = [...new Set(sessionIds)].filter((id) => {
      const session = this.sessionObjects.get(id);
      return !session || !this.isDrainingSession(session);
    });
    if (uniqueSessionIds.length === 0) {
      return { status: "available", inUse: [], checkedAt };
    }

    const backend = this.backend;
    if (!backend || this.backendLifecycleState !== "ready") {
      return { status: "unavailable", inUse: [], checkedAt };
    }
    if (typeof backend.checkSessionsInUse !== "function") {
      return { status: "unsupported", inUse: [], checkedAt };
    }

    const startedAt = Date.now();
    try {
      const candidates = await backend.checkSessionsInUse(uniqueSessionIds);
      if (!candidates) {
        return { status: "unsupported", inUse: [], checkedAt };
      }
      if (candidates.size === 0) {
        this.recordSpan("session.externalUse", Date.now() - startedAt, undefined, {
          requested: uniqueSessionIds.length,
          candidates: 0,
          confirmed: 0,
        });
        return { status: "available", inUse: [], checkedAt };
      }

      const backendPid = backend.getConnectionStatus?.().pid;
      if (typeof backendPid !== "number") {
        console.warn("[sessions] External-use validation unavailable because the backend PID is unknown");
        return { status: "unavailable", inUse: [], checkedAt };
      }
      const confirmed = await validateExternalSessionUse({
        copilotHome: this.getCopilotHome(),
        candidateSessionIds: [...candidates],
        backendPid,
      });
      if (!confirmed) {
        console.warn("[sessions] External-use validation unavailable because the process table could not be read");
        return { status: "unavailable", inUse: [], checkedAt };
      }

      const inUse = uniqueSessionIds.filter((sessionId) => confirmed.has(sessionId));
      this.recordSpan("session.externalUse", Date.now() - startedAt, undefined, {
        requested: uniqueSessionIds.length,
        candidates: candidates.size,
        confirmed: inUse.length,
      });
      return { status: "available", inUse, checkedAt };
    } catch (error) {
      console.warn(
        "[sessions] External-use check failed:",
        error instanceof Error ? error.message : error,
      );
      this.recordSpan("session.externalUse", Date.now() - startedAt, undefined, {
        requested: uniqueSessionIds.length,
        outcome: "failed",
        error: error instanceof Error ? error.message : String(error),
      });
      return { status: "unavailable", inUse: [], checkedAt };
    }
  }

  async listSessionAgents(sessionId: string): Promise<{
    tasks: SessionAgentTask[];
    source: AgentCountsSource;
    refreshedAt?: string;
  }> {
    await this.agentRegistry.refresh(sessionId, "endpoint");
    return this.agentRegistry.getSnapshot(sessionId);
  }

  /** Cancels a background agent; undefined without a cached session or the cancellation RPC. */
  async cancelSessionAgent(
    sessionId: string,
    agentId: string,
  ): Promise<{ cancelled: boolean } | undefined> {
    const session = this.sessionObjects.get(sessionId);
    if (!session) return undefined;
    const result = await session.cancelTask(agentId);
    await this.agentRegistry.refresh(sessionId, "cancel");
    return result;
  }

  /** Unlike cancel, frees the agent's live-context slot; it cannot be messaged afterwards. */
  async dismissSessionAgent(sessionId: string, agentId: string): Promise<AgentDismissResult> {
    const result = await this.agentRegistry.dismissTask(sessionId, agentId);
    console.log(
      `[sdk] [${sessionId.slice(0, 8)}] Dismiss agent ${agentId}: ${result.dismissed ? "dismissed" : result.reason}`,
    );
    return result;
  }

  getPendingUserInputCount(sessionId: string): number {
    return this.getPendingInteractionCount(sessionId);
  }

  hasActiveTurns(): boolean {
    return this.runStateController.hasActiveTurns();
  }

  getActiveSessions(): string[] {
    return Array.from(new Set([
      ...this.runStateController.getActiveSessions(),
      ...this.resumingSessions.keys(),
      ...this.sessionHolds.sessionIds(),
    ]));
  }

  /** Work to settle before restart cutover; getActiveSessions() leaves out creation on purpose. */
  getLifecycleBlockingSessionCount(): number {
    return this.getLifecycleBlockingSessionIds().length + this.inFlightSessionCreations.size;
  }

  /** Sessions a restart waits for: runs, resumes, holds, running agents and recent commands. */
  getLifecycleBlockingSessionIds(): string[] {
    const blocking = this.getProtectedSessionTreeIds();
    return [...blocking];
  }

  /** Evict all cached session objects so the next turn forces a re-resume with fresh config */
  async evictAllCachedSessions(): Promise<void> {
    const cleanups = await this.enqueueCache("evict-all", undefined, () => {
      const busy = new Set(this.getActiveSessions());
      for (const id of this.sessionObjects.keys()) {
        if (this.agentRegistry.hasProtectedAgents(id)) busy.add(id);
      }
      const scheduled: Promise<boolean>[] = [];
      for (const id of busy) {
        this.pendingSessionEvictions.add(id);
      }
      let evicted = 0;
      for (const [id] of this.sessionObjects) {
        if (busy.has(id)) continue;
        const cleanup = this.evictCachedSessionUnsafe(id, undefined, "evicting all cached sessions");
        if (cleanup) scheduled.push(cleanup);
        evicted++;
      }
      console.log(`[sdk] Evicted ${evicted} cached session(s) (${busy.size} busy, skipped)`);
      return scheduled;
    });
    await Promise.all(cleanups);
  }

  /** Immediately evict cached session trees that have no active turn or running agent. */
  async evictIdleCachedSessions(): Promise<{
    evictedSessions: number;
    protectedSessions: number;
  }> {
    const result = await this.enqueueCache("evict-idle", undefined, () => {
      const protectedIds = this.getProtectedSessionTreeIds();
      const cleanups: Promise<boolean>[] = [];
      let evictedSessions = 0;
      let protectedSessions = 0;
      for (const [id] of this.sessionObjects) {
        if (protectedIds.has(id)) {
          protectedSessions++;
          continue;
        }
        const cleanup = this.evictCachedSessionUnsafe(id, undefined, "manual idle cache eviction");
        if (cleanup) {
          cleanups.push(cleanup);
          evictedSessions++;
        }
      }
      console.log(
        `[sdk] Manually evicted ${evictedSessions} idle cached session(s) (${protectedSessions} protected)`,
      );
      return { cleanups, evictedSessions, protectedSessions };
    });
    await Promise.all(result.cleanups);
    return {
      evictedSessions: result.evictedSessions,
      protectedSessions: result.protectedSessions,
    };
  }

  /** Unloads a cached session unless work needs it; true once unloaded and its handle released. */
  async unloadIdleSession(sessionId: string, reason: string): Promise<boolean> {
    const cleanup = await this.enqueueCache("evict", sessionId, () => {
      if (this.getProtectedSessionTreeIds().has(sessionId)) return undefined;
      return this.evictCachedSessionUnsafe(sessionId, undefined, reason);
    });
    return cleanup ? await cleanup : false;
  }

  /** Resume with forResume:true so persisted model state loads; oversize chats need `compact`. */
  async setSessionModel(
    sessionId: string,
    model: string,
    reasoningEffort?: string,
    contextTier?: string,
    options: { compactionDecision?: AgentModelCompactionDecision; expectedModel?: string } = {},
  ): Promise<SessionModelSwitchResult> {
    const client = this.getBackend();
    const owner = this.captureRuntimeOwner(client);
    if (this.deletingSessions.has(sessionId)) throw new Error("Session is being deleted");
    if (this.isSessionBusy(sessionId)) throw new Error("Cannot switch model on a busy session");

    const sid = sessionId.slice(0, 8);
    this.startSessionHold(sessionId, "model-switching");

    try {
      const modelMetadata = await this.loadModelMetadataForRuntime(client);
      let session = this.sessionObjects.get(sessionId);
      let recreated = false;
      if (!session) {
        const versionBefore = this.getConfigVersion(sessionId);
        const linkedTask = this.findLinkedTask(sessionId);
        const resumeConfig = this.buildSessionConfig({
          sessionId,
          task: linkedTask,
          forResume: true,
          ...(modelMetadata ? { modelMetadata } : {}),
        });
        const resumeLease = await this.beginSessionResume(sessionId, resumeConfig);
        if (!resumeLease) throw new Error("Model switch resume cancelled before admission");
        // A stale expected model cancels the switch below, so the chat must not move first.
        const recreateOnTarget = !options.expectedModel
          || this.readPersistedSessionModelState(sessionId).model === options.expectedModel;
        try {
          this.assertRuntimeOwner(owner);
          session = await this.resumeAgentSessionWithTimeout(
            client,
            sessionId,
            this.resumeRuntimeSession(client, sessionId, options.expectedModel
              ? { ...resumeConfig, preserveModelOnResume: true } : resumeConfig, recreateOnTarget ? {
              model,
              onRecreate: () => { recreated = true; },
            } : undefined),
            "resumeSession timed out after 60s",
            "model-switch",
          );
          session = await this.cacheResumedSession(sessionId, session, resumeConfig, versionBefore);
        } finally {
          this.endSessionResume(resumeLease);
        }
      }

      const persistedState = this.readPersistedSessionModelState(sessionId);
      let currentBeforeSwitch: Awaited<ReturnType<AgentSession["getCurrentModel"]>>;
      // A recreated chat already runs the target model; what it was switched from is stored.
      if (!recreated) {
        try {
          currentBeforeSwitch = await session.getCurrentModel();
        } catch { /* fall back to persisted state when the live RPC is unavailable */ }
      }
      const hasAuthoritativeCurrentModel = Boolean(currentBeforeSwitch?.modelId);
      const fallbackState = hasAuthoritativeCurrentModel
        ? undefined
        : recreated
          ? persistedState
          : {
              ...persistedState,
              ...(await deriveModelStateFromEventsFileAsync(this.getSessionEventsPath(sessionId))),
            };
      const selectedModelMetadata = modelMetadata?.find((candidate) => candidate.id === model);
      const usesDynamicSelection = modelUsesDynamicSelection(selectedModelMetadata);
      // Routed models' efforts are their own tiers: effort carries over only between like models.
      const sourceModel = currentBeforeSwitch?.modelId ?? fallbackState?.model;
      if (options.expectedModel && sourceModel !== options.expectedModel) {
        return { status: "cancelled", model, sourceChanged: true, warning: "The model changed before the switch." };
      }
      const sourceIsRouted = modelUsesDynamicSelection(modelMetadata?.find((candidate) => candidate.id === sourceModel));
      const carriedReasoningEffort = sourceModel === model || sourceIsRouted === usesDynamicSelection
        ? currentBeforeSwitch?.reasoningEffort ?? fallbackState?.reasoningEffort
        : undefined;
      const requestedReasoningEffort = reasoningEffort ?? carriedReasoningEffort;
      const effectiveReasoningEffort = usesDynamicSelection
        ? resolveSupportedReasoningEffort(requestedReasoningEffort, selectedModelMetadata?.supportedReasoningEfforts)
        : requestedReasoningEffort;
      const effectiveRequestedContextTier = usesDynamicSelection
        ? undefined
        : contextTier
          ?? (currentBeforeSwitch?.modelId === model
            ? normalizeCopilotContextTier(currentBeforeSwitch.contextTier)
            : undefined)
          ?? (persistedState.model === model ? persistedState.contextTier : undefined)
          ?? (fallbackState?.model === model ? fallbackState.contextTier : undefined);
      const requestedTier = normalizeCopilotContextTier(effectiveRequestedContextTier);
      const selectedTier = selectedModelMetadata
        ? resolveContextTierForModel(selectedModelMetadata, requestedTier)
        : requestedTier;
      const setModelOptions = {
        ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
        ...(selectedTier ? { contextTier: selectedTier } : {}),
        ...(options.compactionDecision ? { compactionDecision: options.compactionDecision } : {}),
      };
      const opts = Object.keys(setModelOptions).length > 0 ? setModelOptions : undefined;
      const switchResult = await session.setModel(model, opts);
      const switchLabel = `${model}${effectiveReasoningEffort ? `, ${effectiveReasoningEffort}` : ""}${
        selectedTier ? `, ${selectedTier}` : ""
      }${options.compactionDecision ? `, ${options.compactionDecision}` : ""}`;
      if (
        switchResult?.status === "confirmation_required"
        && switchResult.confirmation
        && !options.compactionDecision
      ) {
        const { currentTokens, targetLimit } = switchResult.confirmation;
        console.log(
          `[sdk] [${sid}] setSessionModel(${switchLabel}) needs compaction: ${currentTokens} tokens exceeds ${targetLimit}`,
        );
        return { status: "confirmation_required", model, confirmation: switchResult.confirmation };
      }
      if (switchResult?.status === "cancelled" || switchResult?.status === "confirmation_required") {
        console.log(`[sdk] [${sid}] setSessionModel(${switchLabel}) not applied: ${switchResult.status}`);
        return {
          status: "cancelled",
          model,
          ...(switchResult.warning ? { warning: switchResult.warning } : {}),
        };
      }
      console.log(`[sdk] [${sid}] setSessionModel(${switchLabel})`);
      this.appliedTurnEfforts.delete(session);

      let currentAfterSwitch: Awaited<ReturnType<AgentSession["getCurrentModel"]>>;
      try {
        currentAfterSwitch = await session.getCurrentModel();
      } catch { /* best-effort */ }

      const hasAuthoritativeUpdatedModel = Boolean(currentAfterSwitch?.modelId);
      const liveModel = currentAfterSwitch?.modelId ?? model;
      const liveReasoningEffort = hasAuthoritativeUpdatedModel
        ? currentAfterSwitch?.reasoningEffort
        : effectiveReasoningEffort;
      const liveContextTier = normalizeCopilotContextTier(currentAfterSwitch?.contextTier)
        ?? (liveModel === model ? selectedTier : undefined);
      // Another model runs in another window; a Fusion level or an effort leaves the budget alone.
      if (liveModel !== sourceModel) {
        try {
          recordModelChange(this.getSessionStateDir(sessionId), new Date());
        } catch (error) {
          console.warn(`[sdk] [${sid}] Could not record the model change for the context meter: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      this.persistSessionModelState(sessionId, {
        model: liveModel,
        ...(liveReasoningEffort ? { reasoningEffort: liveReasoningEffort } : {}),
        ...(liveContextTier ? { contextTier: liveContextTier } : {}),
      });

      return {
        status: "applied",
        model,
        ...(liveReasoningEffort ? { reasoningEffort: liveReasoningEffort } : {}),
        ...(liveContextTier ? { contextTier: liveContextTier } : {}),
        ...(currentAfterSwitch?.modelId ? { modelId: currentAfterSwitch.modelId } : {}),
      };
    } finally {
      this.endSessionHold(sessionId);
      this.sessionRunner.followRuntimeTurn(sessionId);
      this.flushPendingSessionEviction(sessionId);
      this.scheduleCacheOperation(
        this.trimSessionCache("model switch ended"),
        "trimming the session cache after a model switch",
      );
    }
  }

  async getSessionModelState(
    sessionId: string,
  ): Promise<{ model?: string; reasoningEffort?: string; contextTier?: CopilotContextTier; source: "live" | "events" | "unknown" }> {
    const cached = this.sessionObjects.get(sessionId);
    if (cached) {
      // This RPC can hang mid-resume or mid-turn; answer from persisted state instead.
      const outcome = await settleByDeadline(
        () => cached.getCurrentModel(),
        createDeadline(SESSION_DETAIL_RPC_TIMEOUT_MS),
      );
      if (outcome.status === "fulfilled" && outcome.value?.modelId) {
        const current = outcome.value;
        const liveModelId = current.modelId;
        const persistedState = this.readPersistedSessionModelState(sessionId);
        const contextTier = normalizeCopilotContextTier(current.contextTier)
          ?? (current.contextTier === undefined && persistedState.model === liveModelId
            ? normalizeCopilotContextTier(persistedState.contextTier)
            : undefined);
        return {
          model: liveModelId,
          ...(current.reasoningEffort !== undefined ? { reasoningEffort: current.reasoningEffort } : {}),
          ...(contextTier !== undefined ? { contextTier } : {}),
          source: "live",
        };
      }
      if (outcome.status === "timed-out") {
        this.recordSpan("session.detail.rpcTimeout", SESSION_DETAIL_RPC_TIMEOUT_MS, sessionId, { rpc: "getCurrentModel" });
      }
    }

    const eventsState = await deriveModelStateFromEventsFileAsync(this.getSessionEventsPath(sessionId));
    const persistedState = this.readPersistedSessionModelState(sessionId);
    const mergedEventsState = {
      ...persistedState,
      ...eventsState,
      contextTier: eventsState.contextTier !== undefined ? normalizeCopilotContextTier(eventsState.contextTier) : (
        !eventsState.model || eventsState.model === persistedState.model ? persistedState.contextTier : undefined
      ),
    };
    if (
      mergedEventsState.model !== undefined
      || mergedEventsState.reasoningEffort !== undefined
      || mergedEventsState.contextTier !== undefined
    ) {
      return { ...mergedEventsState, source: "events" };
    }

    return { source: "unknown" };
  }

  getSessionActivity(): SessionActivity[] {
    return this.runStateController.getSessionActivity();
  }

  async isRuntimeIdle(): Promise<boolean> {
    const activity = await Promise.all([...this.sessionObjects.values()].map((session) => session.getActivity()));
    // A shell can wake a cached session after its visible run ended. Unknown activity is not idle.
    return activity.every((state) => state?.processing === false);
  }

  /** Refuses new work from this tick, so it lands with the restart's idle check. */
  stopAdmittingWork(): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    for (const [sessionId, run] of this.activeRunControllers) {
      if (!run.isCompleted() && !this.stoppedRuns.has(run)) this.shutdownInterruptedSessions.add(sessionId);
    }
  }

  async gracefulShutdown(
    deadline: Deadline = createDeadline(GRACEFUL_SHUTDOWN_BUDGET_MS),
  ): Promise<void> {
    this.stopAdmittingWork();
    if (this.deps.annex) await this.deps.annex.close();
    // A check failing with "Bridge is restarting" is requeued without using a defer attempt.
    this.triggerWorker.abortAll();
    for (const worker of this.disposableWorkerSessions) void worker.abort().catch(() => undefined);
    this.stopSessionCacheSweep();
    this.backendDisconnectUnsubscribe?.();
    this.backendDisconnectUnsubscribe = null;
    if (this.backendRecoveryRetryTimer) {
      clearTimeout(this.backendRecoveryRetryTimer);
      this.backendRecoveryRetryTimer = null;
    }
    const active = this.getActiveSessions();
    if (active.length > 0) {
      console.log(`[sdk] Graceful shutdown: aborting ${active.length} active session(s)...`);
      const abortDeadline = capDeadline(deadline, SESSION_ABORT_TIMEOUT_MS);
      await Promise.allSettled(
        active.map(async (sessionId) => {
          const sid = sessionId.slice(0, 8);
          try {
            if (await this.abortSession(sessionId, abortDeadline, { forShutdown: true })) {
              console.log(`[sdk] [${sid}] Aborted for shutdown`);
            }
          } catch (err) {
            console.error(`[sdk] [${sid}] Abort failed during shutdown:`, err);
          }
        }),
      );

      // abortSession finalizes timed-out aborts; give run finally-blocks bounded time to clean up.
      const drainDeadline = capDeadline(deadline, SESSION_DRAIN_TIMEOUT_MS);
      let activeCount = this.getActiveSessions().length;
      while (activeCount > 0 && remainingMs(drainDeadline) > 0) {
        await new Promise((r) => setTimeout(r, Math.min(250, remainingMs(drainDeadline))));
        activeCount = this.getActiveSessions().length;
      }
      if (activeCount > 0) {
        console.log(`[sdk] ${activeCount} session(s) did not drain in time`);
      } else {
        console.log("[sdk] All sessions drained cleanly");
      }
    }

    const inFlightCreations = [...this.inFlightSessionCreations];
    if (inFlightCreations.length > 0) {
      const outcome = await settleByDeadline(
        () => Promise.allSettled(inFlightCreations),
        capDeadline(deadline, SESSION_DRAIN_TIMEOUT_MS),
      );
      if (outcome.status === "timed-out") {
        console.error(`[sdk] ${inFlightCreations.length} session creation(s) did not drain before shutdown`);
      }
    }

    if (this.deps.browserSessionStore) {
      const store = this.deps.browserSessionStore;
      const outcome = await settleByDeadline(
        () => store.closeAll(),
        capDeadline(deadline, BROWSER_SHUTDOWN_TIMEOUT_MS),
      );
      if (outcome.status === "timed-out") {
        console.error("[browser] Browser session cleanup timed out during shutdown");
      } else if (outcome.status === "rejected") {
        console.error("[browser] Browser session cleanup failed during shutdown:", outcome.error);
      }
    }

    if (this.deps.browserLifecycle) {
      const lifecycle = this.deps.browserLifecycle;
      const outcome = await settleByDeadline(
        () => lifecycle.shutdown(),
        capDeadline(deadline, BROWSER_SHUTDOWN_TIMEOUT_MS),
      );
      if (outcome.status === "timed-out") {
        console.error("[browser] Primary browser shutdown timed out during shutdown");
      } else if (outcome.status === "rejected") {
        console.error("[browser] Primary browser shutdown failed:", outcome.error);
      } else if (outcome.value.skipped && outcome.value.reason === "no_browser_activity") {
        console.log("[browser] Primary browser shutdown skipped (no runtime activity detected)");
      }
    }

    const others = [...this.drainingBackends.keys()];
    if (this.handoffCandidate) others.push(this.handoffCandidate);
    const closing = Promise.all(others.map(async (backend) => {
      this.drainingBackends.get(backend)?.unsubscribe?.();
      const result = await settleByDeadline(() => this.fenceBackend(backend, deadline), deadline);
      if (result.status !== "fulfilled") console.error(`[sdk] Secondary runtime shutdown ${result.status}`);
    }));
    // Reserve time for forceStop. Both calls consume the same overall deadline.
    this.releaseTimedOutSessionResumeBarriers();
    const shutdownBackend = this.backendTransition?.owner ?? this.backend;
    if (shutdownBackend) {
      console.log("[sdk] Stopping Copilot SDK client...");
      const backend = shutdownBackend;
      const stopDeadline = capDeadline(
        deadlineBefore(deadline, BACKEND_FORCE_STOP_RESERVE_MS),
        BACKEND_STOP_TIMEOUT_MS,
      );
      const stopOutcome = await settleByDeadline(
        () => {
          if (this.backendTransition?.owner === backend && this.backendRotation) {
            return this.fenceBackend(backend, stopDeadline);
          }
          if (this.cleanupOwnership.size > 0 && backend.forceStop) {
            console.warn("[sdk] Bypassing graceful SDK detach while runtime leases are uncertain");
            return Promise.resolve(backend.forceStop());
          }
          return Promise.resolve(backend.stop());
        },
        stopDeadline,
      );
      if (stopOutcome.status !== "fulfilled" && typeof backend.forceStop === "function") {
        console.error(
          `[sdk] Backend stop ${stopOutcome.status === "timed-out" ? "timed out" : "failed"} during graceful shutdown; forcing stop`,
        );
        const forceOutcome = await settleByDeadline(
          () => Promise.resolve(backend.forceStop!()),
          deadline,
        );
        if (forceOutcome.status === "timed-out") {
          console.error("[sdk] Backend force stop timed out during graceful shutdown");
        } else if (forceOutcome.status === "rejected") {
          console.error("[sdk] Backend force stop failed during graceful shutdown:", forceOutcome.error);
        }
        for (const record of this.cleanupOwnership.values()) {
          if (record.timer) clearTimeout(record.timer);
        }
      }
      this.backend = null;
      this.backendCreatedAtMs = null;
    }
    await closing;
    this.drainingBackends.clear();
    this.backendLifecycleState = "stopped";
    this.agentRegistry.dispose();
    console.log("[sdk] Graceful shutdown complete");
  }

  async shutdown(): Promise<void> {
    await this.gracefulShutdown();
  }
}
