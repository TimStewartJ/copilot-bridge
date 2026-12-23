// API route handlers — extracted from index.ts for modularity

import express from "express";
import multer from "multer";
import { randomUUID, createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync, statSync, mkdirSync, mkdtempSync } from "node:fs";
import { stat as statAsync, readFile, rm } from "node:fs/promises";
import { join, basename } from "node:path";
import { homedir, tmpdir } from "node:os";
import type { AppContext } from "./app-context.js";
import { requestEditActor } from "./task-edit-telemetry.js";
import { registerHomeRoutes } from "./home.js";
import { registerCalendarRoutes } from "./calendar-router.js";
import { registerTaskPageRoutes } from "./task-page-routes.js";
import { resolveSessionSummary } from "./session-list.js";
import type { ApiServices } from "./api-services.js";
export type { ApiServiceOptions as ApiRouterOptions } from "./api-services.js";
import { registerCatalogRoutes } from "./catalog-routes.js";
import {
  composeSessionWorkspaceSummary,
  getPersistedRunNotice,
  getSessionStatus,
  normalizeWorkspacePathForComparison,
  type SessionWorkspaceSource,
  type SessionWorkspaceSummaryPayload,
  type SessionWorkspaceSummaryWithSource,
  type SessionWorkspaceWarningPayload,
} from "./session-view.js";
import { resolveSessionCreationOptions as resolveSessionCreationOptionsForContext, type SessionCreationOptions } from "./session-creation-options.js";
import { comparisonLaunchOptions, EMPTY_MODEL_AB_TEST_REPORT, type ModelComparisonPreparation } from "./model-comparison.js";
import { startTaskTidyChat } from "./task-tidy.js";
import { buildTaskPagePrompt, startTaskChat } from "./task-chat-start.js";
import { TaskStartersError, TaskStartersService } from "./task-starters.js";
import { parseWorkspaceCwd } from "./session-formatting.js";
import { buildTaskOverview, toOverviewSessions } from "./task-overview.js";
import { maxIsoTime } from "../shared/session-activity.js";
import {
  isImageGenerationEnabled,
  resolveComputerUseAwayMinutes,
  resolveComputerUseEngine,
  SettingsValidationError,
  type AppSettings,
} from "./settings-store.js";
import { validateSupportedCronExpression } from "./cron-next-run.js";
import {
  CopilotAccountSwitchError,
  SessionCapacityError,
  SessionHistoryUndoError,
  SessionResetError,
  type ModelSelection,
  type SessionRunState,
} from "./session-manager.js";
import { setSessionsArchived } from "./session-archive.js";
import { settledTaskSessionIds } from "./session-archive-policy.js";
import { findUnknownFields, formatUnknownFieldsError } from "./request-fields.js";
import { registerTriggerRoutes } from "./triggers/router.js";
import {
  enrichWorkItems,
  enrichPullRequests,
  expireAdoProviderData,
  getAdoProvider,
  clearProviderCache,
} from "./providers/index.js";
import {
  createApiJsonErrorHandler,
  createRequestTelemetryMiddleware,
  timeRequestOperation,
} from "./api-request-telemetry.js";
import { readCachedGitWorktreeStatus, readGitWorktreeStatus } from "./git-worktree-status.js";
import { readLauncherLogTail } from "./launcher-log.js";
import { listSessionAttachments } from "./session-attachments.js";
import { enrichSessionImageDimensions } from "./session-image-dimensions.js";
import {
  isCanonicalSessionId,
  isActiveDocumentAttachment,
  isBrowserViewableAttachment,
  resolveOutboundAttachment,
  resolveSessionGeneratedImage,
  resolveSessionUploadedFile,
  type ResolvedOutboundAttachment,
} from "./outbound-attachments.js";
import type { Result } from "./tool-results.js";
import { resolveAvailableWorkspaceCwd } from "./session-workspace-availability.js";
import {
  getNeutralAwareAvailability,
  resolveNeutralAwareCwd,
} from "./neutral-workspace.js";
import {
  HTML_MIME_TYPE,
  setHtmlSandboxHeaders,
  isAllowedImageMime,
  isCanonicalArtifactId,
  loadVisualArtifactMetaForOwner,
  resolveVisualArtifactForOwner,
  sessionVisualOwner,
  type VisualArtifactOwner,
} from "./visual-artifacts.js";
import { normalizeCopilotUsageRangeKey } from "../shared/copilot-usage-range.js";
import {
  matchesAdoOrganization,
  parseAdoWorkReferenceUrl,
} from "../shared/ado-work-reference.js";
import { isRecord } from "../shared/is-record.js";
import type { BusSnapshot, StreamEvent } from "./event-bus.js";
import { serializeCopilotUsageSummary } from "./copilot-usage-serializer.js";
import { DEFAULT_CONTEXT_EVENT_LIMIT, MAX_CONTEXT_EVENT_LIMIT } from "./session-context-store.js";
import {
  isCopilotContextTier,
  type CopilotContextTier,
} from "../shared/copilot-context.js";
import { isPlaybookName, NO_PLAYBOOK } from "../shared/workflow-vocabulary.js";
import { InvalidTaskHistoryEntryError } from "./task-history-store.js";
import { MODEL_PRESET_SLOTS } from "../shared/model-presets.js";
import { demuxOggOpus, isOggOpus, OggOpusError, oggOpusDurationSeconds } from "../shared/ogg-opus.js";
import { decodeSendMode, INVALID_SEND_MODE, isCustomAutopilot, isSendMode, PERSISTENT_MODE } from "../shared/send-mode.js";
import { CustomAutopilotApplyError } from "./custom-autopilot.js";
import {
  type AgentDismissRefusal,
  type SessionAgentTask,
  emptyBackgroundAgentsSummary,
} from "../shared/session-agents.js";
import { parseSlashCommandPrompt } from "./slash-command.js";
import { InvalidTaskUpdateError, TASK_UPDATE_FIELDS, toClientTask, type Task, type TaskWithoutSessions } from "./task-store.js";
import {
  resolvePullRequestLink,
  resolvePullRequestUnlink,
  resolveWorkItemLink,
  resolveWorkItemUnlink,
} from "./task-link-identity.js";
import { deleteTaskWithOwnedState, isTaskUntouched } from "./task-deletion.js";
import type { GitWorktreeHead, TaskGitStatusResponse } from "./git-worktree-status.js";
import { PendingInteractionError } from "./pending-interaction-validation.js";
import { getDeviceHibernateCommand, requestDeviceHibernate, type DeviceHibernateCommand } from "./platform.js";
import {
  armHibernateOnIdleForServer,
  cancelHibernate,
  disarmHibernateOnIdle,
  getHibernateOnIdleStatus,
  getHibernateStatus,
  scheduleHibernate,
} from "./device-hibernate.js";
import { SESSION_HOLD_INTENT } from "./session-holds.js";
import { createHelmRouter } from "./helm/helm-router.js";
import { describeModelRoles } from "./model-roles.js";
import { CHAT_GRADES_MAX_EXCERPT_CHATS, parseChatGradesFilters } from "./chat-grading.js";
import { MODEL_ROLES, isFamilyChoice, isTierChoice } from "../shared/model-roles.js";
import { createHelmThinkerRouter } from "./helm/thinker/router.js";
import { createVoiceRouter } from "./voice/voice-router.js";
import {
  ChecklistNotFoundError,
  ChecklistValidationError,
  normalizeChecklistItemCreate,
  normalizeChecklistItemUpdate,
  type ChecklistItem,
} from "./checklist-store.js";
import {
  checkForUpdate,
  readUpdateInstallStatus,
  startUpdateInstall,
  UpdateInstallError,
  type UpdateChannel,
} from "./update-service.js";
import {
  BrowserHeadedCloseError,
  checkAdoBrowserAuthentication,
  closeHeadedDiagnosticsBrowser,
  getBrowserDiagnostics,
  launchHeadedDiagnosticsBrowser,
  probeBrowserContext,
  resetPublicBrowserProfiles,
} from "./browser-diagnostics.js";
import { BrowserUnavailableError } from "./browser-broker.js";
import { BROWSER_LIVE_FILE_LIMITS, type BrowserSavedLogin } from "../shared/browser-live.js";
import { BrowserLiveSessionNotFoundError, BrowserLiveUnavailableError, liveFileName } from "./browser-live.js";
import { BrowserHandedOffError } from "./browser-user-session.js";
import { getBrowserRuntime } from "./browser-runtime.js";
import { loginHost } from "./browser-logins.js";
import { resolveComputerUsePlugin } from "./computer-use-plugin.js";
import { CUA_DRIVER_RELEASE } from "./cua-driver.js";
import { PRE_DELETE_SNAPSHOT_MIN_INTERVAL_MS } from "./docs-snapshot-store.js";
import { DocsStoreValidationError, serializeDocContent } from "./docs-store.js";
import { docsFtsUnavailablePayload, isDocsFtsUnavailableError, type DocsFtsMutationResult, type DocsFtsUnavailablePayload } from "./docs-index.js";
import { createWorkMapBuilds } from "./work-map.js";
import {
  isManagementJobStatus,
  isManagementJobType,
  ManagementJobNotCancellableError,
  MAX_MANAGEMENT_JOB_LIST_LIMIT,
  type ManagementJob,
  type ManagementJobStatus,
  type ManagementJobStore,
  type ManagementJobType,
} from "./management-job-store.js";
import {
  managementJobStaleAfterMs,
  toManagementJobDetailResponse,
  toManagementJobSummaryResponse,
} from "./management-job-response.js";
import {
  ManagementJobEnqueueError,
  enqueueManagementJob,
} from "./management-job-enqueue.js";
import { isBridgeSourceManagementAvailable } from "./distribution-mode.js";
import { isBridgeRestartingError } from "./backend-availability.js";
import { ChatMessageIdConflictError, ChatSessionHandoffBusyError, sendChatMessage } from "./chat-message-delivery.js";
import { createApiPeerSender, PeerSendError } from "./session-peer-send.js";
import { PeerRejectedError } from "./agent-backend/types.js";
import type { UnsentMessageView } from "../shared/unsent-message.js";
import { requestRestart } from "./restart-signal.js";
import { getRestartBlockers, readRestartStatus } from "./restart-status.js";
import { BRIDGE_TOOLS_REPO_ROOT } from "./tools/helpers.js";
import { openSseConnection } from "./sse-response.js";
import type { SessionStorageReader } from "./session-storage-reader.js";
import { isLocalStagingModule, safeFileName } from "./path-utils.js";
import { deduplicateFilename } from "./session-attachment-routing.js";
import { createSessionForkJobManager } from "./session-fork-job-manager.js";
import { createSessionResetJobManager } from "./session-reset-job-manager.js";
import {
  createSessionModelMover,
  parseSessionModelMoveRequest,
  SessionModelMoveInProgressError,
  SessionModelMoveRequestError,
} from "./session-model-move.js";
import { queueRestartRecoveryPrompts } from "./restart-resume.js";
import type { BridgeSearchRequest, SearchKind, SearchScope } from "../shared/search.js";
import {
  readMessagesAroundEventFromDisk,
  SessionMessageNotFoundError,
} from "./session-disk-reader.js";
import { annotateClientMessageIds } from "./chat-message-id-store.js";
import { createScratchSessionId, isWebClientRequest } from "./scratch-sessions.js";

const HIBERNATE_DELAY_MINUTES = [0, 5, 15, 30, 60] as const;
/** Idle grace windows (minutes) accepted by the hibernate-on-idle watcher. */
const HIBERNATE_IDLE_GRACE_MINUTES = [0, 1, 2, 5, 15, 30, 60] as const;
const DEFAULT_HIBERNATE_IDLE_GRACE_MINUTES = 2;
const SEARCH_SCOPES = new Set<SearchScope>(["global", "task", "session"]);
const SEARCH_KINDS = new Set<SearchKind>(["all", "chat", "task", "doc"]);
/** How long a read of a chat's model waits for the chat to finish being created. */
const SESSION_CREATION_DETAIL_WAIT_MS = 30_000;
// Four-digit years only: SQLite's date functions cannot read the extended years Date.parse accepts.
const SEARCH_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
/** Work items a new task can be linked to in one request, as from a work map selection. */
const MAX_INITIAL_WORK_ITEMS = 100;
const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 50;

function parseStrictBoundedInteger(
  value: unknown,
  name: string,
  defaultValue: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined) return defaultValue;
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return parsed;
}

function parseSearchInstant(value: unknown, name: string): string {
  if (value === undefined || value === "") return "";
  if (typeof value !== "string" || !SEARCH_INSTANT_PATTERN.test(value)) {
    throw new Error(`${name} must be an ISO date and time with a time zone, such as 2026-10-01T07:00:00.000Z`);
  }
  const [year, month, day] = value.slice(0, 10).split("-").map(Number) as [number, number, number];
  const time = Date.parse(value);
  // Date.parse rolls an impossible day such as 30 February into the next month.
  if (!Number.isFinite(time) || month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) {
    throw new Error(`${name} is not a valid date`);
  }
  return new Date(time).toISOString();
}

function parseSearchRequest(query: express.Request["query"]): Required<BridgeSearchRequest> {
  if (typeof query.q !== "string") throw new Error("q is required");
  const q = query.q.trim();
  if (!q || q.length > 500) throw new Error("q must be between 1 and 500 characters");

  const scope = query.scope === undefined ? "global" : String(query.scope);
  if (!SEARCH_SCOPES.has(scope as SearchScope)) {
    throw new Error("scope must be one of: global, task, session");
  }
  const kind = query.kind === undefined ? "all" : String(query.kind);
  if (!SEARCH_KINDS.has(kind as SearchKind)) {
    throw new Error("kind must be one of: all, chat, task, doc");
  }
  const taskId = typeof query.taskId === "string" ? query.taskId.trim() : "";
  const sessionId = typeof query.sessionId === "string" ? query.sessionId.trim() : "";
  if (scope === "task" && !taskId) throw new Error("taskId is required for task scope");
  if (scope === "session" && !sessionId) throw new Error("sessionId is required for session scope");
  if (scope !== "task" && taskId) throw new Error("taskId is only valid for task scope");
  if (scope !== "session" && sessionId) throw new Error("sessionId is only valid for session scope");
  if (sessionId && !isCanonicalSessionId(sessionId)) throw new Error("Valid sessionId is required");
  if (query.refreshOnly !== undefined && query.refreshOnly !== "true" && query.refreshOnly !== "false") {
    throw new Error("refreshOnly must be true or false");
  }
  const after = parseSearchInstant(query.after, "after");
  const before = parseSearchInstant(query.before, "before");
  if (after && before && after >= before) throw new Error("after must be earlier than before");

  return {
    q,
    refreshOnly: query.refreshOnly === "true",
    anyWord: false,
    after,
    before,
    scope: scope as SearchScope,
    taskId,
    sessionId,
    kind: kind as SearchKind,
    limit: parseStrictBoundedInteger(query.limit, "limit", DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT),
    offset: parseStrictBoundedInteger(query.offset, "offset", 0, 0, 10_000),
  };
}

/** The `message` of whatever was thrown, read as `err?.message` was: undefined for a non-object. */
function thrownMessage(err: unknown): unknown {
  return isRecord(err) ? err.message : undefined;
}

function docsFtsHttpError(error: unknown): { status: 503; body: ReturnType<typeof docsFtsUnavailablePayload> } | null {
  if (!isDocsFtsUnavailableError(error)) return null;
  return { status: 503, body: docsFtsUnavailablePayload(error) };
}

function docsIndexMutationWarning(result: DocsFtsMutationResult | undefined): { indexed?: false; indexError?: DocsFtsUnavailablePayload } {
  return result && !result.indexed
    ? { indexed: false, indexError: result.indexError }
    : {};
}

function getCopilotHome(ctx: AppContext): string {
  return ctx.copilotHome ?? join(homedir(), ".copilot");
}

function getErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function parseContextEventLimit(value: unknown): number {
  if (typeof value !== "string" || !value.trim()) return DEFAULT_CONTEXT_EVENT_LIMIT;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_CONTEXT_EVENT_LIMIT;
  return Math.max(1, Math.min(MAX_CONTEXT_EVENT_LIMIT, Math.floor(parsed)));
}

interface DashboardChecklistItem extends ChecklistItem {
  taskTitle: string | null;
  taskGroupColor: string | null;
  taskOrder: number;
  taskStatus: string | null;
  taskGroupId: string | null;
  taskGroupOrder: number | null;
}

interface DashboardChecklistData {
  openChecklistItems: DashboardChecklistItem[];
  completedChecklistItems: DashboardChecklistItem[];
}

/** recordedAt of chats a schedule started before run times were kept (moved into trigger_runs). */
const UNKNOWN_RUN_AT = "0001-01-01T00:00:00.000Z";
const TASK_GIT_STATUS_NOT_CONFIGURED_ERROR = "Task working directory is not configured.";
const SESSION_WORKSPACE_NOT_CONFIGURED_ERROR = "Session workspace is not configured.";

const SESSION_WORKSPACE_BUSY_ERROR = "Cannot change workspace for a busy session.";
const SESSION_WORKSPACE_RESET_NOT_CONFIGURED_ERROR = "Linked task workspace is not configured.";
const SESSION_WORKTREE_SELECTION_UNAVAILABLE_ERROR = "No sibling worktrees are available for this session.";
const SESSION_WORKTREE_SELECTION_INVALID_ERROR = "Selected workspace is not a discovered sibling worktree.";

type SessionWorkspacePathState = "available" | "missing" | "unconfigured";

interface SessionWorkspaceWorktreePayload {
  cwd: string;
  workspaceKind: "main" | "linked";
  head: GitWorktreeHead;
  selected: boolean;
}

interface SessionWorkspaceDetailsPayload extends SessionWorkspaceSummaryPayload {
  sessionId: string;
  taskId?: string;
  source: SessionWorkspaceSource;
  pathState: SessionWorkspacePathState;
  warnings: SessionWorkspaceWarningPayload[];
  availableWorktrees: SessionWorkspaceWorktreePayload[];
  canResetToTask: boolean;
  runState: SessionRunState;
  gitStatus: TaskGitStatusResponse;
}

const AGENT_TEXT_MAX_LENGTH = 2_000;
/** One agent opened on its own gets its brief and report in full, short of a runaway value. */
const AGENT_DETAIL_TEXT_MAX_LENGTH = 200_000;

const AGENT_DISMISS_REFUSALS: Record<AgentDismissRefusal, { status: number; error: string }> = {
  unavailable: { status: 409, error: "The session is not loaded, so its agents cannot be dismissed right now" },
  "not-found": { status: 404, error: "This agent is no longer tracked for the session" },
  running: { status: 409, error: "This agent is working. Stop it first, then dismiss it" },
  refused: { status: 409, error: "The runtime did not remove the agent. Try again in a moment" },
};

function truncateAgentText(value: string | undefined, maxLength = AGENT_TEXT_MAX_LENGTH): string | undefined {
  if (value === undefined) return undefined;
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength)}… (truncated)`;
}

/** Truncate large free-text fields before returning a task over the wire. */
function truncateAgentTaskText(task: SessionAgentTask, maxLength = AGENT_TEXT_MAX_LENGTH): SessionAgentTask {
  return {
    ...task,
    prompt: truncateAgentText(task.prompt, maxLength),
    result: truncateAgentText(task.result, maxLength),
    latestResponse: truncateAgentText(task.latestResponse, maxLength),
    error: truncateAgentText(task.error, maxLength),
  };
}

function getChatDeliveryErrorStatus(error: unknown): number {
  if (isBridgeRestartingError(error)) return 503;
  if (error instanceof ChatMessageIdConflictError || error instanceof ChatSessionHandoffBusyError) return 409;
  const message = error instanceof Error ? error.message : String(error);
  // agent-text-audit: error (the Bridge's own error messages)
  if (/stalled|not accepting steering|\breconnecting\b|not busy|ended before steering/i.test(message)) return 409;
  return 500;
}

function sendSessionCapacityError(res: express.Response, error: unknown): boolean {
  if (!(error instanceof SessionCapacityError)) return false;
  res.set("Retry-After", String(error.retryAfterSeconds));
  res.status(429).json({
    error: error.message,
    code: error.code,
    details: {
      reason: error.reason,
      retryAfterSeconds: error.retryAfterSeconds,
      ...error.snapshot,
    },
  });
  return true;
}

function normalizeWorkspacePath(cwd?: string | null): string | undefined {
  const trimmed = cwd?.trim();
  return trimmed ? trimmed : undefined;
}

function getSessionRecordedCwd(ctx: AppContext, sessionId: string): string | undefined {
  const yamlPath = join(getCopilotHome(ctx), "session-state", sessionId, "workspace.yaml");
  try {
    if (!existsSync(yamlPath)) return undefined;
    return parseWorkspaceCwd(readFileSync(yamlPath, "utf-8"));
  } catch {
    return undefined;
  }
}

function buildSessionWorkspaceSummary(
  ctx: AppContext,
  sessionId: string,
  task?: Pick<Task, "cwd"> | null,
): SessionWorkspaceSummaryWithSource {
  const sessionOverride = ctx.sessionWorkspaceStore?.getWorkspace(sessionId);
  return composeSessionWorkspaceSummary(ctx, sessionId, {
    sessionOverride,
    overrideAvailability: getNeutralAwareAvailability(sessionOverride?.cwd, ctx.runtimePaths),
    recordedCwd: resolveNeutralAwareCwd(getSessionRecordedCwd(ctx, sessionId), ctx.runtimePaths),
    taskCwd: resolveAvailableWorkspaceCwd(task?.cwd),
  });
}

function toUnavailableGitStatus(cwd: string, error: string): TaskGitStatusResponse {
  return {
    status: "unavailable",
    cwd,
    error,
  };
}

function buildWorktreeChoices(
  gitStatus: TaskGitStatusResponse,
  selectedCwd?: string,
): SessionWorkspaceWorktreePayload[] {
  if (gitStatus.status !== "ok") return [];

  const primaryWorktreePath = normalizeWorkspacePath(gitStatus.worktreePath);

  const selected = selectedCwd ? normalizeWorkspacePathForComparison(selectedCwd) : undefined;
  const byPath = new Map<string, SessionWorkspaceWorktreePayload>();
  const addWorktree = (cwd: string, workspaceKind: "main" | "linked", head: GitWorktreeHead) => {
    const normalizedCwd = normalizeWorkspacePath(cwd);
    if (!normalizedCwd) return;
    const key = normalizeWorkspacePathForComparison(normalizedCwd);
    if (byPath.has(key)) return;
    byPath.set(key, {
      cwd: normalizedCwd,
      workspaceKind,
      head,
      selected: key === selected,
    });
  };

  if (primaryWorktreePath) {
    addWorktree(primaryWorktreePath, gitStatus.workspaceKind, gitStatus.head);
  }
  for (const sibling of gitStatus.siblingWorktrees) {
    addWorktree(
      sibling.worktreePath,
      sibling.workspaceKind,
      sibling.head,
    );
  }
  return [...byPath.values()];
}

async function readSessionWorkspaceGitStatus(
  summary: SessionWorkspaceSummaryPayload & { source: SessionWorkspaceSource },
): Promise<{ gitStatus: TaskGitStatusResponse; availableWorktrees: SessionWorkspaceWorktreePayload[]; pathState: SessionWorkspacePathState; warnings: SessionWorkspaceWarningPayload[] }> {
  const warnings: SessionWorkspaceWarningPayload[] = [];
  if (!summary.effectiveCwd) {
    return {
      gitStatus: {
        status: "not_configured",
        error: SESSION_WORKSPACE_NOT_CONFIGURED_ERROR,
      },
      availableWorktrees: [],
      pathState: "unconfigured",
      warnings,
    };
  }

  let pathState: SessionWorkspacePathState = "available";
  if (!existsSync(summary.effectiveCwd)) {
    pathState = "missing";
    warnings.push({
      code: summary.source === "session_workspace" ? "missing_pinned_workspace" : "missing_workspace",
      message: summary.source === "session_workspace"
        ? `Pinned session workspace does not exist: ${summary.effectiveCwd}`
        : `Workspace path does not exist: ${summary.effectiveCwd}`,
    });
  }

  const gitStatus = pathState === "missing"
    ? toUnavailableGitStatus(summary.effectiveCwd, warnings[0]!.message)
    : await readGitWorktreeStatus(summary.effectiveCwd).catch((error) =>
      toUnavailableGitStatus(summary.effectiveCwd!, error instanceof Error ? error.message : String(error)));

  let availableWorktrees = buildWorktreeChoices(gitStatus, summary.effectiveCwd);
  const shouldFallbackToTaskStatus = availableWorktrees.length === 0
    && !!summary.taskCwd
    && normalizeWorkspacePathForComparison(summary.taskCwd) !== normalizeWorkspacePathForComparison(summary.effectiveCwd);
  if (shouldFallbackToTaskStatus && existsSync(summary.taskCwd!)) {
    const taskGitStatus = await readGitWorktreeStatus(summary.taskCwd!).catch((error) =>
      toUnavailableGitStatus(summary.taskCwd!, error instanceof Error ? error.message : String(error)));
    availableWorktrees = buildWorktreeChoices(taskGitStatus, summary.effectiveCwd);
  }

  return {
    gitStatus,
    availableWorktrees,
    pathState,
    warnings,
  };
}

async function buildSessionWorkspaceDetails(
  ctx: AppContext,
  sessionId: string,
  task?: Task | null,
): Promise<SessionWorkspaceDetailsPayload> {
  const summary = buildSessionWorkspaceSummary(ctx, sessionId, task);
  const { gitStatus, availableWorktrees, pathState, warnings } = await readSessionWorkspaceGitStatus(summary);
  return {
    sessionId,
    taskId: task?.id,
    ...summary,
    pathState,
    warnings: [...(summary.warnings ?? []), ...warnings],
    availableWorktrees,
    canResetToTask: !!summary.taskCwd,
    ...getSessionStatus(ctx, sessionId),
    gitStatus,
  };
}

function resolveWorkspaceTask(ctx: AppContext, sessionId: string, requestedTaskId?: string): Task | undefined {
  const taskId = normalizeWorkspacePath(requestedTaskId);
  if (!taskId) {
    const linkedTasks = ctx.taskStore.listTasks?.().filter((task) => task.sessionIds.includes(sessionId)) ?? [];
    if (linkedTasks.length === 1) return linkedTasks[0];
    if (linkedTasks.length > 1) return undefined;
    return ctx.taskStore.findTaskBySessionId(sessionId);
  }
  const task = ctx.taskStore.getTask(taskId);
  if (!task) {
    throw new Error("Task not found");
  }
  if (!task.sessionIds.includes(sessionId)) {
    throw new Error("Task is not linked to session");
  }
  return task;
}

const SERVER_INSTANCE_ID = randomUUID();

class InvalidRecordingError extends Error {}

async function cleanupTranscriptionUpload(req: express.Request): Promise<void> {
  const dir = (req as express.Request & { _transcriptionTempDir?: string })._transcriptionTempDir;
  if (!dir) return;
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  delete (req as express.Request & { _transcriptionTempDir?: string })._transcriptionTempDir;
}

/** Length of an uploaded recording, read from its container without decoding any audio. */
async function getRecordingDurationSeconds(filePath: string): Promise<number> {
  const buffer = await readFile(filePath);
  if (!isOggOpus(buffer)) return parseWavDurationSeconds(buffer);
  try {
    const durationSeconds = oggOpusDurationSeconds(demuxOggOpus(buffer));
    if (durationSeconds <= 0) throw new OggOpusError("Uploaded Ogg Opus file does not contain audio.");
    return durationSeconds;
  } catch (error) {
    throw error instanceof OggOpusError ? new InvalidRecordingError(error.message) : error;
  }
}

function parseWavDurationSeconds(buffer: Buffer): number {
  if (buffer.length < 12 || buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new InvalidRecordingError("Uploaded audio must be a WAV or Ogg Opus file.");
  }

  let offset = 12;
  let byteRate: number | undefined;
  let dataSize: number | undefined;
  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString("ascii", offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    if (chunkStart + chunkSize > buffer.length) {
      throw new InvalidRecordingError("Uploaded WAV data is truncated.");
    }
    if (chunkId === "fmt ") {
      if (chunkSize < 16) {
        throw new InvalidRecordingError("Uploaded WAV format chunk is invalid.");
      }
      byteRate = buffer.readUInt32LE(chunkStart + 8);
    } else if (chunkId === "data") {
      dataSize = chunkSize;
    }
    offset = chunkStart + chunkSize + (chunkSize % 2);
  }

  if (byteRate === undefined || byteRate <= 0 || dataSize === undefined) {
    throw new InvalidRecordingError("Uploaded WAV file is missing required audio data.");
  }

  const durationSeconds = dataSize / byteRate;
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new InvalidRecordingError("Uploaded WAV file does not contain audio samples.");
  }
  return durationSeconds;
}

const MAX_MANAGEMENT_JOB_LOG_TAIL_BYTES = 64 * 1024;

class ManagementJobApiError extends Error {
  constructor(message: string, readonly statusCode = 400) {
    super(message);
    this.name = "ManagementJobApiError";
  }
}

function queryParamValues(value: unknown): string[] {
  const rawValues = Array.isArray(value) ? value : [value];
  return rawValues.flatMap((raw) => {
    if (raw === undefined || raw === null) return [];
    return String(raw).split(",");
  }).map((raw) => raw.trim()).filter(Boolean);
}

function parseManagementJobTypes(value: unknown): ManagementJobType[] | undefined {
  const values = queryParamValues(value);
  if (values.length === 0) return undefined;
  return values.map((value) => {
    if (!isManagementJobType(value)) {
      throw new ManagementJobApiError(`Unsupported management job type "${value}".`);
    }
    return value;
  });
}

function parseManagementJobStatuses(value: unknown): ManagementJobStatus[] | undefined {
  const values = queryParamValues(value);
  if (values.length === 0) return undefined;
  return values.map((value) => {
    if (!isManagementJobStatus(value)) {
      throw new ManagementJobApiError(`Unsupported management job status "${value}".`);
    }
    return value;
  });
}

function parsePositiveIntegerQuery(value: unknown, name: string, max: number, defaultValue: number): number;
function parsePositiveIntegerQuery(value: unknown, name: string, max: number): number | undefined;
function parsePositiveIntegerQuery(
  value: unknown,
  name: string,
  max: number,
  defaultValue?: number,
): number | undefined {
  const values = queryParamValues(value);
  if (values.length === 0) return defaultValue;
  const raw = values[0];
  if (!/^\d+$/.test(raw)) {
    throw new ManagementJobApiError(`${name} must be a positive integer.`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ManagementJobApiError(`${name} must be a positive integer.`);
  }
  return Math.min(parsed, max);
}

function parseNonNegativeIntegerQuery(value: unknown, name: string, max: number, defaultValue: number): number;
function parseNonNegativeIntegerQuery(value: unknown, name: string, max: number): number | undefined;
function parseNonNegativeIntegerQuery(
  value: unknown,
  name: string,
  max: number,
  defaultValue?: number,
): number | undefined {
  const values = queryParamValues(value);
  if (values.length === 0) return defaultValue;
  const raw = values[0];
  if (!/^\d+$/.test(raw)) {
    throw new ManagementJobApiError(`${name} must be a non-negative integer.`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ManagementJobApiError(`${name} must be a non-negative integer.`);
  }
  return Math.min(parsed, max);
}

function requireManagementJobStore(ctx: AppContext, res: express.Response): ManagementJobStore | null {
  const store = ctx.managementJobStore;
  if (!store) {
    res.status(503).json({ error: "Management job store is not available." });
    return null;
  }
  return store;
}

function managementJobConflictBody(
  message: string,
  job: ManagementJob,
  now: Date,
  staleAfterMs: number,
): { error: string; job: ReturnType<typeof toManagementJobSummaryResponse> } {
  return {
    error: message,
    job: toManagementJobSummaryResponse(job, { now, staleAfterMs }),
  };
}

function managementJobCancellationConflictBody(
  job: ManagementJob,
  now: Date,
  staleAfterMs: number,
): ReturnType<typeof managementJobConflictBody> {
  const target = job.status === "running" ? "running" : "terminal";
  return managementJobConflictBody(
    `Cannot cancel ${target} management jobs.`,
    job,
    now,
    staleAfterMs,
  );
}

export function createApiRouter(
  ctx: AppContext,
  services: ApiServices,
): express.Router {
  const router = express.Router();
  const annex = ctx.annex;
  function registerAnnexRoutes(annex: NonNullable<AppContext["annex"]>) {
    router.get("/annex", async (_req, res) => res.json(await annex.status()));
    for (const file of ["install-annex.ps1", "install-annex.sh"]) {
      router.get(`/annex/${file}`, (_req, res) => {
        res.download(fileURLToPath(new URL(`../../dist/${file}`, import.meta.url)), file);
      });
    }
    router.get("/annex/worker.tgz", (_req, res) => {
      res.download(fileURLToPath(new URL("../../dist/annex-worker.tgz", import.meta.url)), "annex-worker.tgz");
    });
    router.get("/annex/session/:id", (req, res) => {
      if (!annex.chat(req.params.id)) return res.status(404).json({ error: "Worker chat not found." });
      res.json(annex.location(req.params.id));
    });
    router.post("/annex/invite", async (req, res) => {
      if (rejectCrossSiteUiMutation(req, res, "Worker pairing")) return;
      res.set("Cache-Control", "no-store").json(await annex.invite());
    });
    router.post("/annex/:id/approve", (req, res) => {
      if (rejectCrossSiteUiMutation(req, res, "Worker approval")) return;
      if (req.body?.grant !== "execution") return res.status(400).json({ error: "Approve worker execution explicitly." });
      annex.approve(req.params.id);
      res.json({ ok: true });
    });
    router.post("/annex/:id/revoke", (req, res) => {
      if (rejectCrossSiteUiMutation(req, res, "Worker revocation")) return;
      annex.revoke(req.params.id);
      res.json({ ok: true });
    });
  }
  const {
    shutdownCoordinator,
    voiceRuntime, voiceGateway, transcriptionService, voiceJobManager, getBridgeGitRevisions,
    sessionStorageReader, copilotUsageReader, copilotQuotaReader, sessionList,
    deleteSessionWithOwnedState, resolveReadThroughActivityAt, emitReadStateChanged,
  } = services;
  router.use(createRequestTelemetryMiddleware(ctx.telemetryStore));

  // ── File upload (multipart) — must be before JSON body parser ──
  const uploadDirs = new WeakMap<object, string>();
  const uploadStorage = multer.diskStorage({
    destination: (req, _file, cb) => {
      const sessionId = req.body?.sessionId;
      if (!sessionId || !isCanonicalSessionId(sessionId)) {
        return cb(new Error("Valid sessionId is required"), "");
      }
      const filesDir = join(getCopilotHome(ctx), "session-state", sessionId, "files");
      mkdirSync(filesDir, { recursive: true });
      uploadDirs.set(req, filesDir);
      cb(null, filesDir);
    },
    filename: (req, file, cb) => {
      cb(null, deduplicateFilename(uploadDirs.get(req) as string, file.originalname));
    },
  });
  // Busboy rejects at >= fileSize; +1 lets an exact 10 MiB file match the client limit.
  const upload = multer({
    storage: uploadStorage,
    limits: { fileSize: 10 * 1024 * 1024 + 1 },
    defParamCharset: "utf8",
  });
  const transcribeUpload = multer({
    storage: multer.diskStorage({
      destination: (req, _file, cb) => {
        const dir = mkdtempSync(join(tmpdir(), "bridge-transcribe-"));
        (req as express.Request & { _transcriptionTempDir?: string })._transcriptionTempDir = dir;
        cb(null, dir);
      },
      filename: (_req, file, cb) => {
        cb(null, safeFileName(file.originalname, "voice-input.wav"));
      },
    }),
    limits: { fileSize: 25 * 1024 * 1024 },
  });

  router.post("/upload", (req, res, next) => {
    upload.single("file")(req, res, (err) => {
      if (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return res.status(400).json({ error: msg });
      }
      if (!req.file) {
        return res.status(400).json({ error: "No file provided" });
      }
      console.log(`[web] [${(req.body?.sessionId ?? "").slice(0, 8)}] Uploaded: ${req.file.filename} (${req.file.mimetype}, ${req.file.size} bytes)`);
      res.json({
        displayName: req.file.filename,
        mimeType: req.file.mimetype,
        size: req.file.size,
      });
    });
  });

  router.post("/transcribe", (req, res) => {
    transcribeUpload.single("audio")(req, res, async (err) => {
      if (err) {
        await cleanupTranscriptionUpload(req);
        const msg = err instanceof Error ? err.message : String(err);
        return res.status(400).json({ error: msg });
      }
      if (!req.file) {
        await cleanupTranscriptionUpload(req);
        return res.status(400).json({ error: "No audio file provided" });
      }

      try {
        const status = transcriptionService.getStatus();
        if (!status.available) {
          return res.status(503).json({ error: status.reason ?? "Voice input is unavailable." });
        }

        const durationSeconds = await getRecordingDurationSeconds(req.file.path);
        if (durationSeconds > status.maxDurationSeconds) {
          return res.status(400).json({ error: `Audio exceeds ${status.maxDurationSeconds} seconds.` });
        }

        const result = await transcriptionService.transcribe({ filePath: req.file.path });
        console.log(`[web] Transcribed voice input via ${result.provider}`);
        return res.json(result);
      } catch (error) {
        return res.status(error instanceof InvalidRecordingError ? 400 : 500).json({
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        await cleanupTranscriptionUpload(req);
      }
    });
  });

  router.get("/transcribe/status", (_req, res) => {
    try {
      res.json(transcriptionService.getStatus());
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.post("/voice-jobs", (req, res) => {
    transcribeUpload.single("audio")(req, res, async (err) => {
      if (err) {
        await cleanupTranscriptionUpload(req);
        const msg = err instanceof Error ? err.message : String(err);
        return res.status(400).json({ error: msg });
      }
      if (!req.file) {
        await cleanupTranscriptionUpload(req);
        return res.status(400).json({ error: "No audio file provided" });
      }

      const composerKey = String(req.body?.composerKey ?? "").trim();
      const taskId = String(req.body?.taskId ?? "").trim() || undefined;
      const sessionId = String(req.body?.sessionId ?? "").trim() || undefined;
      const rawSessionOptions = String(req.body?.sessionOptions ?? "").trim();
      const rawMode = String(req.body?.mode ?? "").trim();
      if (!composerKey) {
        await cleanupTranscriptionUpload(req);
        return res.status(400).json({ error: "composerKey is required" });
      }
      const mode = decodeSendMode(rawMode);
      if (rawMode && !mode) {
        await cleanupTranscriptionUpload(req);
        return res.status(400).json({ error: INVALID_SEND_MODE });
      }

      try {
        let sessionOptions: SessionCreationOptions | undefined;
        if (rawSessionOptions) {
          if (sessionId) {
            return res.status(400).json({ error: "sessionOptions only apply when creating a draft session" });
          }
          let parsedSessionOptions: unknown;
          try {
            parsedSessionOptions = JSON.parse(rawSessionOptions);
          } catch {
            return res.status(400).json({ error: "sessionOptions must be valid JSON" });
          }
          const resolved = await resolveSessionCreationOptions(parsedSessionOptions);
          if (resolved.error) {
            return res.status(resolved.status ?? 400).json({ error: resolved.error });
          }
          sessionOptions = resolved.options;
        }

        const status = transcriptionService.getStatus();
        if (!status.available) {
          return res.status(503).json({ error: status.reason ?? "Voice input is unavailable." });
        }

        const durationSeconds = await getRecordingDurationSeconds(req.file.path);
        if (durationSeconds > status.maxDurationSeconds) {
          return res.status(400).json({ error: `Audio exceeds ${status.maxDurationSeconds} seconds.` });
        }

        const job = await voiceJobManager.acceptVoiceJob({
          composerKey,
          taskId,
          targetSessionId: sessionId,
          sourceFilePath: req.file.path,
          originalFilename: req.file.originalname,
          ...(mode ? { mode } : {}),
          ...(sessionOptions && Object.keys(sessionOptions).length > 0 ? { sessionOptions } : {}),
          compare: isWebClientRequest(req.headers),
        });
        return res.status(202).json(job);
      } catch (error) {
        return res.status(error instanceof InvalidRecordingError ? 400 : 500).json({
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        await cleanupTranscriptionUpload(req);
      }
    });
  });

  router.get("/voice-jobs/latest", (req, res) => {
    const composerKey = String(req.query.composerKey ?? "").trim();
    if (!composerKey) {
      return res.status(400).json({ error: "composerKey is required" });
    }

    const job = voiceJobManager.findLatestRelevantForComposer(composerKey);
    if (!job) {
      return res.status(404).json({ error: "Voice job not found" });
    }
    res.json(job);
  });

  router.get("/voice-jobs/open", (_req, res) => {
    res.json(voiceJobManager.listOpenVoiceJobs());
  });

  router.get("/voice-jobs/:id", (req, res) => {
    const job = voiceJobManager.getVoiceJob(req.params.id);
    if (!job) {
      return res.status(404).json({ error: "Voice job not found" });
    }
    res.json(job);
  });

  router.post("/voice-jobs/:id/recovered", async (req, res) => {
    const job = await voiceJobManager.markRecovered(req.params.id);
    if (!job) {
      return res.status(404).json({ error: "Voice job not found" });
    }
    res.json(job);
  });

  router.get("/voice-jobs/:id/recording", (req, res) => {
    const recordingPath = voiceJobManager.getRecordingPath(req.params.id);
    if (!recordingPath) return res.status(404).json({ error: "Voice job not found" });
    res.sendFile(recordingPath, { dotfiles: "allow", headers: { "Cache-Control": "no-store" } }, (error) => {
      if (error && !res.headersSent) res.status(404).json({ error: "The recording is no longer available." });
    });
  });

  // Files the user picked on their device for a live browser view's chooser; see browser-live.ts.
  router.post("/browser/live/files", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Live browser file")) return;
    const live = getBrowserRuntime(ctx).live;
    const id = typeof req.query.chooser === "string" ? req.query.chooser : "";
    // Decided once: by the upload's end, or by a connection that went away before it.
    let settled = false;
    let claim: Awaited<ReturnType<typeof live.claimFileChooser>>;
    const discard = async (): Promise<void> => {
      live.releaseFileChooser(id);
      if (claim) await rm(claim.folder, { recursive: true, force: true }).catch(() => undefined);
    };
    res.on("close", () => {
      if (settled) return;
      settled = true;
      void discard();
    });
    claim = await live.claimFileChooser(id).catch(() => undefined);
    if (settled) {
      // The connection went away while the folder was being made.
      await discard();
      return;
    }
    if (!claim) {
      settled = true;
      res.status(409).json({ error: "The page is no longer asking for a file. Use its button again." });
      return;
    }
    const folder = claim.folder;
    const names = new Set<string>();
    multer({
      storage: multer.diskStorage({
        destination: (_req, _file, cb) => cb(null, folder),
        filename: (_req, file, cb) => cb(null, liveFileName(file.originalname, names)),
      }),
      // A phone's file names are often not ASCII.
      defParamCharset: "utf8",
      limits: { files: claim.multiple ? BROWSER_LIVE_FILE_LIMITS.files : 1, fileSize: BROWSER_LIVE_FILE_LIMITS.bytes },
    }).array("files")(req, res, async (error) => {
      if (settled) return;
      settled = true;
      const files = Array.isArray(req.files) ? req.files : [];
      // What was sent is at fault, and the chooser stays open for another try.
      const refused = error ? (error instanceof Error ? error.message : String(error)) : files.length === 0 ? "No file was sent." : undefined;
      const gone = refused === undefined ? await live.chooseFiles(id, files.map((file) => file.path)) : undefined;
      if (gone?.ok) {
        res.json({ files: files.length });
        return;
      }
      await discard();
      // 409: the page no longer takes files for this chooser, whatever is sent.
      res.status(gone ? 409 : 400).json({ error: gone?.error ?? refused });
    });
  });

  // JSON body parser — after upload route so multipart isn't rejected
  router.use(express.json({ limit: "20mb" }));
  router.use(createApiJsonErrorHandler());
  if (annex) registerAnnexRoutes(annex);

  if (ctx.helmThinker) router.use("/helm", createHelmThinkerRouter(ctx.helmThinker));
  if (ctx.helm) router.use("/helm", createHelmRouter(ctx.helm));
  router.use("/voice", createVoiceRouter(voiceGateway));

  const MAX_EXTERNAL_USE_SESSION_IDS = 500;

  /** A big delete outlives its HTTP response, so a retry can arrive while the first run goes on. */
  const taskDeletionsInFlight = new Set<string>();

  function setSessionArchived(sessionId: string, archived: boolean) {
    ctx.sessionMetaStore.setArchived(sessionId, archived);
    ctx.globalBus.emit({ type: "session:archived", sessionId, archived });
  }

  // Every task the browser receives goes through these, so it never sees the full session ID list.
  function toClientTaskResponse<T extends Task>(task: T) {
    return toClientTask(task, ctx.taskStore.listTaskSessionSummaries(task.id).get(task.id));
  }

  function toClientTasks<T extends TaskWithoutSessions>(tasks: T[]) {
    const summaries = ctx.taskStore.listTaskSessionSummaries();
    return tasks.map((task) => toClientTask(task, summaries.get(task.id)));
  }

  /** Delete-dialog counts; also polled for progress while a delete runs. */
  function buildTaskDeletionPreview(taskId: string) {
    const counts = ctx.taskStore.getTaskSessionCounts(taskId);
    const sessionIds = ctx.taskStore.listSessionIdsForTask(taskId);
    // Deferred work doesn't block: an explicit delete already cancels a session's deferred work.
    const busySessionIds = sessionIds.filter((id) => ctx.sessionManager.isSessionBusy(id));
    return {
      sessionCount: counts.total,
      archivedCount: counts.archived,
      unarchivedCount: counts.total - counts.archived,
      sharedSessionCount: counts.shared,
      busySessionIds,
      triggerCount: ctx.triggerStore?.list({ taskId, includeInactive: true }).length ?? 0,
      fingerprint: createHash("sha1").update([...sessionIds].sort().join("\n")).digest("hex"),
    };
  }

  // ── Session routes ──────────────────────────────────────────────

  registerHomeRoutes(router, ctx, () => sessionList.read());
  if (ctx.calendarStore) registerCalendarRoutes(router, { ...ctx, calendarStore: ctx.calendarStore });
  if (ctx.taskPageStore) registerTaskPageRoutes(router, { ...ctx, taskPageStore: ctx.taskPageStore });

  router.get("/sessions", async (req, res) => {
    try {
      const includeArchived = req.query.includeArchived === "true";
      const rows = await timeRequestOperation(
        res,
        "sessions.enrichedList",
        () => sessionList.base(includeArchived),
        { includeArchived },
      );
      // Yield a tick to see a gone client; use the socket, req.destroyed is true after a body read.
      await new Promise((resolve) => setImmediate(resolve));
      if (res.destroyed || req.socket.destroyed) return;
      const sessions = await timeRequestOperation(res, "sessions.overlay", () => sessionList.overlay(rows, includeArchived));
      res.json({ sessions });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  router.get("/sessions/:id/summary", async (req, res) => {
    if (!isCanonicalSessionId(req.params.id)) return res.status(400).json({ error: "Valid sessionId is required" });
    try {
      res.json({ sessions: await sessionList.readSessions([req.params.id], "lookup") });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  router.post("/sessions/external-use", async (req, res) => {
    const body = isRecord(req.body) ? req.body : null;
    if (!body || !Array.isArray(body.sessionIds)) {
      return res.status(400).json({ error: "sessionIds must be an array" });
    }
    if (body.sessionIds.length > MAX_EXTERNAL_USE_SESSION_IDS) {
      return res.status(400).json({
        error: `sessionIds must contain at most ${MAX_EXTERNAL_USE_SESSION_IDS} entries`,
      });
    }
    const sessionIds = [...new Set(body.sessionIds)];
    if (!sessionIds.every((sessionId): sessionId is string =>
      typeof sessionId === "string" && isCanonicalSessionId(sessionId))) {
      return res.status(400).json({ error: "sessionIds must contain valid session IDs" });
    }
    res.json(await ctx.sessionManager.getExternalSessionUse(sessionIds));
  });

  // GET /busy — what a pending restart is waiting for. The launcher polls it while one is pending.
  router.get("/busy", (_req, res) => {
    const sessions = ctx.sessionManager.getSessionActivity();
    const blockers = getRestartBlockers(ctx);
    res.json({
      busy: blockers.sessions + blockers.jobs + (blockers.operations ?? 0) > 0,
      count: blockers.sessions + blockers.jobs + (blockers.operations ?? 0),
      jobs: blockers.jobs,
      operations: blockers.operations ?? 0,
      sessionIds: sessions.map((s) => s.id),
      sessions,
      backgroundOperations: Math.max(0, blockers.sessions - sessions.length),
      agentBackend: ctx.sessionManager.getBackendStatus(),
    });
  });

  router.get("/health", (_req, res) => {
    res.json({
      ok: true,
      agentBackend: ctx.sessionManager.getBackendStatus(),
      ...(ctx.docsIndex ? { docsFts: ctx.docsIndex.getFtsHealth() } : {}),
    });
  });

  router.get("/copilot-usage", async (req, res) => {
    try {
      const refresh = req.query.refresh === "1";
      const range = normalizeCopilotUsageRangeKey(req.query.range);
      const taskId = typeof req.query.taskId === "string" ? req.query.taskId.trim() : "";
      let sessionIds: readonly string[] | undefined;
      if (taskId) {
        const task = ctx.taskStore.getTask(taskId);
        if (!task) {
          res.status(404).json({ error: "Task not found" });
          return;
        }
        sessionIds = task.sessionIds;
      } else if (req.query.sessions === "none") {
        sessionIds = [];
      }
      const summary = await timeRequestOperation(
        res,
        "copilot-usage.readSummary",
        () => copilotUsageReader.readSummary({ refresh, sessionIds, range }),
        { refresh, taskId: taskId || undefined, sessionCount: sessionIds?.length, range },
      );
      const serialized = serializeCopilotUsageSummary(summary);
      res.json(serialized);
    } catch (err) {
      console.error("[copilot-usage] Error:", err);
      res.status(500).json({
        error: err instanceof Error ? err.message : "Unable to read local Copilot usage history.",
      });
    }
  });

  // GET /model-ab-test — the running side-by-side comparison: wins, ties and cost per arm.
  router.get("/model-ab-test", async (_req, res) => {
    try {
      const report = await ctx.modelComparisons?.report() ?? EMPTY_MODEL_AB_TEST_REPORT;
      res.json(report);
    } catch (err) {
      console.error("[model-comparison] Error:", err);
      res.status(500).json({ error: err instanceof Error ? err.message : "Unable to read the model comparison." });
    }
  });

  // POST /model-ab-test/rejudge — re-scores the running test's judged pairs with today's judges.
  router.post("/model-ab-test/rejudge", (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Re-judging model comparisons")) return;
    const progress = ctx.modelComparisons?.rejudge();
    if (!progress) return res.status(409).json({ error: "No comparison is running." });
    res.status(202).json({ rejudge: progress });
  });

  // POST /model-comparisons/:id/combine — hands Y's answer to X, on X's or Y's model (`keep`).
  router.post("/model-comparisons/:id/combine", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Combining a model comparison")) return;
    try {
      const keep = isRecord(req.body) ? req.body.keep : undefined;
      if (keep !== "x" && keep !== "y") return res.status(400).json({ error: "keep must be x or y" });
      const comparison = await ctx.modelComparisons?.combine(req.params.id, keep);
      if (!comparison) return res.status(409).json({ error: "This pair can't be combined." });
      res.json({ comparison });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // POST /model-comparisons/:id/dismiss — closes the pair for the user without combining.
  router.post("/model-comparisons/:id/dismiss", (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Dismissing a model comparison")) return;
    const sessionId = isRecord(req.body) ? req.body.sessionId : undefined;
    if (typeof sessionId !== "string" || !isCanonicalSessionId(sessionId)) return res.status(400).json({ error: "Valid sessionId is required" });
    const comparison = ctx.modelComparisons?.dismiss(req.params.id, sessionId);
    if (!comparison) return res.status(409).json({ error: "This pair can't be dismissed." });
    res.json({ comparison });
  });

  // GET /model-comparisons/by-session/:id — the pair a chat belongs to, as that chat sees it.
  router.get("/model-comparisons/by-session/:id", (req, res) => {
    if (!isCanonicalSessionId(req.params.id)) return res.status(400).json({ error: "Valid sessionId is required" });
    res.json({ comparison: ctx.modelComparisons?.view(req.params.id) ?? null });
  });

  // POST /model-comparisons/:id/vote — the user's pick between the two chats of a pair.
  router.post("/model-comparisons/:id/vote", (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Voting on a model comparison")) return;
    const { sessionId, winner } = isRecord(req.body) ? req.body : {};
    if (typeof sessionId !== "string" || !isCanonicalSessionId(sessionId)) {
      return res.status(400).json({ error: "Valid sessionId is required" });
    }
    if (winner !== "x" && winner !== "y" && winner !== "tie") {
      return res.status(400).json({ error: "winner must be x, y or tie" });
    }
    const comparison = ctx.modelComparisons?.vote(req.params.id, sessionId, winner);
    if (!comparison) return res.status(404).json({ error: "Comparison not found" });
    res.json({ comparison });
  });

  // GET /chat-grades — matching chats, graded count, the grading run and label counts per model.
  router.get("/chat-grades", async (req, res) => {
    const parsed = parseChatGradesFilters(req.query);
    if ("error" in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    if (!ctx.chatGrades) {
      res.status(503).json({ error: "Grading is not available on this server." });
      return;
    }
    try {
      res.json(await ctx.chatGrades.view(parsed.filters));
    } catch (err) {
      console.error("[chat-grades] Error:", err);
      res.status(500).json({ error: err instanceof Error ? err.message : "Unable to read chat grades." });
    }
  });

  // GET /chat-grades/units — graded chats' units and context; excerpts on request.
  router.get("/chat-grades/units", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const parsed = parseChatGradesFilters(req.query);
    if ("error" in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const excerpts = req.query.excerpts === "1" || req.query.excerpts === "true";
    const named = parsed.filters.sessionIds?.length ?? 0;
    if (excerpts && (named === 0 || named > CHAT_GRADES_MAX_EXCERPT_CHATS)) {
      res.status(400).json({ error: `Name 1 to ${CHAT_GRADES_MAX_EXCERPT_CHATS} chats to read excerpts.` });
      return;
    }
    if (!ctx.chatGrades) {
      res.status(503).json({ error: "Grading is not available on this server." });
      return;
    }
    try {
      res.json(await ctx.chatGrades.units(parsed.filters, { excerpts }));
    } catch (err) {
      console.error("[chat-grades] Error:", err);
      res.status(500).json({ error: err instanceof Error ? err.message : "Unable to read chat grades." });
    }
  });

  // POST /chat-grades/runs — grades ungraded matching chats (all with `regrade`); one at a time.
  router.post("/chat-grades/runs", async (req, res) => {
    const parsed = parseChatGradesFilters(req.body ?? {});
    if ("error" in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    if (!ctx.chatGrades) {
      res.status(503).json({ error: "Grading is not available on this server." });
      return;
    }
    try {
      const outcome = await ctx.chatGrades.startRun(parsed.filters, req.body?.regrade === true);
      if (outcome === "running") {
        res.status(409).json({ error: "Grading is already running." });
        return;
      }
      res.status(outcome === "started" ? 202 : 200).json(ctx.chatGrades.status());
    } catch (err) {
      console.error("[chat-grades] Error:", err);
      res.status(500).json({ error: err instanceof Error ? err.message : "Unable to start grading." });
    }
  });

  // GET /copilot-usage/quota — live account counter; an RPC error degrades to available:false.
  router.get("/copilot-usage/quota", async (req, res) => {
    const refresh = req.query.refresh === "1";
    try {
      const status = await timeRequestOperation(
        res,
        "copilot-usage.readQuota",
        () => copilotQuotaReader.read({ refresh }),
        { refresh },
      );
      res.json(status);
    } catch (err) {
      res.json({
        available: false,
        fetchedAt: new Date().toISOString(),
        identity: null,
        primary: null,
        snapshots: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // GET /copilot-accounts — signed-in Copilot accounts (never their tokens) and the active one.
  router.get("/copilot-accounts", async (_req, res) => {
    try {
      res.json(await ctx.sessionManager.listCopilotAccounts());
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // A turn in progress keeps the runtime that started it.
  router.post("/copilot-accounts/switch", async (req, res) => {
    const id = typeof req.body?.id === "string" ? req.body.id.trim() : "";
    if (!id) {
      res.status(400).json({ error: "id is required" });
      return;
    }
    try {
      res.json(await ctx.sessionManager.switchCopilotAccount(id));
    } catch (err) {
      if (err instanceof CopilotAccountSwitchError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      // Discard any quota read that started before the account changed.
      copilotQuotaReader.invalidate?.();
    }
  });

  // ifIdle (restart): shut down only when nothing is in flight.
  router.post("/shutdown", async (req, res) => {
    if (ctx.isStaging) return res.status(404).json({ error: "Not available in staging" });
    const body = req.body as { deadlineUnixMs?: unknown; ifIdle?: unknown } | undefined;
    if (body?.ifIdle === true) {
      const busyResponse = () => res.status(409).json({ ok: false, busy: true, ...getRestartBlockers(ctx) });
      const hasWork = () => {
        const blockers = getRestartBlockers(ctx);
        return blockers.sessions + blockers.jobs + (blockers.operations ?? 0) > 0;
      };
      if (hasWork()) return busyResponse();
      try {
        if (!await ctx.sessionManager.isRuntimeIdle()) return busyResponse();
      } catch (error) {
        console.error("[restart] Could not confirm runtime idle:", error);
        return res.status(503).json({ error: "Runtime idle could not be confirmed." });
      }
      // Work may have arrived meanwhile; no await may separate this check from shutdown.
      if (hasWork()) return busyResponse();
    }
    console.log("[web] Graceful shutdown requested via API");
    res.json({ ok: true, message: "Shutting down..." });
    const requestedDeadline = Number(body?.deadlineUnixMs);
    void shutdownCoordinator.request(
      "API shutdown requested",
      Number.isFinite(requestedDeadline) && requestedDeadline > 0
        ? requestedDeadline
        : undefined,
    );
  });

  router.post("/device/hibernate", (req, res) => {
    if (ctx.isStaging) return res.status(404).json({ error: "Not available in staging" });

    const rawDelay = (req.body as { delayMinutes?: unknown } | undefined)?.delayMinutes;
    const delayMinutes = rawDelay === undefined || rawDelay === null ? 0 : Number(rawDelay);
    if (!HIBERNATE_DELAY_MINUTES.includes(delayMinutes as (typeof HIBERNATE_DELAY_MINUTES)[number])) {
      return res.status(400).json({
        error: `delayMinutes must be one of: ${HIBERNATE_DELAY_MINUTES.join(", ")}.`,
      });
    }

    let hibernateCommand: DeviceHibernateCommand;
    try {
      hibernateCommand = getDeviceHibernateCommand();
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }

    if (delayMinutes <= 0) {
      // Immediate: cancel any scheduled hibernation, then fire after the response flushes.
      cancelHibernate();
      disarmHibernateOnIdle();
      console.log("[device] Hibernate requested via API (immediate)");
      res.on("finish", () => {
        setTimeout(() => {
          void requestDeviceHibernate(hibernateCommand).catch((error) => {
            console.error("[device] Hibernate request failed:", error);
          });
        }, 250);
      });
      return res.status(202).json({
        ok: true,
        pending: false,
        scheduledAt: null,
        delayMs: null,
        onIdle: getHibernateOnIdleStatus(),
        message: "Hibernate requested. This device may sleep shortly.",
      });
    }

    const status = scheduleHibernate(hibernateCommand, delayMinutes * 60_000);
    console.log(`[device] Hibernate scheduled via API in ${delayMinutes} minute(s)`);
    return res.status(202).json({
      ok: true,
      ...status,
      onIdle: getHibernateOnIdleStatus(),
      message: `Hibernate scheduled in ${delayMinutes} minute${delayMinutes === 1 ? "" : "s"}. The device will sleep then unless cancelled.`,
    });
  });

  router.get("/device/hibernate", (_req, res) => {
    res.json({ ...getHibernateStatus(), onIdle: getHibernateOnIdleStatus() });
  });

  // Arm/disarm hibernate-on-idle; it disarms before hibernating and survives restarts.
  router.post("/device/hibernate/on-idle", (req, res) => {
    if (ctx.isStaging) return res.status(404).json({ error: "Not available in staging" });

    const body = req.body as { enabled?: unknown; graceMinutes?: unknown } | undefined;
    const rawEnabled = body?.enabled;
    if (rawEnabled !== undefined && typeof rawEnabled !== "boolean") {
      return res.status(400).json({ error: "enabled must be a boolean." });
    }
    const enabled = rawEnabled ?? true;

    if (!enabled) {
      const disarmed = disarmHibernateOnIdle();
      console.log(`[device] Hibernate-on-idle disarm requested via API (disarmed=${disarmed})`);
      return res.json({
        ok: true,
        disarmed,
        ...getHibernateOnIdleStatus(),
        message: disarmed
          ? "Hibernate on idle turned off."
          : "Hibernate on idle was not armed.",
      });
    }

    const rawGrace = body?.graceMinutes;
    const graceMinutes = rawGrace === undefined || rawGrace === null
      ? DEFAULT_HIBERNATE_IDLE_GRACE_MINUTES
      : Number(rawGrace);
    if (!HIBERNATE_IDLE_GRACE_MINUTES.includes(graceMinutes as (typeof HIBERNATE_IDLE_GRACE_MINUTES)[number])) {
      return res.status(400).json({
        error: `graceMinutes must be one of: ${HIBERNATE_IDLE_GRACE_MINUTES.join(", ")}.`,
      });
    }

    let idleHibernateCommand: DeviceHibernateCommand;
    try {
      idleHibernateCommand = getDeviceHibernateCommand();
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }

    const status = armHibernateOnIdleForServer(ctx, idleHibernateCommand, graceMinutes * 60_000);
    console.log(
      `[device] Hibernate-on-idle armed via API (grace=${graceMinutes}m, active=${status.activeSessions})`,
    );
    return res.status(202).json({
      ok: true,
      disarmed: false,
      ...status,
      message: graceMinutes > 0
        ? `Hibernate on idle armed. The device will sleep after ${graceMinutes} minute${graceMinutes === 1 ? "" : "s"} with no active sessions.`
        : "Hibernate on idle armed. The device will sleep once every session is idle.",
    });
  });

  router.post("/device/hibernate/cancel", (_req, res) => {
    if (ctx.isStaging) return res.status(404).json({ error: "Not available in staging" });
    const cancelled = cancelHibernate();
    console.log(`[device] Hibernate cancel requested via API (cancelled=${cancelled})`);
    res.json({ ok: true, cancelled, ...getHibernateStatus(), onIdle: getHibernateOnIdleStatus() });
  });

  // GET /restart-status — the pending restart and what it is waiting for, for the UI only
  router.get("/restart-status", async (_req, res) => {
    try {
      const dataDir = ctx.runtimePaths?.dataDir;
      if (!dataDir) return res.status(503).json({ error: "Bridge runtime paths are not available." });
      const status = await readRestartStatus(dataDir);
      res.json({
        ...status,
        pending: status.phase !== "idle",
        waitingOn: { ...getRestartBlockers(ctx), sessionIds: ctx.sessionManager.getLifecycleBlockingSessionIds() },
        serverInstanceId: SERVER_INSTANCE_ID,
      });
    } catch (error) {
      console.error("[restart] Failed to read restart status:", error);
      res.status(500).json({ error: "Restart status could not be read." });
    }
  });

  router.get("/server/runtime-status", (_req, res) => {
    res.json({
      fetchedAt: new Date().toISOString(),
      serverInstanceId: SERVER_INSTANCE_ID,
      pid: process.pid,
      uptimeSeconds: Math.floor(process.uptime()),
      isStaging: ctx.isStaging === true,
      sourceManagementAvailable: ctx.isStaging !== true && isBridgeSourceManagementAvailable(
        ctx.runtimePaths?.env ?? process.env,
        BRIDGE_TOOLS_REPO_ROOT,
      ),
      agentBackend: ctx.sessionManager.getBackendStatus(),
      ...ctx.sessionManager.getRuntimeActivity(),
    });
  });

  router.post("/server/cache/evict-idle", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Idle cache eviction")) return;
    try {
      const result = await ctx.sessionManager.evictIdleCachedSessions();
      res.json({ ok: true, ...result });
    } catch (error) {
      console.error("[management] Idle cache eviction failed:", error);
      res.status(500).json({ error: "Failed to evict idle cached sessions." });
    }
  });

  // Restart waits for idle; repeat asks join it. force stops now; resume continues runs after.
  router.post("/server/restart", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Bridge restart")) return;
    if (ctx.isStaging) return res.status(404).json({ error: "Bridge restart is not available in staging previews." });

    const dataDir = ctx.runtimePaths?.dataDir;
    if (!dataDir) return res.status(503).json({ error: "Bridge runtime paths are not available." });

    const body = req.body as { force?: unknown; resume?: unknown } | undefined;
    const forced = body?.force === true;
    const resume = body?.resume === true;
    if (resume && !forced) {
      return res.status(400).json({ error: "resume requires force=true." });
    }
    const deferredPromptStore = ctx.deferredPromptStore;
    if (resume && deferredPromptStore === undefined) {
      return res.status(503).json({ error: "Deferred prompt persistence is not available." });
    }

    try {
      await requestRestart(dataDir, { validationMode: "operational", source: "settings_ui" });
    } catch (error) {
      return res.status(500).json({
        error: "Restart signal could not be written.",
        details: error instanceof Error ? error.message : String(error),
      });
    }
    ctx.globalBus.emit({ type: "server:restart-changed" });
    if (!forced) return res.status(202).json({ ok: true, waitingOn: getRestartBlockers(ctx) });

    // Resume prompts are stored before shutdown starts this tick; only the next server sends them.
    const interruptedRuns = ctx.sessionManager.getActiveRuns();
    let resumingRuns = 0;
    try {
      if (resume && deferredPromptStore) {
        resumingRuns = queueRestartRecoveryPrompts({ deferredPromptStore, globalBus: ctx.globalBus }, interruptedRuns);
      } else {
        // Else a run whose abort outlasts shutdown keeps its marker and resumes at next boot.
        for (const run of interruptedRuns) ctx.interruptedRunStore?.clear(run.sessionId);
      }
    } catch (error) {
      console.error("[management] Failed to queue restart recovery prompts:", error);
      return res.status(500).json({
        error: "Restart recovery prompts could not be queued.",
        details: error instanceof Error ? error.message : String(error),
      });
    }
    console.warn(`[management] Restart now: stopping with ${interruptedRuns.length} active run(s).`);
    res.status(202).json({
      ok: true,
      forced: true,
      abortedRuns: interruptedRuns.length,
      ...(resume ? { resumingRuns } : {}),
    });
    void shutdownCoordinator.request("Restart now requested");
  });

  // GET /status-stream — global SSE for session lifecycle events
  router.get("/status-stream", (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.flushHeaders?.();

    let closed = false;

    const heartbeat = setInterval(() => {
      if (closed || res.writableEnded) return;
      try { res.write(`: heartbeat\n\n`); } catch { close(); }
    }, 15_000);

    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsub();
      if (!res.writableEnded) res.end();
    };

    const unsub = ctx.globalBus.subscribe((event) => {
      if (closed || res.writableEnded) return;
      try { res.write(`data: ${JSON.stringify(event)}\n\n`); } catch { close(); }
    });

    try { res.write(`: connected\n\n`); }
    catch { close(); }

    res.on("error", () => { close(); });
    req.on("close", () => { close(); });
  });

  // Images inline, rest download; ?inline shows PDF/media, HTML/SVG sandboxed; ?download always.
  function sendSessionFile(req: express.Request, res: express.Response, file: Result<ResolvedOutboundAttachment>): void {
    if (!file.ok) {
      res.status(file.error.includes("unsafe") ? 403 : 404).json({ error: file.error });
      return;
    }
    const { filePath, displayName, mimeType, inline } = file.value;
    const onSendError = (err: NodeJS.ErrnoException | null) => {
      if (!err || res.headersSent) return;
      const statusCode = (err as NodeJS.ErrnoException & { statusCode?: number }).statusCode;
      res.setHeader("Cache-Control", "no-store");
      res.status(typeof statusCode === "number" ? statusCode : 500).json({ error: err.message });
    };
    res.type(mimeType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    const shown = req.query.inline !== undefined;
    const sandboxed = shown && isActiveDocumentAttachment(mimeType);
    const viewable = shown && isBrowserViewableAttachment(mimeType);
    if (req.query.download !== undefined || !(inline || sandboxed || viewable)) {
      res.download(filePath, displayName, { dotfiles: "allow" }, onSendError);
      return;
    }
    if (sandboxed) setHtmlSandboxHeaders(res);
    res.sendFile(filePath, {
      dotfiles: "allow",
      ...(sandboxed ? {} : { headers: { "Cache-Control": "private, max-age=3600" } }),
    }, onSendError);
  }

  /** A file name from the URL that names one file in a folder and nothing above it. */
  function sessionFileName(value: unknown): string | undefined {
    const name = String(value ?? "").trim();
    return name && basename(name) === name && !name.includes("..") ? name : undefined;
  }

  router.get("/sessions/:id/attachments", async (req, res) => {
    if (!isCanonicalSessionId(req.params.id)) {
      return res.status(400).json({ error: "Valid sessionId is required" });
    }
    try {
      const payload = await listSessionAttachments(getCopilotHome(ctx), req.params.id);
      return res.json(payload);
    } catch (error) {
      return res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  router.get("/sessions/:id/attachments/:attachmentId", (req, res) => {
    if (!isCanonicalSessionId(req.params.id)) {
      return res.status(400).json({ error: "Valid sessionId is required" });
    }
    const attachmentId = sessionFileName(req.params.attachmentId);
    if (!attachmentId) {
      return res.status(400).json({ error: "attachmentId is invalid" });
    }
    return sendSessionFile(req, res, resolveOutboundAttachment(getCopilotHome(ctx), req.params.id, attachmentId));
  });

  // History drops sent images' bytes, so the chat shows the upload's copy in the session's files/.
  router.get("/sessions/:id/files/:fileName", (req, res) => {
    if (!isCanonicalSessionId(req.params.id)) {
      return res.status(400).json({ error: "Valid sessionId is required" });
    }
    const fileName = sessionFileName(req.params.fileName);
    if (!fileName) {
      return res.status(400).json({ error: "fileName is invalid" });
    }
    return sendSessionFile(req, res, resolveSessionUploadedFile(getCopilotHome(ctx), req.params.id, fileName));
  });

  // Images the runtime's image tool generated or edited, from the session's images/ folder.
  router.get("/sessions/:id/images/:fileName", (req, res) => {
    if (!isCanonicalSessionId(req.params.id)) {
      return res.status(400).json({ error: "Valid sessionId is required" });
    }
    const fileName = sessionFileName(req.params.fileName);
    if (!fileName) {
      return res.status(400).json({ error: "fileName is invalid" });
    }
    return sendSessionFile(req, res, resolveSessionGeneratedImage(getCopilotHome(ctx), req.params.id, fileName));
  });

  function sendVisualArtifact(owner: VisualArtifactOwner, artifactId: string, res: express.Response, mode: "inline" | "download"): void {
    const resolved = resolveVisualArtifactForOwner(getCopilotHome(ctx), owner, artifactId);
    if (!resolved.ok) {
      const status = resolved.error.includes("unsafe") ? 403 : 404;
      res.status(status).json({ error: resolved.error });
      return;
    }
    const onErr = (err: NodeJS.ErrnoException | null) => {
      if (!err || res.headersSent) return;
      res.setHeader("Cache-Control", "no-store");
      res.status("statusCode" in err && typeof err.statusCode === "number" ? err.statusCode : 500).json({ error: err.message });
    };
    const { filePath, displayName, mimeType } = resolved.value;
    if (mode === "download") {
      res.download(filePath, displayName, { dotfiles: "allow" }, onErr);
      return;
    }
    res.type(mimeType);
    if (mimeType === HTML_MIME_TYPE) setHtmlSandboxHeaders(res);
    res.sendFile(filePath, {
      dotfiles: "allow",
      ...(mimeType !== HTML_MIME_TYPE ? {
        headers: {
          ...(isAllowedImageMime(mimeType) ? { "Cache-Control": "private, max-age=31536000, immutable" } : {}),
          "X-Content-Type-Options": "nosniff",
        },
      } : {}),
    }, onErr);
  }

  function sendVisualMeta(owner: VisualArtifactOwner, artifactId: string, res: express.Response): void {
    const meta = loadVisualArtifactMetaForOwner(getCopilotHome(ctx), owner, artifactId);
    if (!meta.ok) {
      res.status(meta.error.includes("invalid") ? 400 : 404).json({ error: meta.error });
      return;
    }
    res.json(meta.value);
  }

  // GET /sessions/:id/visuals/:artifactId — serve a published visual artifact inline
  router.get("/sessions/:id/visuals/:artifactId", (req, res) => {
    if (!isCanonicalSessionId(req.params.id)) {
      return res.status(400).json({ error: "Valid sessionId is required" });
    }
    const artifactId = String(req.params.artifactId ?? "").trim();
    if (!isCanonicalArtifactId(artifactId)) {
      return res.status(400).json({ error: "artifactId must be a valid UUID" });
    }
    return sendVisualArtifact(sessionVisualOwner(req.params.id), artifactId, res, "inline");
  });

  // GET /sessions/:id/visuals/:artifactId/download — force-download the image
  router.get("/sessions/:id/visuals/:artifactId/download", (req, res) => {
    if (!isCanonicalSessionId(req.params.id)) {
      return res.status(400).json({ error: "Valid sessionId is required" });
    }
    const artifactId = String(req.params.artifactId ?? "").trim();
    if (!isCanonicalArtifactId(artifactId)) {
      return res.status(400).json({ error: "artifactId must be a valid UUID" });
    }
    return sendVisualArtifact(sessionVisualOwner(req.params.id), artifactId, res, "download");
  });

  // GET /sessions/:id/visuals/:artifactId/meta — return visual artifact metadata as JSON
  router.get("/sessions/:id/visuals/:artifactId/meta", (req, res) => {
    if (!isCanonicalSessionId(req.params.id)) {
      return res.status(400).json({ error: "Valid sessionId is required" });
    }
    const artifactId = String(req.params.artifactId ?? "").trim();
    if (!isCanonicalArtifactId(artifactId)) {
      return res.status(400).json({ error: "artifactId must be a valid UUID" });
    }
    return sendVisualMeta(sessionVisualOwner(req.params.id), artifactId, res);
  });

  /** Messages the agent never got, shown as not sent; a failed read only hides them. */
  function readUnsentMessages(sessionId: string): UnsentMessageView[] {
    try {
      return ctx.unsentMessageStore?.list(sessionId) ?? [];
    } catch (error) {
      console.warn(`[chat] [${sessionId.slice(0, 8)}] Could not read unsent messages:`, error);
      return [];
    }
  }

  router.get("/sessions/:id/messages-fast", async (req, res) => {
    try {
      const aroundEventId = typeof req.query.aroundEventId === "string"
        ? req.query.aroundEventId.trim()
        : "";
      if (req.query.aroundEventId !== undefined && !aroundEventId) {
        return res.status(400).json({ error: "aroundEventId must be a non-empty source event ID" });
      }
      if (aroundEventId) {
        if (req.query.limit !== undefined) {
          return res.status(400).json({ error: "limit is not valid with aroundEventId; use before and after" });
        }
        const before = parseStrictBoundedInteger(req.query.before, "before", 50, 0, 100);
        const after = parseStrictBoundedInteger(req.query.after, "after", 50, 0, 100);
        const result = await timeRequestOperation(
          res,
          "sessions.messagesFast.aroundEvent",
          () => readMessagesAroundEventFromDisk(
            {
              copilotHome: annex?.chat(req.params.id) ? annex.home : getCopilotHome(ctx),
              sessionMetaStore: ctx.sessionMetaStore,
              eventBusRegistry: ctx.eventBusRegistry,
              resolveEffectiveSessionCwdFromWorkspaceYaml: () => undefined,
              recordSpan: () => {},
              persistLastVisibleActivityAt: (sessionId, lastVisibleActivityAt) => {
                if (lastVisibleActivityAt) {
                  ctx.sessionMetaStore.setLastVisibleActivityAt(sessionId, lastVisibleActivityAt);
                }
              },
            },
            req.params.id,
            aroundEventId,
            { before, after },
          ),
          { sessionId: req.params.id, aroundEventId, before, after },
        );
        const messages = annotateClientMessageIds(ctx.chatMessageIdStore, req.params.id, result.messages);
        const imageDimensions = await enrichSessionImageDimensions(getCopilotHome(ctx), req.params.id, messages);
        const status = getSessionStatus(ctx, req.params.id);
        const warm = ctx.sessionManager.isSessionWarm(req.params.id);
        return res.json({ ...result, messages, ...status, warm, aroundEventId, ...(imageDimensions ? { imageDimensions } : {}) });
      }
      if (req.query.after !== undefined) {
        return res.status(400).json({ error: "after is only valid with aroundEventId" });
      }
      const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : undefined;
      const before = req.query.before ? parseInt(req.query.before as string, 10) : undefined;
      const { messages, total, hasMore, lastVisibleActivityAt, coverage, agents } = await timeRequestOperation(
        res,
        "sessions.messagesFast.diskRead",
        () => ctx.sessionManager.readMessagesFromDisk(
          req.params.id,
          { limit, before },
        ),
        { sessionId: req.params.id, limit, before },
      );
      const imageDimensions = await enrichSessionImageDimensions(getCopilotHome(ctx), req.params.id, messages);
      const status = getSessionStatus(ctx, req.params.id);
      const warm = ctx.sessionManager.isSessionWarm(req.params.id);
      const unsentMessages = readUnsentMessages(req.params.id);
      const pendingHandoffSummary = before === undefined
        ? ctx.sessionManager.getPendingHandoffSummary?.(req.params.id)
        : undefined;
      res.json({
        messages: annotateClientMessageIds(ctx.chatMessageIdStore, req.params.id, messages),
        ...(imageDimensions ? { imageDimensions } : {}),
        ...(unsentMessages.length > 0 ? { unsentMessages } : {}),
        ...(pendingHandoffSummary ? { pendingHandoffSummary } : {}),
        ...status,
        total,
        hasMore,
        lastVisibleActivityAt,
        coverage,
        warm,
        agents,
      });
    } catch (err) {
      if (err instanceof SessionMessageNotFoundError || getErrorCode(err) === "ENOENT") {
        return res.status(404).json({
          error: err instanceof Error ? err.message : String(err),
          code: "message_not_found",
        });
      }
      // agent-text-audit: error (the Bridge's own error messages)
      if (err instanceof Error && /must be an integer/.test(err.message)) {
        return res.status(400).json({ error: err.message });
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get("/search", async (req, res) => {
    if (!ctx.searchIndex) return res.status(503).json({ error: "Search index is unavailable" });
    let request: Required<BridgeSearchRequest>;
    try {
      request = parseSearchRequest(req.query);
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }

    if (request.scope === "task" && !ctx.taskStore.getTask(request.taskId)) {
      return res.status(404).json({ error: `Task ${request.taskId} not found` });
    }
    if (request.scope === "session") {
      try {
        await statAsync(join(getCopilotHome(ctx), "session-state", request.sessionId));
      } catch (error) {
        if (getErrorCode(error) === "ENOENT" || getErrorCode(error) === "ENOTDIR") {
          return res.status(404).json({ error: `Session ${request.sessionId} not found` });
        }
        return res.status(503).json({
          error: `Cannot validate session search scope: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }

    try {
      return res.json(await ctx.searchIndex.search(request));
    } catch (error) {
      return res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  // Provider-neutral context telemetry for chat health indicators.
  router.get("/sessions/:id/context", async (req, res) => {
    const sessionId = req.params.id;
    if (!isCanonicalSessionId(sessionId)) {
      return res.status(400).json({ error: "Valid sessionId is required" });
    }
    const limit = parseContextEventLimit(req.query.limit);
    try {
      const result = await timeRequestOperation(
        res,
        "sessions.context.read",
        async () => {
          const store = ctx.sessionContextStore;
          if (store) {
            try {
              await store.backfillSessionContextFromEventsFile({
                sessionId,
                provider: "copilot",
                providerSessionId: sessionId,
                eventsPath: join(getCopilotHome(ctx), "session-state", sessionId, "events.jsonl"),
              });
            } catch (error) {
              console.warn(
                `[sessions] Context telemetry backfill failed for ${sessionId}:`,
                error instanceof Error ? error.message : error,
              );
            }
          }
          const context = store?.getSessionContext(sessionId, { limit });
          const { summarizePromptCacheBreaks } = await import("./session-prompt-fingerprint.js");
          const spans = ctx.telemetryStore?.querySpans({
            sessionId, name: "session.prompt_cache_break", source: "server", limit: 200,
          }) ?? [];
          const cacheBreaks = summarizePromptCacheBreaks(spans);
          return {
            ...(context ?? {
              provider: "copilot",
              summary: null,
              turns: [],
              events: [],
              capabilities: {
                contextWindow: "unavailable",
                modelUsage: "unavailable",
                compaction: "unavailable",
                truncation: "unavailable",
              },
            }),
            insights: {
              breakdown: null, lastCompaction: null, cacheExpiresAt: null,
              ...context?.insights,
              cacheBreaks,
            },
          };
        },
        { sessionId, limit },
      );
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.put("/sessions/:id/context", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Session context change")) return;
    if (!isRecord(req.body)) {
      return res.status(400).json({ error: "Request body must be a JSON object" });
    }
    const rawTaskId = req.body.taskId;
    if (rawTaskId !== null && (typeof rawTaskId !== "string" || !rawTaskId.trim())) {
      return res.status(400).json({ error: "taskId must be a non-empty string or null" });
    }
    const rawCwd = req.body.cwd;
    if (rawCwd !== undefined && (typeof rawCwd !== "string" || !rawCwd.trim())) {
      return res.status(400).json({ error: "cwd must be a non-empty string when provided" });
    }
    const taskId = rawTaskId === null ? null : rawTaskId.trim();
    const cwd = typeof rawCwd === "string" ? rawCwd.trim() : undefined;
    if (!(await ctx.sessionManager.sessionExists(req.params.id))) {
      return res.status(404).json({ error: "Session not found" });
    }
    if (taskId !== null && !ctx.taskStore.getTask(taskId)) {
      return res.status(404).json({ error: `Task ${taskId} not found` });
    }
    try {
      const result = await ctx.sessionManager.setSessionContext(req.params.id, {
        taskId,
        ...(cwd !== undefined ? { cwd } : {}),
      });
      sessionList.invalidate("route:session:context");
      return res.json(result);
    } catch (err) {
      if (sendSessionCapacityError(res, err)) return;
      const message = err instanceof Error ? err.message : String(err);
      // agent-text-audit: error (the Bridge's own error messages)
      if (/Task .* not found/i.test(message)) return res.status(404).json({ error: message });
      // agent-text-audit: error (the Bridge's own error messages)
      if (/busy/i.test(message)) return res.status(409).json({ error: message });
      return res.status(400).json({ error: message });
    }
  });

  const sessionResetJobs = createSessionResetJobManager({
    beginReset: ({ sourceSessionId, mode, customInstructions, carryForward }) =>
      ctx.sessionManager.beginSessionReset(sourceSessionId, {
        mode,
        ...(customInstructions !== undefined ? { customInstructions } : {}),
        ...(carryForward !== undefined ? { carryForward } : {}),
      }),
    onJobChanged: (resetJob) => {
      if (resetJob.status === "succeeded") {
        sessionList.invalidate("route:session:reset");
      }
      ctx.globalBus.emit({
        type: "session:reset",
        sessionId: resetJob.sourceSessionId,
        resetJob,
      });
    },
  });

  router.post("/sessions/:id/reset", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Session context reset")) return;
    if (!isRecord(req.body)) {
      return res.status(400).json({ error: "Request body must be a JSON object" });
    }
    const mode = req.body.mode;
    if (mode !== "compact" && mode !== "fresh") {
      return res.status(400).json({ error: 'mode must be "compact" or "fresh"' });
    }
    const rawInstructions = req.body.customInstructions;
    if (rawInstructions !== undefined && typeof rawInstructions !== "string") {
      return res.status(400).json({ error: "customInstructions must be a string when provided" });
    }
    const rawCarryForward = req.body.carryForward;
    if (rawCarryForward !== undefined && typeof rawCarryForward !== "boolean") {
      return res.status(400).json({ error: "carryForward must be a boolean when provided" });
    }
    if (!(await ctx.sessionManager.sessionExists(req.params.id))) {
      return res.status(404).json({ error: "Session not found" });
    }
    try {
      const accepted = sessionResetJobs.start({
        sourceSessionId: req.params.id,
        mode,
        ...(rawInstructions !== undefined ? { customInstructions: rawInstructions } : {}),
        ...(rawCarryForward !== undefined ? { carryForward: rawCarryForward } : {}),
      });
      return res.status(202).json(accepted);
    } catch (err) {
      if (sendSessionCapacityError(res, err)) return;
      if (err instanceof SessionResetError) {
        return res.status(err.status).json({ error: err.message, code: err.code });
      }
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get("/session-resets", (req, res) => {
    const rawSessionId = typeof req.query.sessionId === "string" ? req.query.sessionId.trim() : "";
    res.json({ jobs: sessionResetJobs.list(rawSessionId ? { sessionId: rawSessionId } : undefined) });
  });

  router.get("/session-resets/:id", (req, res) => {
    const job = sessionResetJobs.get(req.params.id);
    if (!job) {
      return res.status(404).json({ error: "Session reset job not found" });
    }
    res.json(job);
  });

  registerTriggerRoutes(router, ctx, rejectCrossSiteUiMutation);

  // Warm a session for passive chat navigation, returning when ready.
  router.post("/sessions/:id/warm", async (req, res) => {
    try {
      await ctx.sessionManager.warmSession(req.params.id, { source: "chat-open" });
      res.json({ ready: true });
    } catch (err) {
      if (sendSessionCapacityError(res, err)) return;
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Reload a session with fresh config — evicts cached object, then resumes it
  router.post("/sessions/:id/reload", async (req, res) => {
    try {
      if (ctx.sessionManager.isSessionBusy(req.params.id)) {
        return res.status(409).json({ error: "Cannot reload a busy session" });
      }
      const servers = await ctx.sessionManager.reloadSession(req.params.id);
      res.json({ ready: true, servers });
    } catch (err) {
      if (sendSessionCapacityError(res, err)) return;
      // agent-text-audit: error (the Bridge's own error messages)
      if (err instanceof Error && err.message === "Cannot reload a busy session") {
        return res.status(409).json({ error: err.message });
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Efforts the model lists (union if model unknown); null skips the check, the SDK still enforces.
  async function resolveAllowedReasoningEfforts(modelId: string): Promise<Set<string> | null> {
    const listModels = ctx.sessionManager?.listModels;
    if (typeof listModels !== "function") return null;
    let models: Array<{ id?: string; supportedReasoningEfforts?: unknown }>;
    try {
      models = (await listModels.call(ctx.sessionManager)) ?? [];
    } catch {
      return null;
    }
    const collect = (efforts: unknown, into: Set<string>): void => {
      if (!Array.isArray(efforts)) return;
      for (const effort of efforts) if (typeof effort === "string") into.add(effort);
    };
    const target = models.find((model) => model?.id === modelId);
    if (target && Array.isArray(target.supportedReasoningEfforts)) {
      const own = new Set<string>();
      collect(target.supportedReasoningEfforts, own);
      return own;
    }
    const union = new Set<string>();
    for (const model of models) collect(model?.supportedReasoningEfforts, union);
    return union.size > 0 ? union : null;
  }

  async function resolveSessionCreationOptions(body: unknown) {
    return resolveSessionCreationOptionsForContext(ctx, body);
  }

  /** `compare: false` on a new chat: a run comparisons can't follow, such as Custom Autopilot. */
  function declinesComparison(body: unknown): boolean {
    return isRecord(body) && body.compare === false;
  }

  /** A chat the user starts with no model of its own joins the running comparison, if any. */
  async function prepareComparison(options: SessionCreationOptions | undefined): Promise<ModelComparisonPreparation | undefined> {
    return ctx.modelComparisons?.prepareLaunch(options);
  }

  function launchPlaybook(options: SessionCreationOptions | undefined): { playbook?: string } {
    return options?.playbook ? { playbook: options.playbook } : {};
  }

  function settingsModelSnapshot(settings: AppSettings): string {
    return JSON.stringify({
      model: settings.model,
      modelPresets: MODEL_PRESET_SLOTS.map((slot) => settings.modelPresets?.[slot]),
      modelRoles: settings.modelRoles,
      reasoningEffort: settings.reasoningEffort,
      contextTier: settings.contextTier,
      bestModels: settings.bestModels,
    });
  }

  function changedSettingsModels(
    current: AppSettings,
    next: AppSettings,
  ): ModelSelection[] {
    const selections = new Map<string, ModelSelection>();
    const add = (selection: ModelSelection) => selections.set(JSON.stringify(selection), selection);
    if (next.model && current.model !== next.model) add({ model: next.model });
    for (const slot of MODEL_PRESET_SLOTS) {
      const currentModel = current.modelPresets?.[slot]?.model;
      const nextModel = next.modelPresets?.[slot]?.model;
      if (nextModel && currentModel !== nextModel) add({ model: nextModel });
    }
    // A role given a model of its own is checked like any other model choice.
    for (const role of MODEL_ROLES) {
      const choice = next.modelRoles?.[role];
      if (!choice || isTierChoice(choice) || isFamilyChoice(choice)) continue;
      const before = current.modelRoles?.[role];
      if (JSON.stringify(before) !== JSON.stringify(choice)) add({ model: choice.model });
    }
    for (const arm of ["a", "b"] as const) {
      const choice = next.modelAbTest?.[arm];
      if (!choice || isTierChoice(choice)) continue;
      if (JSON.stringify(current.modelAbTest?.[arm]) !== JSON.stringify(choice)) add({ model: choice.model });
    }
    for (const [maker, choice] of Object.entries(next.bestModels ?? {})) {
      if (JSON.stringify(current.bestModels?.[maker]) !== JSON.stringify(choice)) add({ model: choice.model });
    }
    return [...selections.values()];
  }

  // GET /sessions/:id/model — derive current model/reasoning for a session on demand
  router.get("/sessions/:id/model", async (req, res) => {
    const sessionId = req.params.id;
    if (!isCanonicalSessionId(sessionId)) {
      return res.status(400).json({ error: "Valid sessionId is required" });
    }
    try {
      // A chat still being created has neither its model nor its playbook yet; answer once it has.
      await ctx.sessionManager.waitForSessionCreation(sessionId, SESSION_CREATION_DETAIL_WAIT_MS);
      const result = await ctx.sessionManager.getSessionModelState(sessionId);
      const playbook = ctx.sessionManager.getSessionPlaybook(sessionId);
      res.json({ ...result, ...(playbook ? { playbook } : {}) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // GET /sessions/:id/usage-metrics — live SDK usage for an active session
  router.get("/sessions/:id/usage-metrics", async (req, res) => {
    const sessionId = req.params.id;
    if (!isCanonicalSessionId(sessionId)) {
      return res.status(400).json({ error: "Valid sessionId is required" });
    }
    try {
      const result = await ctx.sessionManager.getSessionUsageMetrics(sessionId);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // GET /sessions/:id/slash-commands — list slash commands available on the live session.
  router.get("/sessions/:id/slash-commands", async (req, res) => {
    try {
      const result = await ctx.sessionManager.listSlashCommands(req.params.id);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // GET /sessions/:id/playbook — the chat's active playbook and who chose it
  router.get("/sessions/:id/playbook", (req, res) => {
    const sessionId = req.params.id;
    if (!isCanonicalSessionId(sessionId)) {
      return res.status(400).json({ error: "Valid sessionId is required" });
    }
    res.json({ playbook: ctx.sessionManager.getSessionPlaybook(sessionId) ?? null });
  });

  // PUT /sessions/:id/playbook — the user's pick (or "none"); null falls back to the task's pin
  router.put("/sessions/:id/playbook", async (req, res) => {
    const sessionId = req.params.id;
    if (!isCanonicalSessionId(sessionId)) {
      return res.status(400).json({ error: "Valid sessionId is required" });
    }
    const playbook = req.body?.playbook;
    if (playbook !== null && playbook !== NO_PLAYBOOK && !isPlaybookName(playbook)) {
      return res.status(400).json({ error: "playbook must be a playbook name, \"none\", or null" });
    }
    try {
      res.json({ playbook: await ctx.sessionManager.setSessionPlaybook(sessionId, playbook, "user") });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // agent-text-audit: error (the Bridge's own error messages)
      if (/not found/i.test(message)) return res.status(404).json({ error: message });
      // agent-text-audit: error (the Bridge's own error messages)
      if (/not installed|do not apply/i.test(message)) return res.status(409).json({ error: message });
      res.status(500).json({ error: message });
    }
  });

  // GET /sessions/:id/completion-reports — what verify_complete recorded in this chat, newest first
  router.get("/sessions/:id/completion-reports", (req, res) => {
    const sessionId = req.params.id;
    if (!isCanonicalSessionId(sessionId)) {
      return res.status(400).json({ error: "Valid sessionId is required" });
    }
    res.json({ reports: ctx.completionReportStore?.listForSession(sessionId) ?? [] });
  });

  // PATCH /sessions/:id/model — explicitly switch the model for a single session
  router.patch("/sessions/:id/model", async (req, res) => {
    const sessionId = req.params.id;
    if (!isCanonicalSessionId(sessionId)) {
      return res.status(400).json({ error: "Valid sessionId is required" });
    }
    const { model, reasoningEffort, contextTier, compactionDecision } = req.body ?? {};
    const normalizedModel = typeof model === "string" ? model.trim() : "";

    if (!normalizedModel) {
      return res.status(400).json({ error: "model must be a non-empty string" });
    }
    if (reasoningEffort !== undefined) {
      if (typeof reasoningEffort !== "string") {
        return res.status(400).json({ error: "reasoningEffort must be a string" });
      }
      const allowed = await resolveAllowedReasoningEfforts(normalizedModel);
      if (allowed && !allowed.has(reasoningEffort)) {
        return res.status(400).json({
          error: `reasoningEffort must be one of: ${[...allowed].join(", ")}`,
        });
      }
    }
    if (contextTier !== undefined && !isCopilotContextTier(contextTier)) {
      return res.status(400).json({ error: "contextTier must be default or long_context" });
    }
    if (compactionDecision !== undefined && compactionDecision !== "compact" && compactionDecision !== "cancel") {
      return res.status(400).json({ error: "compactionDecision must be compact or cancel" });
    }

    try {
      const result = compactionDecision
        ? await ctx.sessionManager.setSessionModel(sessionId, normalizedModel, reasoningEffort, contextTier, {
            compactionDecision,
          })
        : await ctx.sessionManager.setSessionModel(sessionId, normalizedModel, reasoningEffort, contextTier);
      res.json(result);
    } catch (err) {
      if (sendSessionCapacityError(res, err)) return;
      const message = err instanceof Error ? err.message : String(err);
      if (/busy/i.test(message)) return res.status(409).json({ error: message });
      res.status(500).json({ error: message });
    }
  });

  // ── Moving chats from one model to another ─────────────────────────

  const isArchivedForModelMove = (sessionId: string): boolean => {
    if (ctx.sessionMetaStore.isArchived(sessionId)) return true;
    const links = ctx.taskStore.listTaskLinksBySession([sessionId]).get(sessionId);
    return Boolean(links?.length && links.every((task) => task.status === "archived"));
  };
  const sessionModelMover = createSessionModelMover({
    // The chat list's chats plus Helm conversations, newest first; archived tasks out by default.
    listSessions: async (includeArchived) => {
      const [rows, helmConversations] = await Promise.all([
        sessionList.read(includeArchived),
        ctx.helm?.listConversationTitles((sessionId) => includeArchived || !isArchivedForModelMove(sessionId)) ?? [],
      ]);
      const archivedTaskIds = includeArchived
        ? undefined
        : new Set(ctx.taskStore.listTasksWithoutSessions()
          .filter((task) => task.status === "archived")
          .map((task) => task.id));
      const chats = rows
        .filter((session) => {
          if (!archivedTaskIds) return true;
          const linked = session.linkedTaskIds;
          return !linked?.length || linked.some((id) => !archivedTaskIds.has(id));
        })
        .map((session) => ({
          sessionId: session.sessionId,
          ...(typeof session.summary === "string" && session.summary ? { title: session.summary } : {}),
          activityAt: Date.parse(session.lastActivityAt ?? session.modifiedTime ?? session.startTime ?? ""),
        }));
      const listed = new Set(chats.map((chat) => chat.sessionId));
      const helm = helmConversations
        .filter(({ sessionId }) => !listed.has(sessionId))
        .map(({ sessionId, title, lastActiveAt }) => ({
          sessionId, ...(title ? { title } : {}), activityAt: Date.parse(lastActiveAt),
        }));
      const time = (activityAt: number) => (Number.isFinite(activityAt) ? activityAt : Number.NEGATIVE_INFINITY);
      return [...chats, ...helm]
        .sort((left, right) => time(right.activityAt) - time(left.activityAt) || 0)
        .map(({ sessionId, title }) => ({ sessionId, ...(title ? { title } : {}) }));
    },
    isSessionArchived: isArchivedForModelMove,
    getSessionModelState: (sessionId) => ctx.sessionManager.getSessionModelState(sessionId),
    isSessionBusy: (sessionId) => ctx.sessionManager.isSessionBusy(sessionId),
    isSessionLoaded: (sessionId) => ctx.sessionManager.isSessionWarm(sessionId),
    setSessionModel: (sessionId, model, reasoningEffort, contextTier, options) =>
      ctx.sessionManager.setSessionModel(sessionId, model, reasoningEffort, contextTier, options),
    unloadSession: (sessionId) => ctx.sessionManager.unloadIdleSession(sessionId, "model move finished with the chat"),
    listModels: () => ctx.sessionManager.listModels(),
  });

  // GET /session-model-move/models — how many chats in the requested scope use each model
  router.get("/session-model-move/models", async (req, res) => {
    try {
      const refresh = Array.isArray(req.query.refresh) ? req.query.refresh[0] : req.query.refresh;
      res.json(await sessionModelMover.getUsage({
        // agent-text-audit: format (query flag)
        refresh: /^(1|true|yes|on)$/i.test(String(refresh ?? "")),
        includeArchived: req.query.includeArchived === "true",
      }));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // GET /session-model-move — the running move, or the last one since the server started
  router.get("/session-model-move", (_req, res) => {
    res.json({ job: sessionModelMover.getJob() ?? null });
  });

  // POST /session-model-move — 202 once counted, then the move runs in the background.
  router.post("/session-model-move", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Moving chats to another model")) return;
    const parsed = parseSessionModelMoveRequest(req.body);
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    try {
      if ("request" in parsed && parsed.request.dryRun) return res.json(await sessionModelMover.plan(parsed.request));
      const target = "retry" in parsed ? sessionModelMover.getJob() : parsed.request;
      if (!target) return res.status(400).json({ error: "This move has expired. Start a new move." });
      const validation = await ctx.sessionManager.validateModelSelection({
        model: target.toModel,
        ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
        ...(target.contextTier ? { contextTier: target.contextTier } : {}),
      });
      if (!validation.ok) return res.status(400).json({ error: validation.error });
      const job = "retry" in parsed ? sessionModelMover.retry(parsed.retry) : await sessionModelMover.start(parsed.request);
      res.status(202).json({ job });
    } catch (err) {
      if (err instanceof SessionModelMoveRequestError) return res.status(400).json({ error: err.message });
      if (err instanceof SessionModelMoveInProgressError) {
        return res.status(409).json({ error: err.message, job: err.job });
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // POST /session-model-move/cancel — stop after the chat being switched; moved chats stay moved
  router.post("/session-model-move/cancel", (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Stopping the model move")) return;
    if (isRecord(req.body) && req.body.jobId !== undefined && req.body.jobId !== sessionModelMover.getJob()?.id) {
      return res.status(409).json({ error: "The move changed. Check its progress before stopping." });
    }
    res.json({ job: sessionModelMover.cancel() ?? null });
  });



  router.post("/sessions", async (req, res) => {
    if (isRecord(req.body) && "focusLaunch" in req.body) {
      return res.status(410).json({ error: "Focus launch records are retired. Start a normal task session instead." });
    }
    const creationResult = await resolveSessionCreationOptions(req.body);
    if (creationResult.error) {
      return res.status(creationResult.status ?? 400).json({ error: creationResult.error });
    }
    try {
      const webClient = isWebClientRequest(req.headers);
      if (creationResult.options?.worker && rejectCrossSiteUiMutation(req, res, "Worker chat")) return;
      const comparison = webClient && !creationResult.options?.worker && !declinesComparison(req.body) ? await prepareComparison(creationResult.options) : undefined;
      const result = await ctx.sessionManager.createSession({
        background: true,
        ...creationResult.options,
        ...(comparison ? comparisonLaunchOptions(comparison) : {}),
        ...(webClient ? {} : { expectedSessionId: createScratchSessionId() }),
      });
      if (comparison) ctx.modelComparisons?.register(result.sessionId, comparison, launchPlaybook(creationResult.options));
      sessionList.invalidate("route:session:create");
      res.json(result);
    } catch (err) {
      if (sendSessionCapacityError(res, err)) return;
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  async function finishForkedSession(
    sourceId: string,
    forkedSessionId: string,
    opts: { bounded?: boolean; skipInheritTasks?: boolean } = {},
  ) {
    let originalTitle = ctx.sessionTitles.getTitle(sourceId);
    if (!originalTitle) {
      try {
        const sourceSession = await ctx.cliSessionCatalog?.getSession(sourceId)
          ?? (await ctx.sessionManager.readSessionsFromDisk([sourceId]))[0];
        originalTitle = sourceSession ? resolveSessionSummary(sourceSession) : undefined;
      } catch (error) {
        console.warn(
          `[sessions] Fork ${forkedSessionId.slice(0, 8)} created but source title lookup failed:`,
          error instanceof Error ? error.message : error,
        );
      }
    }

    sessionList.invalidate("route:session:fork");
    if (!opts.skipInheritTasks) {
      for (const linkedTask of ctx.taskStore.listTasks().filter((task) => task.sessionIds.includes(sourceId))) {
        try {
          ctx.taskStore.linkSession(linkedTask.id, forkedSessionId);
        } catch (error) {
          console.warn(
            `[sessions] Fork ${forkedSessionId.slice(0, 8)} could not inherit task ${linkedTask.id}:`,
            error instanceof Error ? error.message : error,
          );
        }
      }
    }

    let warmed = false;
    try {
      await ctx.sessionManager.warmSession(forkedSessionId);
      warmed = true;
    } catch (error) {
      console.warn(
        `[sessions] Fork ${forkedSessionId.slice(0, 8)} created but could not be warmed:`,
        error instanceof Error ? error.message : error,
      );
    }

    let replaceTitle: string | undefined;
    if (originalTitle) {
      const forkTitle = `${opts.bounded ? "Fork from" : "Fork of"} ${originalTitle}`.slice(0, 100).trim();
      if (warmed) {
        try {
          await ctx.sessionManager.setSessionName(forkedSessionId, forkTitle);
          replaceTitle = forkTitle;
        } catch (error) {
          console.warn(
            `[sessions] Fork ${forkedSessionId.slice(0, 8)} created but could not be renamed:`,
            error instanceof Error ? error.message : error,
          );
        }
      } else {
        console.warn(
          `[sessions] Fork ${forkedSessionId.slice(0, 8)} rename skipped because warm resume failed`,
        );
      }
    }
    ctx.sessionMetaStore.setPendingAutoName(forkedSessionId, replaceTitle);
    ctx.globalBus.emit({ type: "sessions:changed", sessionId: forkedSessionId });
  }

  function getForkErrorMessage(err: unknown): string {
    const message = err instanceof Error ? err.message : String(err);
    // agent-text-audit: error (the Bridge's own error messages)
    if (/not found or has no persisted events/i.test(message) || /no persisted events/i.test(message)) {
      return "Cannot fork a session before it has persisted conversation history.";
    }
    return message;
  }

  function handleForkError(res: express.Response, err: unknown) {
    if (sendSessionCapacityError(res, err)) return;
    const message = getForkErrorMessage(err);
    // agent-text-audit: error (the Bridge's own error messages)
    if (/persisted conversation history/i.test(message)) return res.status(400).json({ error: message });
    // agent-text-audit: error (the Bridge's own error messages)
    if (/event.*not found|toEventId.*not found/i.test(message)) {
      return res.status(400).json({ error: message });
    }
    // agent-text-audit: error (the Bridge's own error messages)
    if (/session .*not found|session not found/i.test(message)) {
      return res.status(404).json({ error: message });
    }
    // agent-text-audit: error (the Bridge's own error messages)
    if (/fork is not available/i.test(message)) {
      return res.status(501).json({ error: message });
    }
    return res.status(500).json({ error: message });
  }

  const sessionForkJobs = createSessionForkJobManager({
    runFork: async ({ sourceSessionId, toEventId, targetTaskId, pinInMultiview }) => {
      try {
        if (ctx.sessionManager.isSessionBusy(sourceSessionId)) {
          throw new Error("Cannot fork a busy session");
        }
        const result = await ctx.sessionManager.forkSessionWithFinalizer(
          sourceSessionId,
          {
            ...(toEventId ? { toEventId } : {}),
            ...(targetTaskId !== undefined ? { targetTaskId } : {}),
            ...(pinInMultiview !== undefined ? { pinInMultiview } : {}),
          },
          async (forked) => {
            await finishForkedSession(sourceSessionId, forked.sessionId, {
              bounded: Boolean(toEventId),
              skipInheritTasks: targetTaskId !== undefined,
            });
          },
        );
        return result.sessionId;
      } catch (error) {
        throw new Error(getForkErrorMessage(error));
      }
    },
  });

  // POST /sessions/:id/fork — queue a native SDK fork, optionally before a raw event boundary
  router.post("/sessions/:id/fork", async (req, res) => {
    const sourceId = req.params.id;
    try {
      if (ctx.sessionManager.isSessionBusy(sourceId)) {
        return res.status(409).json({ error: "Cannot fork a busy session" });
      }
      const toEventId = isRecord(req.body) && typeof req.body.toEventId === "string"
        ? req.body.toEventId.trim()
        : undefined;
      if (isRecord(req.body) && req.body.toEventId !== undefined && !toEventId) {
        return res.status(400).json({ error: "toEventId must be a non-empty string when provided" });
      }
      let targetTaskId: string | null | undefined;
      if (isRecord(req.body) && req.body.targetTaskId !== undefined) {
        const rawTarget = req.body.targetTaskId;
        if (rawTarget === null) {
          targetTaskId = null;
        } else if (typeof rawTarget === "string" && rawTarget.trim()) {
          targetTaskId = rawTarget.trim();
          if (!ctx.taskStore.getTask(targetTaskId)) {
            return res.status(404).json({ error: `Task ${targetTaskId} not found` });
          }
        } else {
          return res.status(400).json({ error: "targetTaskId must be a non-empty string or null when provided" });
        }
      }
      let pinInMultiview: boolean | undefined;
      if (isRecord(req.body) && req.body.pinInMultiview !== undefined) {
        if (typeof req.body.pinInMultiview !== "boolean") {
          return res.status(400).json({ error: "pinInMultiview must be a boolean when provided" });
        }
        pinInMultiview = req.body.pinInMultiview;
      }
      const result = sessionForkJobs.start({
        sourceSessionId: sourceId,
        ...(toEventId ? { toEventId } : {}),
        ...(targetTaskId !== undefined ? { targetTaskId } : {}),
        ...(pinInMultiview !== undefined ? { pinInMultiview } : {}),
      });
      res.status(202).json(result);
    } catch (err) {
      handleForkError(res, err);
    }
  });

  router.get("/session-forks/:id", (req, res) => {
    const job = sessionForkJobs.get(req.params.id);
    if (!job) {
      return res.status(404).json({ error: "Session fork job not found" });
    }
    res.json(job);
  });

  // POST /sessions/:id/undo — remove a selected turn and all later persisted history
  router.post("/sessions/:id/undo", async (req, res) => {
    const sessionId = req.params.id;
    const eventId = isRecord(req.body) && typeof req.body.eventId === "string"
      ? req.body.eventId.trim()
      : "";
    if (!eventId) {
      return res.status(400).json({ error: "eventId must be a non-empty string" });
    }
    try {
      const result = await ctx.sessionManager.undoSessionTurn(sessionId, eventId);
      return res.json(result);
    } catch (error) {
      if (sendSessionCapacityError(res, error)) return;
      if (error instanceof SessionHistoryUndoError) {
        if (error.code === "unsupported") {
          return res.status(501).json({ error: error.message, code: error.code });
        }
        return res.status(409).json({ error: error.message, code: error.code });
      }
      const message = error instanceof Error ? error.message : String(error);
      // agent-text-audit: error (the Bridge's own error messages)
      if (/session .*not found|session not found/i.test(message)) {
        return res.status(404).json({ error: message });
      }
      return res.status(500).json({ error: message });
    }
  });

  const sendApiPeer = createApiPeerSender(ctx);
  router.post("/sessions/:id/peer-messages", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Sending a peer message")) return;
    try {
      const result = await sendApiPeer(req.params.id, req.body);
      res.status(202).json(result);
    } catch (error) {
      const code = error instanceof PeerSendError ? error.code : error instanceof PeerRejectedError ? "refused" : "unavailable";
      const status = code === "invalid" ? 400 : code === "missing" ? 404
        : code === "conflict" || code === "refused" ? 409
        : getChatDeliveryErrorStatus(error instanceof PeerSendError ? error.cause : error);
      res.status(status).json({ code, error: error instanceof Error ? error.message : String(error) });
    }
  });

  // The user's own messages are the engagement signal for task states; best effort only.
  const noteUserMessage = (sessionId: unknown) => {
    if (typeof sessionId !== "string" || !sessionId) return;
    try { ctx.taskStore.recordUserMessage(sessionId); }
    catch (error) { console.warn("[tasks] Could not record a sent message:", error); }
  };

  router.post("/chat", async (req, res) => {
    const { sessionId, prompt, attachments, mode, waitForDelivery, clientMessageId } = req.body;

    if (!sessionId || !prompt) {
      return res.status(400).json({ error: "sessionId and prompt are required" });
    }
    if (mode !== undefined && !isSendMode(mode)) {
      return res.status(400).json({ error: INVALID_SEND_MODE });
    }
    if (typeof mode === "object" && (typeof prompt !== "string" || parseSlashCommandPrompt(prompt))) {
      return res.status(400).json({ error: "This mode needs a prompt, not a slash command." });
    }
    if (waitForDelivery !== undefined && typeof waitForDelivery !== "boolean") {
      return res.status(400).json({ error: "waitForDelivery must be a boolean" });
    }
    if (
      clientMessageId !== undefined
      && (
        typeof clientMessageId !== "string"
        || clientMessageId.trim().length === 0
        || clientMessageId.length > 200
      )
    ) {
      return res.status(400).json({ error: "clientMessageId must be a non-empty string of at most 200 characters" });
    }

    try {
      // Auto-unarchive if user sends a message to an archived session
      const meta = ctx.sessionMetaStore.getMeta(sessionId);
      if (meta?.archived) {
        setSessionArchived(sessionId, false);
        console.log(`[web] [${sessionId.slice(0, 8)}] auto-unarchived (user sent message)`);
      }

      const attachCount = Array.isArray(attachments) ? attachments.length : 0;
      console.log(`[web] [${sessionId.slice(0, 8)}] "${prompt.slice(0, 80)}"${attachCount ? ` (+${attachCount} attachment${attachCount > 1 ? "s" : ""})` : ""}`);

      const { delivery } = await sendChatMessage(ctx, sessionId, prompt, {
        attachments, mode, waitForDelivery, clientMessageId,
        directChat: req.get("Sec-Fetch-Site") === "same-origin" && !meta?.archived,
        // A person's message from the chat: kept if the agent never gets it, and never sent twice.
        ...(clientMessageId ? { keepUndelivered: true } : {}),
        sender: { kind: "user" },
      });
      noteUserMessage(sessionId);
      ctx.modelComparisons?.onFirstMessage(sessionId, prompt, attachments, mode, delivery);
      res.status(202).json(chatAcceptedResponse(delivery));
    } catch (err) {
      res.status(getChatDeliveryErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  function chatAcceptedResponse(delivery: string): { status: "accepted"; mode?: string } {
    return {
      status: "accepted",
      ...(["steered", "command", "queued", "stopped"].includes(delivery) ? { mode: delivery } : {}),
    };
  }

  // A message the agent never got: discard it, or send it again as a new message.
  router.delete("/sessions/:id/unsent-messages/:messageId", (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Discarding a message")) return;
    const { id: sessionId, messageId } = req.params;
    const store = ctx.unsentMessageStore;
    if (!store) return res.status(503).json({ error: "Unsent messages are unavailable" });
    if (!store.discard(sessionId, messageId)) {
      return res.status(404).json({ error: "This message was already sent or discarded." });
    }
    const bus = ctx.eventBusRegistry.getBus(sessionId);
    bus?.discardPendingPrompt(messageId);
    bus?.announceHistoryChange();
    res.status(204).end();
  });

  router.post("/sessions/:id/unsent-messages/:messageId/resend", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Resending a message")) return;
    const { id: sessionId, messageId } = req.params;
    const clientMessageId = req.body?.clientMessageId;
    if (typeof clientMessageId !== "string" || !clientMessageId.trim() || clientMessageId.length > 200) {
      return res.status(400).json({ error: "clientMessageId must be a non-empty string of at most 200 characters" });
    }
    if (clientMessageId === messageId) {
      return res.status(400).json({ error: "A resent message needs a new clientMessageId" });
    }
    const store = ctx.unsentMessageStore;
    if (!store) return res.status(503).json({ error: "Unsent messages are unavailable" });
    // Only one resend wins, from any device; the copy is a new message at the end of the chat.
    const claimed = store.claimResend(sessionId, messageId);
    if (!claimed) {
      return res.status(409).json({ error: "This message was already resent or discarded.", details: { reason: "already_resent" } });
    }
    let accepted = false;
    try {
      const { delivery } = await sendChatMessage(ctx, sessionId, claimed.content, {
        ...(claimed.attachments?.length ? { attachments: claimed.attachments } : {}),
        ...(claimed.mode ? { mode: claimed.mode } : {}),
        clientMessageId,
        directChat: true,
        keepUndelivered: true,
        sender: { kind: "user" },
      });
      accepted = true;
      noteUserMessage(sessionId);
      res.status(202).json(chatAcceptedResponse(delivery));
    } catch (err) {
      res.status(getChatDeliveryErrorStatus(err)).json({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      try {
        store.finishResend(sessionId, claimed, accepted);
      } catch (error) {
        console.warn(`[chat] [${sessionId.slice(0, 8)}] Could not settle a resent message:`, error);
      }
      const bus = ctx.eventBusRegistry.getBus(sessionId);
      if (accepted) bus?.discardPendingPrompt(messageId);
      bus?.announceHistoryChange();
    }
  });

  router.post("/sessions/:id/retry", (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Chat retry")) return;
    const sessionId = req.params.id;
    const runId = req.body?.runId;
    if (typeof runId !== "string" || !runId.trim() || runId.length > 200) {
      return res.status(400).json({ error: "runId must be a non-empty string of at most 200 characters" });
    }
    const notice = getPersistedRunNotice(ctx, sessionId);
    if (!notice || notice.retryRunId !== runId) {
      return res.status(409).json({ error: "This run is no longer available. Refresh the chat." });
    }
    if (ctx.sessionManager.isSessionBusy(sessionId) || ctx.sessionManager.getSessionRunState(sessionId) !== "idle") {
      return res.status(409).json({ error: "This chat is already working. Wait for it to finish." });
    }
    const resume = notice.kind === "interrupted";
    try {
      if (ctx.sessionMetaStore.getMeta(sessionId)?.archived) setSessionArchived(sessionId, false);
      // No await between checking the failure and claiming the new run.
      ctx.sessionManager.startWork(
        sessionId,
        (resume ? "The user asked to resume the interrupted task. " : "The user requested a retry of the last failed response. ")
          + "Continue from the saved conversation and finish the latest user request. "
          + "Check existing results before repeating any tool calls or actions that may already have completed.",
        undefined,
        resume
          ? { mode: PERSISTENT_MODE, promptSource: "automation-bridge-resume", displayPrompt: "Resume interrupted task" }
          : { mode: "interactive", promptSource: "system" },
      );
      noteUserMessage(sessionId);
      console.log(`[web] [${sessionId.slice(0, 8)}] ${resume ? "Resuming interrupted" : "Retrying failed"} run ${runId}`);
      return res.status(202).json({ status: "accepted" });
    } catch (error) {
      return res.status(getChatDeliveryErrorStatus(error)).json({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });


  router.post("/sessions/:sessionId/user-input/:requestId/respond", async (req, res) => {
    try {
      const response = await ctx.sessionManager.submitUserInputResponse(
        req.params.sessionId,
        req.params.requestId,
        req.body,
      );
      noteUserMessage(req.params.sessionId);
      res.json(response);
    } catch (err) {
      if (err instanceof PendingInteractionError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/sessions/:sessionId/elicitation/:requestId/respond", async (req, res) => {
    try {
      const response = await ctx.sessionManager.submitElicitationResponse(
        req.params.sessionId,
        req.params.requestId,
        req.body,
      );
      noteUserMessage(req.params.sessionId);
      res.json(response);
    } catch (err) {
      if (err instanceof PendingInteractionError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // The answer goes to the waiting shell command only: it is not logged, stored, or sent back.
  router.post("/sessions/:sessionId/shell-auth/:requestId/respond", (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "A shell prompt answer")) return;
    try {
      const response = ctx.sessionManager.submitShellAuthResponse(
        req.params.sessionId,
        req.params.requestId,
        req.body,
      );
      noteUserMessage(req.params.sessionId);
      res.json(response);
    } catch (err) {
      if (err instanceof PendingInteractionError) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      res.status(500).json({ error: "Could not deliver the answer." });
    }
  });

  // POST /sessions/:id/abort — abort an in-progress session turn
  router.post("/sessions/:id/abort", async (req, res) => {
    const sessionId = req.params.id;
    const runId: unknown = req.body?.runId;
    if (runId !== undefined) {
      if (typeof runId !== "string" || !runId.trim() || runId.length > 200) {
        return res.status(400).json({ error: "runId must be a non-empty string of at most 200 characters" });
      }
      const current = ctx.eventBusRegistry.getBus(sessionId)?.getTerminalState();
      if (current?.runId !== runId || current.complete) {
        return res.status(409).json({ error: "This run is no longer active. Refresh the chat." });
      }
    }
    try {
      // No await between matching the run and requesting Stop, including its side effects.
      ctx.managementJobStore?.suppressPreviewResultDeliveries(sessionId);
      const aborted = await ctx.sessionManager.abortSession(sessionId);
      if (aborted) {
        res.json({ status: "aborted" });
      } else {
        res.status(409).json({ error: "Session is not busy" });
      }
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Change the policy only on the working Autopilot run named by runId.
  router.post("/sessions/:id/custom-autopilot", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Autopilot mode")) return;
    const runId: unknown = req.body?.runId;
    const mode: unknown = req.body?.mode;
    if (typeof runId !== "string" || !runId || runId.length > 200) {
      return res.status(400).json({ error: "runId must be a non-empty string of at most 200 characters" });
    }
    if (!isCustomAutopilot(mode)) return res.status(400).json({ error: INVALID_SEND_MODE });
    try {
      const runStartedAt = await ctx.sessionManager.applyCustomAutopilot(req.params.id, runId, mode);
      ctx.modelComparisons?.onCustomAutopilotApplied(req.params.id, runStartedAt);
      res.json({ runMode: mode });
    } catch (err) {
      if (err instanceof CustomAutopilotApplyError) return res.status(409).json({ error: err.message });
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // GET /sessions/:id/stream — SSE stream with snapshot + live events
  router.get("/sessions/:id/stream", async (req, res) => {
    const sessionId = req.params.id;
    const streamStart = Date.now();
    let firstEventSent = false;
    let unsub: (() => void) | null = null;
    const connection = openSseConnection(req, res, () => {
      unsub?.();
      unsub = null;
    });

    const sendEvent = (event: StreamEvent | BusSnapshot) => {
      if (connection.closed) return;
      if (!firstEventSent) {
        firstEventSent = true;
        ctx.telemetryStore?.recordSpan({
          name: "sse.firstEvent",
          sessionId,
          duration: Date.now() - streamStart,
          metadata: { eventType: event.type },
          source: "server",
        });
      }
      const terminal = event.type === "done"
        || event.type === "error"
        || event.type === "aborted"
        || event.type === "shutdown"
        || (event.type === "snapshot" && Boolean(event.complete))
        || event.type === "resync_required";
      connection.send(
        event,
        typeof event.sourceEventId === "string"
          ? event.sourceEventId
          : typeof event.terminalEventId === "string"
            ? event.terminalEventId
            : undefined,
        terminal,
      );
    };

    const attach = async (): Promise<void> => {
      if (connection.closed) return;
      const bus = ctx.eventBusRegistry.getBus(sessionId);

      // Held outside a run: stay open, as reporting 'finished' sends the client straight back.
      if ((!bus || bus.complete) && ctx.sessionManager.getSessionHold(sessionId)) {
        const sendHold = () => {
          const reason = ctx.sessionManager.getSessionHold(sessionId);
          if (!reason) return false;
          const holdStartedAt = ctx.sessionManager.getSessionHoldStartedAt?.(sessionId);
          sendEvent({
            type: "snapshot",
            runId: `hold:${sessionId}`,
            complete: false,
            streamingContent: "",
            liveAssistantSegments: [],
            liveReasoning: [],
            pendingUserMessages: [],
            liveTools: [],
            liveVisuals: [],
            intentText: SESSION_HOLD_INTENT[reason],
            contextSummary: null,
            pendingUserInputs: [],
            pendingElicitations: [],
            pendingShellAuths: [],
            hold: reason,
            ...(holdStartedAt ? { holdStartedAt } : {}),
          });
          return true;
        };
        const unsubscribeHold = ctx.sessionManager.subscribeSessionHold(sessionId, () => {
          if (sendHold()) return;
          unsubscribeHold();
          unsub = null;
          void attach();
        });
        unsub = unsubscribeHold;
        if (!sendHold()) {
          unsubscribeHold();
          unsub = null;
          await attach();
        }
        return;
      }

      if (!bus) {
        const terminalOverlay = ctx.sessionMetaStore.getTerminalOverlay(sessionId);
        const runNotice = getPersistedRunNotice(ctx, sessionId);
        sendEvent({
          type: "snapshot",
          runId: terminalOverlay?.runId ?? sessionId,
          complete: true,
          streamingContent: "",
          liveAssistantSegments: [],
          liveReasoning: [],
          pendingUserMessages: [],
          liveTools: [],
          liveVisuals: [],
          intentText: "",
          contextSummary: null,
          pendingUserInputs: [],
          pendingElicitations: [],
          pendingShellAuths: [],
          ...(terminalOverlay?.turnId ? { turnId: terminalOverlay.turnId } : {}),
          ...(terminalOverlay?.turnInstanceId
            ? { turnInstanceId: terminalOverlay.turnInstanceId }
            : {}),
          ...(terminalOverlay?.type ? { terminalType: terminalOverlay.type } : {}),
          ...(terminalOverlay?.timestamp ? { terminalTimestamp: terminalOverlay.timestamp } : {}),
          ...(runNotice ? { runNotice } : {}),
        });
        return;
      }

      const bufferedEvents: StreamEvent[] = [];
      let hydrated = false;
      const subscription = bus.subscribeWithSnapshot((event) => {
        if (hydrated) {
          sendEvent(event);
        } else {
          bufferedEvents.push(event);
        }
      });
      unsub = subscription.unsubscribe;

      // Buffered cancels refer to the snapshot's pending prompts; never overwrite them here.
      try {
        await ctx.sessionManager.hydratePendingInteractions(sessionId);
      } catch (error) {
        console.warn(
          `[sessions] Failed to settle pending interactions for ${sessionId}:`,
          error instanceof Error ? error.message : error,
        );
      }
      if (connection.closed) return;
      sendEvent(subscription.snapshot);
      hydrated = true;
      for (const event of bufferedEvents) {
        sendEvent(event);
      }
    };
    await attach();
  });

  // GET /sessions/:id/plan — read plan.md from session state directory
  router.get("/sessions/:id/plan", (_req, res) => {
    const sessionId = _req.params.id;
    const planPath = join(getCopilotHome(ctx), "session-state", sessionId, "plan.md");

    try {
      if (!existsSync(planPath)) {
        return res.json({ content: null, lastModified: null });
      }
      const content = readFileSync(planPath, "utf-8");
      const lastModified = statSync(planPath).mtime.toISOString();
      res.json({ content, lastModified });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // Connection observations and tool initialization readiness are independent signals.
  router.get("/sessions/:id/mcp-status", async (req, res) => {
    const sessionId = req.params.id;
    const respondWithReadiness = () => {
      const toolReadiness = ctx.sessionManager.getSessionToolReadiness(sessionId);
      if (!toolReadiness || toolReadiness.state === "ready") return false;
      res.json({ servers: ctx.sessionManager.getCachedMcpStatus(sessionId), toolReadiness });
      return true;
    };
    try {
      if (respondWithReadiness()) return;
      const servers = await timeRequestOperation(
        res,
        "sessions.mcpStatus",
        () => ctx.sessionManager.getMcpStatus(sessionId),
        { sessionId },
      );
      res.json({ servers, toolReadiness: ctx.sessionManager.getSessionToolReadiness(sessionId) ?? null });
    } catch (err) {
      if (respondWithReadiness()) return;
      res.status(500).json({ error: String(err) });
    }
  });
  // POST /sessions/:id/mcp-login - begin OAuth for a remote MCP server attached to this session
  router.post("/sessions/:id/mcp-login", async (req, res) => {
    if (!isRecord(req.body)) return res.status(400).json({ error: "request body is required" });
    const { serverName, forceReauth } = req.body;
    if (typeof serverName !== "string" || !serverName.trim()) {
      return res.status(400).json({ error: "serverName is required" });
    }
    if (forceReauth !== undefined && typeof forceReauth !== "boolean") {
      return res.status(400).json({ error: "forceReauth must be a boolean" });
    }

    try {
      const result = await ctx.sessionManager.loginMcpServer(req.params.id, serverName, { forceReauth });
      res.json(result);
    } catch (err) {
      if (sendSessionCapacityError(res, err)) return;
      const message = err instanceof Error ? err.message : String(err);
      // agent-text-audit: error (the Bridge's own error messages)
      if (/busy session/i.test(message)) return res.status(409).json({ error: message });
      // agent-text-audit: error (the Bridge's own error messages)
      if (/not configured for this session/i.test(message)) return res.status(404).json({ error: message });
      res.status(500).json({ error: message });
    }
  });

  // Agents for a session; `source` tells the client whether the list is live or cached.
  router.get("/sessions/:id/agents", async (req, res) => {
    try {
      const snapshot = await timeRequestOperation(
        res,
        "sessions.agents",
        () => ctx.sessionManager.listSessionAgents(req.params.id),
        { sessionId: req.params.id },
      );
      res.json({
        tasks: snapshot.tasks.map((task) => truncateAgentTaskText(task)),
        source: snapshot.source,
        ...(snapshot.refreshedAt ? { refreshedAt: snapshot.refreshedAt } : {}),
        backgroundAgents: ctx.sessionManager.getBackgroundAgentsSummary(req.params.id),
      });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // GET /sessions/:id/agents/:agentId — one agent's full brief and report; the list has excerpts.
  router.get("/sessions/:id/agents/:agentId", async (req, res) => {
    try {
      const snapshot = await timeRequestOperation(
        res,
        "sessions.agents.detail",
        () => ctx.sessionManager.listSessionAgents(req.params.id),
        { sessionId: req.params.id },
      );
      const task = snapshot.tasks.find((candidate) => candidate.id === req.params.agentId);
      if (!task) return res.status(404).json({ error: "This agent is no longer tracked for the session" });
      res.json({
        task: truncateAgentTaskText(task, AGENT_DETAIL_TEXT_MAX_LENGTH),
        source: snapshot.source,
        ...(snapshot.refreshedAt ? { refreshedAt: snapshot.refreshedAt } : {}),
      });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // POST /sessions/:id/agents/:agentId/cancel — request cancellation of a background agent task.
  router.post("/sessions/:id/agents/:agentId/cancel", async (req, res) => {
    try {
      const result = await ctx.sessionManager.cancelSessionAgent(req.params.id, req.params.agentId);
      if (result === undefined) {
        return res.status(409).json({ error: "Background task cancellation is not available for this session" });
      }
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // Removes a non-working agent for good, freeing a live slot; cancel leaves it listed.
  router.post("/sessions/:id/agents/:agentId/dismiss", async (req, res) => {
    try {
      const result = await ctx.sessionManager.dismissSessionAgent(req.params.id, req.params.agentId);
      if (result.dismissed) return res.json({ dismissed: true });
      const refusal = AGENT_DISMISS_REFUSALS[result.reason];
      res.status(refusal.status).json({ error: refusal.error, reason: result.reason });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // PATCH /sessions/:id — update session metadata (archive/unarchive)
  router.patch("/sessions/:id", (req, res) => {
    const { archived } = req.body;
    if (typeof archived !== "boolean") {
      return res.status(400).json({ error: "archived (boolean) is required" });
    }
    try {
      setSessionArchived(req.params.id, archived);
      res.json({ ok: true, archived });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  router.get("/sessions/:id/workspace", async (req, res) => {
    try {
      const task = resolveWorkspaceTask(ctx, req.params.id, typeof req.query.taskId === "string" ? req.query.taskId : undefined);
      res.json(await buildSessionWorkspaceDetails(ctx, req.params.id, task));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // agent-text-audit: error (the Bridge's own error messages)
      res.status(message === "Task not found" ? 404 : 400).json({ error: message });
    }
  });

  router.put("/sessions/:id/workspace/path", async (req, res) => {
    const cwd = normalizeWorkspacePath(req.body?.cwd);
    if (!cwd) {
      return res.status(400).json({ error: "cwd is required" });
    }
    if (ctx.sessionManager.isSessionBusy(req.params.id)) {
      return res.status(409).json({ error: SESSION_WORKSPACE_BUSY_ERROR });
    }
    try {
      const task = resolveWorkspaceTask(ctx, req.params.id, typeof req.query.taskId === "string" ? req.query.taskId : undefined);
      ctx.sessionManager.setSessionWorkspace(req.params.id, cwd);
      sessionList.invalidate("route:session-workspace:set");
      res.json(await buildSessionWorkspaceDetails(ctx, req.params.id, task));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // agent-text-audit: error (the Bridge's own error messages)
      res.status(message === "Task not found" ? 404 : 400).json({ error: message });
    }
  });

  router.put("/sessions/:id/workspace/worktree", async (req, res) => {
    const cwd = normalizeWorkspacePath(req.body?.cwd);
    if (!cwd) {
      return res.status(400).json({ error: "cwd is required" });
    }
    if (ctx.sessionManager.isSessionBusy(req.params.id)) {
      return res.status(409).json({ error: SESSION_WORKSPACE_BUSY_ERROR });
    }
    try {
      const task = resolveWorkspaceTask(ctx, req.params.id, typeof req.query.taskId === "string" ? req.query.taskId : undefined);
      const details = await buildSessionWorkspaceDetails(ctx, req.params.id, task);
      if (details.availableWorktrees.length === 0) {
        return res.status(409).json({ error: SESSION_WORKTREE_SELECTION_UNAVAILABLE_ERROR });
      }
      const requestedCwd = normalizeWorkspacePathForComparison(cwd);
      const matchesKnownWorktree = details.availableWorktrees.some((worktree) =>
        normalizeWorkspacePathForComparison(worktree.cwd) === requestedCwd);
      if (!matchesKnownWorktree) {
        return res.status(400).json({ error: SESSION_WORKTREE_SELECTION_INVALID_ERROR });
      }
      ctx.sessionManager.setSessionWorkspace(req.params.id, cwd);
      sessionList.invalidate("route:session-workspace:set-worktree");
      res.json(await buildSessionWorkspaceDetails(ctx, req.params.id, task));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // agent-text-audit: error (the Bridge's own error messages)
      res.status(message === "Task not found" ? 404 : 400).json({ error: message });
    }
  });

  router.delete("/sessions/:id/workspace", async (req, res) => {
    if (ctx.sessionManager.isSessionBusy(req.params.id)) {
      return res.status(409).json({ error: SESSION_WORKSPACE_BUSY_ERROR });
    }
    try {
      const requestedTaskId = typeof req.query.taskId === "string" ? req.query.taskId : undefined;
      const task = resolveWorkspaceTask(ctx, req.params.id, requestedTaskId);
      if (requestedTaskId) {
        const taskCwd = normalizeWorkspacePath(task?.cwd);
        if (!taskCwd) {
          return res.status(409).json({ error: SESSION_WORKSPACE_RESET_NOT_CONFIGURED_ERROR });
        }
        ctx.sessionManager.resetSessionWorkspace(req.params.id, { taskId: requestedTaskId, taskCwd });
      } else {
        ctx.sessionManager.resetSessionWorkspace(req.params.id);
      }
      sessionList.invalidate("route:session-workspace:reset");
      res.json(await buildSessionWorkspaceDetails(ctx, req.params.id, task));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // agent-text-audit: error (the Bridge's own error messages)
      res.status(message === "Task not found" ? 404 : 400).json({ error: message });
    }
  });

  // DELETE /sessions/:id — permanently delete a session
  router.delete("/sessions/:id", async (req, res) => {
    const sessionId = req.params.id;
    try {
      await deleteSessionWithOwnedState(sessionId, "route:session:delete");
      emitReadStateChanged();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // POST /sessions/batch — bulk actions on multiple sessions
  router.post("/sessions/batch", async (req, res) => {
    const { action, sessionIds } = req.body;
    const validActions = ["archive", "unarchive", "delete", "markRead"];
    if (!validActions.includes(action)) {
      return res.status(400).json({ error: `action must be one of: ${validActions.join(", ")}` });
    }
    if (!Array.isArray(sessionIds) || sessionIds.length === 0) {
      return res.status(400).json({ error: "sessionIds array is required" });
    }
    const errors: Record<string, string> = {};
    let deletedAny = false;
    if (action === "archive" || action === "unarchive") {
      // One announcement for the whole batch, not one per session.
      Object.assign(errors, setSessionsArchived(ctx, sessionIds, action === "archive").errors);
      return res.json({ ok: Object.keys(errors).length === 0, errors });
    }
    for (const sid of sessionIds) {
      try {
        switch (action) {
          case "delete": {
            await deleteSessionWithOwnedState(sid, "route:session-batch:delete");
            deletedAny = true;
            break;
          }
          case "markRead":
            ctx.readStateStore.markRead(sid, resolveReadThroughActivityAt(sid));
            break;
        }
      } catch (err) {
        errors[sid] = String(err);
      }
    }
    if (action === "markRead" && sessionIds.length > 0) {
      emitReadStateChanged();
    }
    if (action === "delete" && deletedAny) {
      emitReadStateChanged();
    }
    res.json({ ok: Object.keys(errors).length === 0, errors });
  });

  registerCatalogRoutes(router, ctx, () => getCopilotHome(ctx));

  // ── Task routes ───────────────────────────────────────────────────

  router.get("/tasks", (_req, res) => {
    const tasks = ctx.taskStore.listTasksWithoutSessions();
    const tasksWithTags = tasks.map((t) => ({
      ...t,
      tags: ctx.tagStore?.getEntityTags("task", t.id) ?? [],
    }));
    res.json({ tasks: toClientTasks(tasksWithTags) });
  });

  // Static path: registered before /tasks/:id so "overview" is never read as a task ID.
  router.get("/tasks/overview", async (_req, res) => {
    let parsed: ReturnType<typeof toOverviewSessions> | null = null;
    try { parsed = toOverviewSessions(await sessionList.read()); }
    catch (error) { console.error("[tasks] Overview session index unavailable:", error); }
    try { res.json(buildTaskOverview(ctx, parsed?.sessions ?? null, Date.now(), undefined, parsed?.invalid ?? 0)); }
    catch (error) {
      console.error("[tasks] Overview unavailable:", error);
      res.status(503).json({ error: "Task states could not be read. Nothing is implied about your tasks." });
    }
  });

  router.put("/tasks/reorder", (req, res) => {
    const { taskIds } = req.body;
    if (!Array.isArray(taskIds)) return res.status(400).json({ error: "taskIds array is required" });
    try {
      const tasks = ctx.taskStore.reorderTasks(taskIds);
      res.json({ tasks: toClientTasks(tasks) });
    } catch (err) {
      res.status(400).json({ error: String(err) });
    }
  });

  router.post("/tasks", (req, res) => {
    const { title, groupId, kind, workItem, workItems } = req.body;
    if (!title) return res.status(400).json({ error: "title is required" });
    if (workItems !== undefined && (!Array.isArray(workItems) || workItems.length > MAX_INITIAL_WORK_ITEMS)) {
      return res.status(400).json({ error: `workItems must be an array of at most ${MAX_INITIAL_WORK_ITEMS} work items` });
    }
    const initialWorkItems: Array<{ workItemId: string; provider: "ado" | "github" | "linear" }> = [];
    for (const candidate of [...(workItem !== undefined ? [workItem] : []), ...(workItems ?? [])]) {
      if (!isRecord(candidate)) {
        return res.status(400).json({ error: "each work item must be an object" });
      }
      const resolved = resolveWorkItemLink({
        ...candidate,
        providers: ctx.settingsStore.getSettings().providers,
      });
      if (!resolved.ok) return res.status(400).json({ error: resolved.error });
      initialWorkItems.push(resolved.value);
    }
    try {
      const task = ctx.taskStore.createTask(title, groupId, kind, initialWorkItems);
      res.json({ task: toClientTaskResponse(task) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(err instanceof InvalidTaskUpdateError ? 400 : 500).json({ error: message });
    }
  });

  router.get("/tasks/:id", (req, res) => {
    const task = ctx.taskStore.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });
    const tags = ctx.tagStore?.getEntityTags("task", task.id) ?? [];
    res.json({ task: toClientTaskResponse({ ...task, tags }) });
  });

  // A task's archived sessions, newest first and paged, so the panel skips the global archive list.
  router.get("/tasks/:id/archived-sessions", async (req, res) => {
    try {
      const task = ctx.taskStore.getTask(req.params.id);
      if (!task) return res.status(404).json({ error: "Task not found" });

      const limit = parsePositiveIntegerQuery(req.query.limit, "limit", 100, 25);
      const offset = parseNonNegativeIntegerQuery(req.query.offset, "offset", Number.MAX_SAFE_INTEGER, 0);
      // Paged where the links and the archived flags are, so only the page's sessions are read.
      const page = ctx.taskStore.listArchivedSessionIdsForTask(task.id, { limit, offset });
      const sessions = await timeRequestOperation(
        res,
        "tasks.archivedSessions",
        () => sessionList.readSessions(page.sessionIds),
        { taskId: task.id },
      );
      res.json({ sessions, total: page.total, offset });
    } catch (err) {
      if (err instanceof ManagementJobApiError) return res.status(400).json({ error: err.message });
      res.status(500).json({ error: String(err) });
    }
  });

  router.get("/tasks/:id/git-status", async (req, res) => {
    const task = ctx.taskStore.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });
    const taskCwd = task.cwd?.trim();
    if (!taskCwd) {
      return res.json({
        status: "not_configured",
        error: TASK_GIT_STATUS_NOT_CONFIGURED_ERROR,
      });
    }

    try {
      const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true";
      res.json(await timeRequestOperation(
        res,
        "tasks.gitStatus",
        () => readCachedGitWorktreeStatus(taskCwd, { forceRefresh }),
        { taskId: task.id, forceRefresh },
      ));
    } catch (error) {
      res.json({
        status: "unavailable",
        cwd: taskCwd,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // Enriched task data — fetches work item + PR metadata from configured providers
  router.get("/tasks/:id/enriched", async (req, res) => {
    const task = ctx.taskStore.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });

    try {
      const [workItems, pullRequests] = await Promise.all([
        enrichWorkItems(task.workItems),
        enrichPullRequests(task.pullRequests),
      ]);
      res.json({ task: toClientTaskResponse(task), workItems, pullRequests });
    } catch (err) {
      console.error("[enriched] Error:", err);
      res.json({ task: toClientTaskResponse(task), workItems: [], pullRequests: [] });
    }
  });

  router.post("/work-references/preview", async (req, res) => {
    const url = typeof req.body?.url === "string" ? req.body.url : "";
    const reference = parseAdoWorkReferenceUrl(url);
    if (!reference) {
      return res.status(400).json({
        error: "Only Azure DevOps work-item and pull-request links can be previewed.",
      });
    }

    const adoConfig = ctx.settingsStore.getSettings().providers?.ado;
    if (!adoConfig) {
      return res.status(503).json({ error: "The Azure DevOps provider is not configured." });
    }
    if (!matchesAdoOrganization(reference, adoConfig)) {
      return res.status(400).json({
        error: "The Azure DevOps link does not match the configured organization.",
      });
    }

    if (reference.kind === "workItem") {
      const [workItem] = await enrichWorkItems([{
        id: reference.workItemId,
        provider: "ado",
      }]);
      return res.json({ kind: "workItem", workItem });
    }

    const [pullRequest] = await enrichPullRequests([{
      repoId: reference.repoId,
      repoName: reference.repoName,
      prId: reference.prId,
      provider: "ado",
    }]);
    return res.json({ kind: "pullRequest", pullRequest });
  });

  router.get("/tasks/:id/session-storage", async (req, res) => {
    try {
      const task = ctx.taskStore.getTask(req.params.id);
      if (!task) return res.status(404).json({ error: "Task not found" });

      const sessions = await Promise.all(task.sessionIds.map(async (sessionId) => {
        if (!isCanonicalSessionId(sessionId)) {
          return { sessionId, diskSizeBytes: 0 };
        }
        const measurement = await sessionStorageReader.measureSession(sessionId);
        return {
          sessionId,
          diskSizeBytes: measurement.diskSizeBytes,
          ...(measurement.warning ? { storageWarning: measurement.warning } : {}),
        };
      }));
      const totalDiskSizeBytes = sessions.reduce((sum, session) => sum + session.diskSizeBytes, 0);
      res.json({ taskId: task.id, totalDiskSizeBytes, sessions });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  router.patch("/tasks/:id", (req, res) => {
    try {
      const unknownFields = findUnknownFields(req.body, TASK_UPDATE_FIELDS);
      if (unknownFields.length > 0) {
        return res.status(400).json({ error: formatUnknownFieldsError(unknownFields) });
      }
      const previous = ctx.taskStore.getTask(req.params.id);
      const previousInstructions = previous?.instructions ?? "";
      const task = ctx.taskStore.updateTask(req.params.id, {
        title: req.body?.title,
        kind: req.body?.kind,
        muted: req.body?.muted,
        deferred: req.body?.deferred,
        status: req.body?.status,
        completionAction: req.body?.completionAction,
        notes: req.body?.notes,
        instructions: req.body?.instructions,
        playbook: req.body?.playbook,
        priority: req.body?.priority,
        cwd: req.body?.cwd,
        groupId: req.body?.groupId,
        doneWhen: req.body?.doneWhen,
        nextAction: req.body?.nextAction,
        waitingOn: req.body?.waitingOn,
        nextTouchAt: req.body?.nextTouchAt,
      }, requestEditActor(req.headers));
      // Instructions are part of the system prompt, which cached chats only rebuild on resume.
      if ((task.instructions ?? "") !== previousInstructions) {
        ctx.sessionManager.invalidateTaskSessionConfig(task.id, "task instructions changed");
      }
      if (previous?.status === "active" && task.status === "archived") {
        try {
          const { sessionIds, errors } = setSessionsArchived(ctx, settledTaskSessionIds(ctx, task.id), true);
          if (Object.keys(errors).length > 0) console.error(`[tasks] Could not archive some chats of task ${task.id}:`, errors);
          if (sessionIds.length > 0) {
            ctx.readStateStore.markReadMany(sessionIds);
            emitReadStateChanged();
          }
        } catch (error) {
          console.error(`[tasks] Could not settle the chats of archived task ${task.id}:`, error);
        }
      }
      res.json({ task: toClientTaskResponse(task) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = err instanceof InvalidTaskUpdateError
        ? 400
        // agent-text-audit: error (the Bridge's own error messages)
        : /Task .* not found/.test(message)
          ? 404
          : 400;
      res.status(status).json({ error: message });
    }
  });

  router.get("/tasks/:id/momentum-events", (req, res) => {
    const task = ctx.taskStore.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });
    const rawLimit = typeof req.query.limit === "string" ? Number(req.query.limit) : 20;
    if (!Number.isInteger(rawLimit) || rawLimit < 1) {
      return res.status(400).json({ error: "limit must be a positive integer" });
    }
    res.json({ events: ctx.taskStore.listMomentumEvents(task.id, rawLimit) });
  });

  router.get("/tasks/:id/history", (req, res) => {
    const task = ctx.taskStore.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });
    if (!ctx.taskHistoryStore) return res.status(503).json({ error: "Task history is not available" });
    const limit = typeof req.query.limit === "string" ? Number(req.query.limit) : 50;
    const before = typeof req.query.before === "string" ? Number(req.query.before) : undefined;
    if (!Number.isInteger(limit) || limit < 1) return res.status(400).json({ error: "limit must be a positive integer" });
    if (before !== undefined && (!Number.isInteger(before) || before < 1)) {
      return res.status(400).json({ error: "before must be a positive integer" });
    }
    const query = typeof req.query.query === "string" ? req.query.query : undefined;
    res.json({
      entries: ctx.taskHistoryStore.listEntries(task.id, { limit, ...(before ? { before } : {}), ...(query ? { query } : {}) }),
      total: ctx.taskHistoryStore.countEntries(task.id),
    });
  });

  router.post("/tasks/:id/history", (req, res) => {
    const task = ctx.taskStore.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });
    if (!ctx.taskHistoryStore) return res.status(503).json({ error: "Task history is not available" });
    try {
      const entry = ctx.taskHistoryStore.addEntry(task.id, req.body?.text, { source: "user" });
      ctx.globalBus.emit({ type: "task:changed", taskId: task.id });
      res.status(201).json({ entry });
    } catch (err) {
      const status = err instanceof InvalidTaskHistoryEntryError ? 400 : 500;
      res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.delete("/tasks/:id/history/:entryId", (req, res) => {
    const task = ctx.taskStore.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });
    if (!ctx.taskHistoryStore) return res.status(503).json({ error: "Task history is not available" });
    const entryId = Number(req.params.entryId);
    if (!Number.isInteger(entryId) || entryId < 1) return res.status(400).json({ error: "entryId must be a positive integer" });
    if (!ctx.taskHistoryStore.deleteEntry(task.id, entryId)) return res.status(404).json({ error: "History entry not found" });
    ctx.globalBus.emit({ type: "task:changed", taskId: task.id });
    res.json({ ok: true });
  });

  router.post("/tasks/:id/history/reset", (req, res) => {
    const task = ctx.taskStore.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });
    if (!ctx.taskHistoryStore) return res.status(503).json({ error: "Task history is not available" });
    const archive = ctx.taskHistoryStore.resetHistory(task.id);
    if (archive) ctx.globalBus.emit({ type: "task:changed", taskId: task.id });
    res.json({ archive });
  });

  router.get("/tasks/:id/history/archives", (req, res) => {
    const task = ctx.taskStore.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });
    if (!ctx.taskHistoryStore) return res.status(503).json({ error: "Task history is not available" });
    res.json({ archives: ctx.taskHistoryStore.listArchives(task.id) });
  });

  router.get("/tasks/:id/history/archives/:archiveId", (req, res) => {
    const task = ctx.taskStore.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });
    if (!ctx.taskHistoryStore) return res.status(503).json({ error: "Task history is not available" });
    const entries = ctx.taskHistoryStore.listArchivedEntries(task.id, req.params.archiveId);
    if (entries.length === 0) return res.status(404).json({ error: "History archive not found" });
    res.json({ entries });
  });

  router.get("/tasks/:id/completion-reports", (req, res) => {
    const task = ctx.taskStore.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });
    res.json({ reports: ctx.completionReportStore?.listForTask(task.id) ?? [] });
  });

  router.get("/tasks/:id/deletion-preview", (req, res) => {
    const task = ctx.taskStore.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });
    res.json({ preview: buildTaskDeletionPreview(req.params.id) });
  });

  router.delete("/tasks/:id", async (req, res) => {
    const taskId = req.params.id;
    const task = ctx.taskStore.getTask(taskId);
    if (!task) return res.status(404).json({ error: "Task not found" });

    const rawDisposition = req.query.sessionDisposition;
    const disposition = typeof rawDisposition === "string" ? rawDisposition : undefined;
    const preview = buildTaskDeletionPreview(taskId);

    if (disposition === undefined) {
      // Need an explicit disposition unless nothing to decide; ifUntouched lets the UI skip it.
      const nothingToDecide = req.query.ifUntouched === "true"
        ? isTaskUntouched(ctx, task)
        : preview.sessionCount === 0;
      if (nothingToDecide) {
        const { deletedTriggerIds } = ctx.taskStore.deleteTaskCascade(taskId);
        for (const triggerId of deletedTriggerIds) {
          ctx.globalBus.emit({ type: "trigger:changed", taskId, triggerId });
        }
        return res.json({ ok: true, taskDeleted: true, preview });
      }
      return res.status(409).json({
        error: "confirmation_required",
        message: preview.sessionCount === 0
          ? "Task has been used, so deleting it needs confirmation."
          : `Task has ${preview.sessionCount} linked session(s). `
            + "Pass sessionDisposition=archive or sessionDisposition=delete.",
        preview,
      });
    }

    if (disposition !== "archive" && disposition !== "delete") {
      return res.status(400).json({ error: "sessionDisposition must be 'archive' or 'delete'" });
    }

    const fingerprint = typeof req.query.fingerprint === "string" ? req.query.fingerprint : undefined;
    if (fingerprint !== undefined && fingerprint !== preview.fingerprint) {
      return res.status(409).json({
        error: "preview_stale",
        message: "The task's linked sessions changed since the preview was taken.",
        preview,
      });
    }

    if (disposition === "delete" && preview.busySessionIds.length > 0) {
      return res.status(409).json({
        error: "sessions_busy",
        message: `${preview.busySessionIds.length} linked session(s) are busy and cannot be deleted.`,
        preview,
      });
    }

    if (taskDeletionsInFlight.has(taskId)) {
      return res.status(409).json({ error: "deletion_in_progress", preview });
    }
    taskDeletionsInFlight.add(taskId);
    try {
      const result = await deleteTaskWithOwnedState(ctx, taskId, {
        sessionDisposition: disposition,
        deleteSession: (sessionId) =>
          deleteSessionWithOwnedState(sessionId, "route:task:delete", { deferInvalidation: true }),
        onSessionsChanged: (reason) => sessionList.invalidate(reason),
      });
      if (!result.taskDeleted) {
        // Sessions go before the task, so a partial failure keeps the task and stays retryable.
        return res.status(409).json({
          error: "session_disposition_failed",
          message: "Some sessions could not be deleted; the task was kept so you can retry.",
          ...result,
          preview: buildTaskDeletionPreview(taskId),
        });
      }
      emitReadStateChanged();
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      taskDeletionsInFlight.delete(taskId);
    }
  });

  router.post("/tasks/:id/link", async (req, res) => {
    const { type, sessionId } = req.body;
    const request = { ...req.body, providers: ctx.settingsStore.getSettings().providers };
    try {
      let task;
      switch (type) {
        case "session":
          ctx.sessionManager.requireAgentsSettled(sessionId);
          task = ctx.taskStore.linkSession(req.params.id, sessionId);
          // The system prompt names the task and carries its instructions.
          ctx.sessionManager.invalidateSessionConfig(sessionId, "task link changed");
          await ctx.sessionManager.awaitPendingConfigRefresh(sessionId);
          break;
        case "workItem": {
          const link = resolveWorkItemLink(request);
          if (!link.ok) return res.status(400).json({ error: link.error });
          task = ctx.taskStore.linkWorkItem(req.params.id, link.value.workItemId, link.value.provider);
          break;
        }
        case "pr": {
          const link = resolvePullRequestLink(request);
          if (!link.ok) return res.status(400).json({ error: link.error });
          task = ctx.taskStore.linkPR(req.params.id, link.value);
          break;
        }
        default:
          return res.status(400).json({ error: `Unknown link type: ${type}` });
      }
      res.json({ task: toClientTaskResponse(task) });
    } catch (err) {
      res.status(400).json({ error: String(err) });
    }
  });

  router.delete("/tasks/:id/link", async (req, res) => {
    const { type, sessionId } = req.body;
    const request = { ...req.body, providers: ctx.settingsStore.getSettings().providers };
    try {
      let task;
      switch (type) {
        case "session":
          ctx.sessionManager.requireAgentsSettled(sessionId);
          task = ctx.taskStore.unlinkSession(req.params.id, sessionId);
          ctx.sessionManager.invalidateSessionConfig(sessionId, "task link changed");
          await ctx.sessionManager.awaitPendingConfigRefresh(sessionId);
          break;
        case "workItem": {
          const unlink = resolveWorkItemUnlink(request);
          if (!unlink.ok) return res.status(400).json({ error: unlink.error });
          const result = ctx.taskStore.unlinkWorkItem(req.params.id, unlink.value.workItemId, unlink.value.provider);
          if (!result.removed) {
            return res.status(404).json({ error: `Work item ${unlink.value.workItemId} is not linked to this task` });
          }
          task = result.task;
          break;
        }
        case "pr": {
          const unlink = resolvePullRequestUnlink(request);
          if (!unlink.ok) return res.status(400).json({ error: unlink.error });
          task = ctx.taskStore.unlinkPR(req.params.id, unlink.value.repoIds, unlink.value.prId, unlink.value.provider);
          break;
        }
        default:
          return res.status(400).json({ error: `Unknown link type: ${type}` });
      }
      res.json({ task: toClientTaskResponse(task) });
    } catch (err) {
      res.status(400).json({ error: String(err) });
    }
  });

  // Create a session linked to a task with pre-loaded context
  router.post("/tasks/:id/session", async (req, res) => {
    const task = ctx.taskStore.getTask(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });
    if (isRecord(req.body) && "focusLaunch" in req.body) {
      return res.status(410).json({ error: "Focus launch records are retired. Start a normal task session instead." });
    }

    try {
      const creationResult = await resolveSessionCreationOptions(req.body);
      if (creationResult.error) {
        return res.status(creationResult.status ?? 400).json({ error: creationResult.error });
      }
      const scratch = !isWebClientRequest(req.headers);
      if (creationResult.options?.worker && rejectCrossSiteUiMutation(req, res, "Worker chat")) return;
      const comparison = scratch || creationResult.options?.worker || declinesComparison(req.body) ? undefined : await prepareComparison(creationResult.options);
      const result = await ctx.sessionManager.createTaskSession(
        task.id,
        task.title,
        task.workItems,
        task.notes,
        task.cwd,
        undefined,
        {
          background: req.body?.waitForCreation !== true,
          ...creationResult.options,
          ...(comparison ? comparisonLaunchOptions(comparison) : {}),
          ...(scratch ? { expectedSessionId: createScratchSessionId() } : {}),
        },
      );
      if (comparison) {
        ctx.modelComparisons?.register(result.sessionId, comparison, { taskId: task.id, ...launchPlaybook(creationResult.options) });
      }
      sessionList.invalidate("route:task-session:create");

      // A scratch chat starts with the task's context but stays off the task.
      if (!scratch) ctx.taskStore.linkSession(task.id, result.sessionId);

      res.json(result);
    } catch (err) {
      if (sendSessionCapacityError(res, err)) return;
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Start a chat that proposes tidying the task's instructions and notes
  router.post("/tasks/:id/tidy", async (req, res) => {
    if (!ctx.taskStore.getTask(req.params.id)) return res.status(404).json({ error: "Task not found" });
    try {
      const launch = await startTaskTidyChat(ctx, req.params.id, () => sessionList.invalidate("route:task-tidy:create"));
      res.json(launch.ok
        ? { sessionId: launch.sessionId }
        : { sessionId: launch.sessionId, error: "The tidy-up chat started, but its first message wasn't confirmed. Open it to check." });
    } catch (err) {
      if (sendSessionCapacityError(res, err)) return;
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Start a chat that makes the task's page
  router.post("/tasks/:id/page/start", async (req, res) => {
    if (!ctx.taskStore.getTask(req.params.id)) return res.status(404).json({ error: "Task not found" });
    try {
      const launch = await startTaskChat(ctx, req.params.id, buildTaskPagePrompt, () => sessionList.invalidate("route:task-page:create"));
      res.json(launch.ok
        ? { sessionId: launch.sessionId }
        : { sessionId: launch.sessionId, error: "The page chat started, but its first message wasn't confirmed. Open it to check." });
    } catch (err) {
      if (sendSessionCapacityError(res, err)) return;
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Suggested chats on a task: Helm's looks write them; the panel can refresh one task's set.
  const taskStarters = ctx.taskStarters ??= new TaskStartersService(ctx);
  function sendStartersError(res: express.Response, error: unknown): void {
    if (error instanceof TaskStartersError) res.status(error.status).json({ error: error.message });
    else res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
  }
  router.get("/tasks/:id/starters", (req, res) => {
    try { res.json(taskStarters.get(req.params.id)); } catch (error) { sendStartersError(res, error); }
  });
  router.post("/tasks/:id/starters/refresh", (req, res) => {
    try {
      void taskStarters.refresh(req.params.id, { trigger: "manual" });
      res.status(202).json(taskStarters.get(req.params.id));
    } catch (error) { sendStartersError(res, error); }
  });
  router.post("/tasks/:id/starters/:starterId/use", (req, res) => {
    try { taskStarters.close(req.params.id, req.params.starterId, "used", requestEditActor(req.headers)); res.json({ ok: true }); } catch (error) { sendStartersError(res, error); }
  });
  router.delete("/tasks/:id/starters/:starterId", (req, res) => {
    try { taskStarters.close(req.params.id, req.params.starterId, "dismissed", requestEditActor(req.headers)); res.status(204).end(); } catch (error) { sendStartersError(res, error); }
  });

  // ── Checklist routes ─────────────────────────────────────────────

  function sendChecklistError(res: express.Response, error: unknown): void {
    if (error instanceof ChecklistValidationError) {
      res.status(400).json({ error: error.message });
      return;
    }
    if (error instanceof ChecklistNotFoundError) {
      res.status(404).json({ error: error.message });
      return;
    }
    console.error("[checklist] Error:", error);
    res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
  }

  router.get("/tasks/:taskId/checklist-items", (req, res) => {
    res.json({ checklistItems: ctx.checklistStore.listChecklistItems(req.params.taskId) });
  });

  router.post("/tasks/:taskId/checklist-items", (req, res) => {
    try {
      const { text, deadline } = normalizeChecklistItemCreate(req.body);
      const checklistItem = ctx.checklistStore.createChecklistItem(req.params.taskId, text, deadline, { actor: requestEditActor(req.headers) });
      res.json({ checklistItem });
    } catch (err) {
      sendChecklistError(res, err);
    }
  });

  router.post("/checklist-items", (req, res) => {
    try {
      const { text, deadline } = normalizeChecklistItemCreate(req.body);
      const checklistItem = ctx.checklistStore.createChecklistItem(null, text, deadline, { actor: requestEditActor(req.headers) });
      res.json({ checklistItem });
    } catch (err) {
      sendChecklistError(res, err);
    }
  });

  router.patch("/checklist-items/:id", (req, res) => {
    try {
      const updates = normalizeChecklistItemUpdate(req.body);
      const checklistItem = ctx.checklistStore.updateChecklistItem(req.params.id, updates, requestEditActor(req.headers));
      res.json({ checklistItem });
    } catch (err) {
      sendChecklistError(res, err);
    }
  });

  router.delete("/checklist-items/:id", (req, res) => {
    try {
      ctx.checklistStore.deleteChecklistItem(req.params.id, requestEditActor(req.headers));
      res.json({ ok: true });
    } catch (err) {
      sendChecklistError(res, err);
    }
  });

  router.put("/tasks/:taskId/checklist-items/reorder", (req, res) => {
    const { checklistItemIds } = req.body;
    if (!Array.isArray(checklistItemIds)) return res.status(400).json({ error: "checklistItemIds array is required" });
    const checklistItems = ctx.checklistStore.reorderChecklistItems(req.params.taskId, checklistItemIds, requestEditActor(req.headers));
    res.json({ checklistItems });
  });

  router.get("/checklist-items/open", (_req, res) => {
    res.json({ checklistItems: ctx.checklistStore.listAllOpenChecklistItems() });
  });

  // First-class Action routes. Checklist routes remain compatibility aliases.
  router.get("/actions", (req, res) => {
    try {
      const taskId = req.query.taskId === undefined
        ? null
        : (typeof req.query.taskId === "string" ? req.query.taskId : null);
      res.json({ actions: ctx.checklistStore.listChecklistItems(taskId) });
    } catch (error) {
      sendChecklistError(res, error);
    }
  });

  router.get("/actions/open", (_req, res) => {
    res.json({ actions: ctx.checklistStore.listAllOpenChecklistItems() });
  });

  router.post("/actions", (req, res) => {
    try {
      const body = isRecord(req.body) ? req.body : {};
      const unknown = Object.keys(body).filter((key) => !["taskId", "text", "deadline", "key", "sourceUrl"].includes(key));
      if (unknown.length) throw new ChecklistValidationError(`Unknown field(s): ${unknown.join(", ")}`);
      if (body.taskId !== undefined && body.taskId !== null && typeof body.taskId !== "string") {
        throw new ChecklistValidationError("taskId must be a string or null");
      }
      const taskId = body.taskId === undefined || body.taskId === null
        ? null
        : body.taskId;
      const { text, deadline } = normalizeChecklistItemCreate({
        text: body.text,
        ...("deadline" in body ? { deadline: body.deadline } : {}),
      });
      const action = ctx.checklistStore.createChecklistItem(taskId, text, deadline, { key: body.key, sourceUrl: body.sourceUrl, actor: requestEditActor(req.headers) });
      res.status(201).json({ action });
    } catch (error) {
      sendChecklistError(res, error);
    }
  });

  router.patch("/actions/:id", (req, res) => {
    try {
      const action = ctx.checklistStore.updateChecklistItem(
        req.params.id,
        normalizeChecklistItemUpdate(req.body),
        requestEditActor(req.headers),
      );
      res.json({ action });
    } catch (error) {
      sendChecklistError(res, error);
    }
  });

  router.delete("/actions/:id", (req, res) => {
    try {
      ctx.checklistStore.deleteChecklistItem(req.params.id, requestEditActor(req.headers));
      res.json({ ok: true });
    } catch (error) {
      sendChecklistError(res, error);
    }
  });

  router.put("/actions/reorder", (req, res) => {
    try {
      if (!isRecord(req.body) || typeof req.body.taskId !== "string" || !Array.isArray(req.body.actionIds)) {
        throw new ChecklistValidationError("taskId and actionIds are required");
      }
      const actions = ctx.checklistStore.reorderChecklistItems(req.body.taskId, req.body.actionIds, requestEditActor(req.headers));
      res.json({ actions });
    } catch (error) {
      sendChecklistError(res, error);
    }
  });

  router.use(["/focus", "/feed", "/dashboard/attention"], (_req, res) => {
    res.status(410).json({ error: "The dashboard-only system is retired. Use native Tasks, conversations and checklists." });
  });

  // ── Read State routes ─────────────────────────────────────────────

  router.get("/read-state", (_req, res) => {
    res.json(ctx.readStateStore.getReadState());
  });

  function parseReadThroughActivityAt(raw: unknown): string | undefined {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== "string") throw new Error("readThroughActivityAt must be an ISO timestamp");
    const time = Date.parse(raw);
    if (!Number.isFinite(time)) throw new Error("readThroughActivityAt must be an ISO timestamp");
    return new Date(time).toISOString();
  }

  router.post("/read-state/:sessionId", (req, res) => {
    let requestedReadThrough: string | undefined;
    try {
      const body = req.body && typeof req.body === "object" ? req.body as Record<string, unknown> : {};
      requestedReadThrough = parseReadThroughActivityAt(body.readThroughActivityAt);
    } catch (err) {
      return res.status(400).json({ error: err instanceof Error ? err.message : "Invalid readThroughActivityAt" });
    }

    const readThroughActivityAt = resolveReadThroughActivityAt(req.params.sessionId, requestedReadThrough);
    const ts = ctx.readStateStore.markRead(req.params.sessionId, readThroughActivityAt);
    emitReadStateChanged();
    res.json({ ok: true, lastReadAt: ts, readThroughActivityAt });
  });

  router.delete("/read-state/:sessionId", (req, res) => {
    ctx.readStateStore.markUnread(req.params.sessionId);
    emitReadStateChanged();
    res.json({ ok: true });
  });

  // ── Dashboard endpoint ───────────────────────────────────────────

  const buildDashboardChecklistData = (tasks: Task[] = ctx.taskStore.listTasks()): DashboardChecklistData => {
    if (!ctx.taskGroupStore || !ctx.checklistStore) {
      throw new Error("Dashboard checklist stores are not configured.");
    }

    const taskById = new Map(tasks.map((task) => [task.id, task]));
    const taskGroups = ctx.taskGroupStore.listGroups();
    const taskGroupOrderById = new Map(taskGroups.map((group) => [group.id, group.order]));

    const enrichChecklistItem = (checklistItem: ChecklistItem): DashboardChecklistItem => {
      const task = checklistItem.taskId ? taskById.get(checklistItem.taskId) : null;
      const taskGroupId = task?.groupId ?? null;
      const taskGroup = taskGroupId ? ctx.taskGroupStore?.getGroup(taskGroupId) : null;
      return {
        ...checklistItem,
        taskTitle: task?.title ?? (checklistItem.taskId ? "Unknown" : null),
        taskGroupColor: taskGroup?.color ?? null,
        taskOrder: task?.order ?? 0,
        taskStatus: task?.status ?? null,
        taskGroupId,
        taskGroupOrder: taskGroupId ? taskGroupOrderById.get(taskGroupId) ?? null : null,
      };
    };

    return {
      openChecklistItems: ctx.checklistStore.listAllOpenChecklistItems().map(enrichChecklistItem),
      completedChecklistItems: ctx.checklistStore.listRecentlyCompletedChecklistItems().map(enrichChecklistItem),
    };
  };

  const sendDashboardFocus = (_req: express.Request, res: express.Response) => {
    try {
      const t0 = Date.now();
      res.json(buildDashboardChecklistData());
      ctx.telemetryStore?.recordSpan({ name: "dashboard.focus", duration: Date.now() - t0, source: "server" });
    } catch (err) {
      console.error("[dashboard:focus] Error:", err);
      res.status(500).json({ error: String(err) });
    }
  };

  router.get("/dashboard/focus", sendDashboardFocus);

  const workMapBuilds = createWorkMapBuilds();
  const workMapRequest = (query: express.Request["query"]) => {
    const isSet = (value: unknown) => value === "1" || value === "true";
    const includeArchived = isSet(query.includeArchived);
    const assignedToMe = isSet(query.assignedToMe);
    return { includeArchived, assignedToMe, refresh: isSet(query.refresh), filters: `${includeArchived}:${assignedToMe}` };
  };

  router.get("/dashboard/work-map", async (req, res) => {
    try {
      const t0 = Date.now();
      const { includeArchived, assignedToMe, refresh, filters } = workMapRequest(req.query);
      if (refresh) expireAdoProviderData();
      const data = await workMapBuilds.run(filters, {
        tasks: ctx.taskStore.listTasks().filter((task) => includeArchived || task.status === "active"),
        assignedToMe,
        ado: getAdoProvider(),
      }, refresh);
      res.json(data);
      ctx.telemetryStore?.recordSpan({
        name: "dashboard.work_map",
        duration: Date.now() - t0,
        source: "server",
        metadata: {
          enabled: data.enabled,
          workItemCount: data.workItems.length,
          contextWorkItemCount: data.contextWorkItems.length,
          pullRequestCount: data.pullRequests.length,
          taskCount: data.tasks.length,
          warningCount: data.warnings.length,
        },
      });
    } catch (err) {
      console.error("[dashboard:work-map] Error:", err);
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // How far the build for these filters is, for a client that has nothing to show yet.
  router.get("/dashboard/work-map/progress", (req, res) => {
    res.json({ progress: workMapBuilds.progress(workMapRequest(req.query).filters) });
  });

  // Chats a task trigger started, newest first, a page at a time.
  router.get("/triggers/:id/chats", async (req, res) => {
    try {
      const trigger = ctx.triggerService?.get(req.params.id);
      if (!trigger) return res.status(404).json({ error: "Trigger not found." });

      const limit = parsePositiveIntegerQuery(req.query.limit, "limit", 100, 20);
      const offset = parseNonNegativeIntegerQuery(req.query.offset, "offset", Number.MAX_SAFE_INTEGER, 0);

      const { runs: pageRuns, total } = ctx.triggerStore!.listRuns(trigger.id, { limit, offset });

      // Only the page's sessions are read, from their own folders and by id.
      const pageSessionIds = pageRuns.map((run) => run.sessionId);
      const sessions = await ctx.sessionManager.readSessionsFromDisk(pageSessionIds);
      const sessionMap = new Map(sessions.map((s) => [s.sessionId, s]));
      const taskLinks = ctx.taskStore.listTaskLinksBySession(pageSessionIds);
      const meta = ctx.sessionMetaStore.listMetaFor(pageSessionIds);
      const sessionStateDir = join(getCopilotHome(ctx), "session-state");
      const storageMeasurements = new Map<string, Promise<Awaited<ReturnType<SessionStorageReader["measureSession"]>>>>();
      const measureSessionStorage = (sessionId: string) => {
        let measurement = storageMeasurements.get(sessionId);
        if (!measurement) {
          measurement = sessionStorageReader.measureSession(sessionId);
          storageMeasurements.set(sessionId, measurement);
        }
        return measurement;
      };

      const enriched = await Promise.all(
        pageRuns.map(async (run) => {
          const s = sessionMap.get(run.sessionId);
          const archived = meta[run.sessionId]?.archived === true;
          const summary = s?.summary ?? run.sessionId;
          const linkedTaskIds = (taskLinks.get(run.sessionId) ?? []).map((task) => task.id);
          const status = s
            ? getSessionStatus(ctx, run.sessionId)
            : { runState: "idle" as const, pendingUserInputCount: 0, needsUserInput: false, backgroundAgents: emptyBackgroundAgentsSummary("unknown") };
          const [hasPlan, storageMeasurement] = await Promise.all([
            statAsync(join(sessionStateDir, run.sessionId, "plan.md")).then(() => true, () => false),
            measureSessionStorage(run.sessionId),
          ]);
          return {
            ...s,
            runId: run.id,
            recordedAt: run.recordedAt,
            recordedAtKnown: run.recordedAt !== UNKNOWN_RUN_AT,
            ...(run.taskId ? { createdTaskId: run.taskId } : {}),
            sessionId: run.sessionId,
            summary,
            linkedTaskIds,
            ...status,
            hasPlan,
            archived,
            diskSizeBytes: storageMeasurement.diskSizeBytes,
            ...(storageMeasurement.warning ? { storageWarning: storageMeasurement.warning } : {}),
            missing: !s,
          };
        }),
      );
      res.json({
        sessions: enriched,
        total,
        offset,
        limit,
      });
    } catch (err) {
      if (err instanceof ManagementJobApiError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      res.status(500).json({ error: String(err) });
    }
  });

  // ── Server info ─────────────────────────────────────────────────

  router.get("/server/timezone", (_req, res) => {
    res.json({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  });

  router.get("/server/launcher-log", (req, res) => {
    try {
      if (ctx.isStaging) {
        return res.json({
          status: "unavailable",
          error: "Launcher log is unavailable in staging previews.",
        });
      }
      if (!ctx.launcherLogPath) {
        return res.json({
          status: "unavailable",
          error: "Launcher log is unavailable because this server was not started by the launcher.",
        });
      }
      const rawLines = Array.isArray(req.query.lines) ? req.query.lines[0] : req.query.lines;
      const parsedLines = Number.parseInt(String(rawLines ?? ""), 10);
      res.json(readLauncherLogTail(ctx.launcherLogPath, {
        lines: Number.isFinite(parsedLines) ? parsedLines : undefined,
      }));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get("/server/commits", async (req, res) => {
    try {
      const refresh = Array.isArray(req.query.refresh) ? req.query.refresh[0] : req.query.refresh;
      // agent-text-audit: format (query flag)
      const forceRefresh = /^(1|true|yes|on)$/i.test(String(refresh ?? ""));
      res.json(await getBridgeGitRevisions({ forceRefresh }));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Update checks

  function getUpdateChannel(value: unknown): UpdateChannel | undefined {
    const raw = Array.isArray(value) ? value[0] : value;
    if (raw === undefined || raw === null || raw === "") return undefined;
    if (raw === "stable" || raw === "preview") return raw;
    throw new UpdateInstallError(`Unsupported update channel "${String(raw)}". Expected "stable" or "preview".`, 400);
  }

  function rejectCrossSiteUiMutation(
    req: express.Request,
    res: express.Response,
    actionLabel: string,
  ): boolean {
    const secFetchSite = req.get("sec-fetch-site")?.toLowerCase();
    const fetchSiteMatchesUi = secFetchSite === "same-origin" || secFetchSite === "same-site" || secFetchSite === "none";
    if (secFetchSite && !fetchSiteMatchesUi) {
      res.status(403).json({ error: `${actionLabel} must be started from the Bridge UI.` });
      return true;
    }
    const origin = req.get("origin");
    const allowedHosts = new Set<string>();
    const host = req.get("host");
    if (host) allowedHosts.add(host);
    if (process.env.BRIDGE_STAGING_PREVIEW === "true") {
      const forwardedHosts = req.get("x-forwarded-host")
        ?.split(",")
        .map((value) => value.trim())
        .filter(Boolean) ?? [];
      for (const forwardedHost of forwardedHosts) {
        allowedHosts.add(forwardedHost);
      }
    }
    if (origin && allowedHosts.size > 0) {
      try {
        if (!allowedHosts.has(new URL(origin).host)) {
          if (process.env.BRIDGE_STAGING_PREVIEW === "true" && fetchSiteMatchesUi) {
            return false;
          }
          res.status(403).json({ error: `${actionLabel} must be started from the Bridge UI.` });
          return true;
        }
      } catch {
        res.status(403).json({ error: `${actionLabel} origin is invalid.` });
        return true;
      }
    }
    return false;
  }

  function emitManagementJobChanged(job: ManagementJob): void {
    ctx.globalBus.emit({
      type: "management-job:changed",
      jobId: job.id,
      jobType: job.type,
      status: job.status,
    });
  }

  router.post("/management-jobs", (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Management job enqueue")) return;
    try {
      const store = requireManagementJobStore(ctx, res);
      if (!store) return;

      const body = (req.body && typeof req.body === "object" && !Array.isArray(req.body))
        ? req.body as { type?: unknown; input?: unknown }
        : null;
      if (!body) {
        return res.status(400).json({ error: "Request body must be a JSON object." });
      }

      const type = typeof body.type === "string" ? body.type : "";
      if (ctx.isStaging && (type === "self_update" || type === "staging_deploy")) {
        return res.status(404).json({ error: `${type} is not available in staging previews.` });
      }
      const { job, reused } = enqueueManagementJob(ctx, { type, input: body.input });

      if (!reused) emitManagementJobChanged(job);

      const now = new Date();
      const staleAfterMs = managementJobStaleAfterMs();
      res.status(reused ? 200 : 201).json({
        jobId: job.id,
        status: job.status,
        enqueuedAt: job.createdAt,
        reused,
        job: toManagementJobDetailResponse(job, {
          now,
          staleAfterMs,
          logTail: store.readLogTail(job),
        }),
      });
    } catch (err) {
      if (err instanceof ManagementJobEnqueueError) {
        const body: Record<string, unknown> = { error: err.message };
        if (err.activeJob) {
          body.activeJob = toManagementJobSummaryResponse(err.activeJob, {
            now: new Date(),
            staleAfterMs: managementJobStaleAfterMs(),
          });
        }
        return res.status(err.statusCode).json(body);
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get("/management-jobs", (req, res) => {
    try {
      const store = requireManagementJobStore(ctx, res);
      if (!store) return;

      const types = parseManagementJobTypes(req.query.type);
      const statuses = parseManagementJobStatuses(req.query.status);
      const limit = parsePositiveIntegerQuery(req.query.limit, "limit", MAX_MANAGEMENT_JOB_LIST_LIMIT);
      const staleAfterMs = managementJobStaleAfterMs();
      const fetchedAt = new Date();
      const jobs = store.list({ types, statuses, limit });
      const activeJobs = store.listActive();
      const activeSummaries = activeJobs.map((job) =>
        toManagementJobSummaryResponse(job, { now: fetchedAt, staleAfterMs })
      );

      res.json({
        jobs: jobs.map((job) => toManagementJobSummaryResponse(job, { now: fetchedAt, staleAfterMs })),
        activeCount: activeJobs.length,
        runningCount: activeJobs.filter((job) => job.status === "running").length,
        queuedCount: activeJobs.filter((job) => job.status === "queued").length,
        staleCount: activeSummaries.filter((job) => job.stale).length,
        staleAfterMs,
        fetchedAt: fetchedAt.toISOString(),
      });
    } catch (err) {
      if (err instanceof ManagementJobApiError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get("/management-jobs/:id", (req, res) => {
    try {
      const store = requireManagementJobStore(ctx, res);
      if (!store) return;
      const job = store.get(req.params.id);
      if (!job) return res.status(404).json({ error: "Management job not found." });

      const now = new Date();
      const staleAfterMs = managementJobStaleAfterMs();
      res.json(toManagementJobDetailResponse(job, {
        now,
        staleAfterMs,
        logTail: store.readLogTail(job),
      }));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get("/management-jobs/:id/log", (req, res) => {
    try {
      const store = requireManagementJobStore(ctx, res);
      if (!store) return;
      const tailBytes = parsePositiveIntegerQuery(
        req.query.tailBytes,
        "tailBytes",
        MAX_MANAGEMENT_JOB_LOG_TAIL_BYTES,
      );
      const job = store.get(req.params.id);
      if (!job) return res.status(404).json({ error: "Management job not found." });
      res.json({ jobId: job.id, logTail: store.readLogTail(job, tailBytes) });
    } catch (err) {
      if (err instanceof ManagementJobApiError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/management-jobs/:id/cancel", (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Management job cancellation")) return;
    try {
      const store = requireManagementJobStore(ctx, res);
      if (!store) return;
      const job = store.get(req.params.id);
      if (!job) return res.status(404).json({ error: "Management job not found." });
      if (ctx.isStaging && (job.type === "self_update" || job.type === "staging_deploy")) {
        return res.status(404).json({ error: `${job.type} is not available in staging previews.` });
      }

      const now = new Date();
      const staleAfterMs = managementJobStaleAfterMs();
      if (job.status !== "queued") {
        return res.status(409).json(managementJobCancellationConflictBody(job, now, staleAfterMs));
      }

      const cancelled = store.cancel(job.id, "Cancelled from Management Jobs UI.");
      if (!cancelled) return res.status(404).json({ error: "Management job not found." });
      emitManagementJobChanged(cancelled);
      res.json(toManagementJobDetailResponse(cancelled, {
        now: new Date(),
        staleAfterMs,
        logTail: store.readLogTail(cancelled),
      }));
    } catch (err) {
      if (err instanceof ManagementJobNotCancellableError) {
        return res.status(409).json(managementJobCancellationConflictBody(
          err.job,
          new Date(),
          managementJobStaleAfterMs(),
        ));
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/management-jobs/:id/retry", (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Management job retry")) return;
    try {
      const store = requireManagementJobStore(ctx, res);
      if (!store) return;
      const job = store.get(req.params.id);
      if (!job) return res.status(404).json({ error: "Management job not found." });
      if (ctx.isStaging && (job.type === "self_update" || job.type === "staging_deploy")) {
        return res.status(404).json({ error: `${job.type} is not available in staging previews.` });
      }

      const now = new Date();
      const staleAfterMs = managementJobStaleAfterMs();
      if (job.status !== "failed" && job.status !== "cancelled") {
        return res.status(409).json(managementJobConflictBody(
          "Only failed or cancelled management jobs can be retried.",
          job,
          now,
          staleAfterMs,
        ));
      }

      const { job: retried, reused } = enqueueManagementJob(ctx, {
        type: job.type,
        input: job.input,
      });
      if (!reused) emitManagementJobChanged(retried);
      res.json({
        job: toManagementJobDetailResponse(retried, {
          now: new Date(),
          staleAfterMs,
          logTail: store.readLogTail(retried),
        }),
        retriedFrom: job.id,
        reused,
      });
    } catch (err) {
      if (err instanceof ManagementJobEnqueueError) {
        const body: Record<string, unknown> = { error: err.message };
        if (err.activeJob) {
          body.activeJob = toManagementJobSummaryResponse(err.activeJob, {
            now: new Date(),
            staleAfterMs: managementJobStaleAfterMs(),
          });
        }
        return res.status(err.statusCode).json(body);
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get("/updates/check", async (req, res) => {
    try {
      const channel = getUpdateChannel(req.query.channel);
      res.json(await checkForUpdate({
        channel,
        runtimePaths: ctx.runtimePaths,
        env: process.env,
      }));
    } catch (err) {
      const statusCode = err instanceof UpdateInstallError ? err.statusCode : 500;
      res.status(statusCode).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get("/updates/install-status", (_req, res) => {
    try {
      const runtimePaths = ctx.runtimePaths;
      if (!runtimePaths) {
        return res.status(500).json({ error: "Runtime paths are not configured." });
      }
      res.json(readUpdateInstallStatus({ runtimePaths }));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/updates/install", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Update installation")) return;
    try {
      const runtimePaths = ctx.runtimePaths;
      if (!runtimePaths) {
        return res.status(500).json({ error: "Runtime paths are not configured." });
      }
      const channel = getUpdateChannel(req.body?.channel);
      res.status(202).json(await startUpdateInstall({
        channel,
        runtimePaths,
        env: process.env,
      }));
    } catch (err) {
      const statusCode = err instanceof UpdateInstallError ? err.statusCode : 500;
      res.status(statusCode).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get("/browser/diagnostics", async (_req, res) => {
    try {
      res.json(await getBrowserDiagnostics(ctx));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/browser/diagnostics/launch-headed", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Headed browser launch")) return;
    try {
      res.json(await launchHeadedDiagnosticsBrowser(ctx, req.body?.url));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/browser/diagnostics/authenticated/launch-headed", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Authenticated browser launch")) return;
    try {
      res.json(await launchHeadedDiagnosticsBrowser(ctx, req.body?.url));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/browser/diagnostics/close-headed", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Headed browser close")) return;
    try {
      res.json(await closeHeadedDiagnosticsBrowser(ctx));
    } catch (err) {
      if (err instanceof BrowserHeadedCloseError) {
        res.status(400).json({ error: err.message, details: err.details });
        return;
      }
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/browser/diagnostics/authenticated/close-headed", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Authenticated browser close")) return;
    try {
      res.json(await closeHeadedDiagnosticsBrowser(ctx));
    } catch (err) {
      if (err instanceof BrowserHeadedCloseError) {
        res.status(400).json({ error: err.message, details: err.details });
        return;
      }
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/browser/diagnostics/public/reset", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Public browser data reset")) return;
    try {
      res.json(await resetPublicBrowserProfiles(ctx));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/browser/sessions/:browserSessionId/live", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Live browser view")) return;
    try {
      res.json(await getBrowserRuntime(ctx).live.createTicket(req.params.browserSessionId));
    } catch (err) {
      const status = err instanceof BrowserLiveSessionNotFoundError
        ? 404
        : err instanceof BrowserLiveUnavailableError || err instanceof BrowserUnavailableError ? 409 : 500;
      res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/browser/authenticated/live", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Signed-in browser view")) return;
    try {
      res.json(await getBrowserRuntime(ctx).userSession.openLiveView());
    } catch (err) {
      const refused = err instanceof BrowserHandedOffError
        || err instanceof BrowserLiveUnavailableError
        || err instanceof BrowserUnavailableError;
      res.status(refused ? 409 : 500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get("/browser/logins", async (_req, res) => {
    try {
      const logins: BrowserSavedLogin[] = (await getBrowserRuntime(ctx).logins.list()).map((login) => ({
        id: login.id,
        host: loginHost(login),
        username: login.username,
        savedAt: login.savedAt,
        ...(login.failedAt ? { failed: true } : {}),
      }));
      res.json({ logins });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.delete("/browser/logins/:id", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Saved login")) return;
    try {
      const { broker, logins } = getBrowserRuntime(ctx);
      // The vault touches no page, so it neither waits for the browser nor counts as a use.
      const removed = await logins.remove(req.params.id, {
        browserTarget: broker.getAuthenticatedTarget(),
        telemetryStore: ctx.telemetryStore,
        toolName: "browser_logins",
      });
      res.status(removed ? 200 : 404).json(removed ? { ok: true } : { error: "That login is not saved." });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/browser/diagnostics/probe", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Browser context probe")) return;
    try {
      res.json(await probeBrowserContext(ctx, req.body?.context));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post("/browser/diagnostics/authenticated/check/ado", async (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Azure DevOps browser authentication check")) return;
    try {
      res.json(await checkAdoBrowserAuthentication(ctx));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Settings routes ───────────────────────────────────────────────

  router.get("/settings", (_req, res) => {
    try {
      res.json(ctx.settingsStore.getSettings());
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.patch("/settings", async (req, res) => {
    try {
      let prepared = ctx.settingsStore.prepareSettingsUpdate(req.body);
      const models = changedSettingsModels(prepared.current, prepared.next);
      if (models.length > 0) {
        for (const selection of models) {
          const validation = await ctx.sessionManager.validateModelSelection(selection);
          if (!validation.ok) {
            return res.status(400).json({ error: validation.error });
          }
        }

        const latest = ctx.settingsStore.prepareSettingsUpdate(req.body);
        if (
          settingsModelSnapshot(prepared.current) !== settingsModelSnapshot(latest.current)
          || settingsModelSnapshot(prepared.next) !== settingsModelSnapshot(latest.next)
        ) {
          return res.status(409).json({ error: "Settings changed concurrently; retry the update." });
        }
        prepared = latest;
      }

      const prev = prepared.current;
      const updated = ctx.settingsStore.commitPreparedSettingsUpdate(prepared);
      if (prev.helmBriefMode !== updated.helmBriefMode) {
        ctx.globalBus.emit({ type: "helm:changed", reason: "layout" });
      }
      // A layout toggle must not reset provider caches or their rate-limit cooldowns.
      if ("helmBriefMode" in req.body && Object.keys(req.body).length === 1) return res.json(updated);
      clearProviderCache();

      // New or changed packs are fetched in the background; removed git packs lose their checkout.
      if (JSON.stringify(prev.skillPacks ?? []) !== JSON.stringify(updated.skillPacks ?? [])) {
        const before = new Map((prev.skillPacks ?? []).map((pack) => [pack.id, JSON.stringify(pack.source)]));
        const toSync = (updated.skillPacks ?? []).filter((pack) => pack.enabled !== false && before.get(pack.id) !== JSON.stringify(pack.source));
        void (async () => {
          for (const pack of toSync) await ctx.skillPacks?.sync(pack.id).catch(() => undefined);
          await ctx.skillPacks?.pruneRemoved().catch(() => undefined);
          await ctx.skillPacks?.listStatuses().catch(() => undefined);
          await ctx.skillCatalog?.refresh().catch(() => undefined);
        })();
      }

      const computerUseChanged = JSON.stringify(prev.computerUse ?? {}) !== JSON.stringify(updated.computerUse ?? {});
      const imageGenerationChanged = isImageGenerationEnabled(prev) !== isImageGenerationEnabled(updated);
      const modelChanged = prev.model !== updated.model;
      const reasoningChanged = prev.reasoningEffort !== updated.reasoningEffort;
      const contextTierChanged = prev.contextTier !== updated.contextTier;
      const userNameChanged = prev.userName !== updated.userName;

      // These can't change on a live session; evict so the next resume uses the new config.
      if (computerUseChanged || imageGenerationChanged || userNameChanged) {
        const changed = computerUseChanged ? "Computer use" : imageGenerationChanged ? "Image generation" : "Your name";
        console.log(`[settings] ${changed} changed — evicting cached sessions for re-resume`);
        void ctx.sessionManager.evictAllCachedSessions();
      } else if (modelChanged || reasoningChanged || contextTierChanged) {
        // Model changes apply to future sessions; cached ones keep the model in their SDK state.
        const reasons = [
          modelChanged ? "model" : null,
          reasoningChanged ? "reasoning effort" : null,
          contextTierChanged ? "context tier" : null,
        ].filter(Boolean).join(" & ");
        console.log(`[settings] ${reasons} changed — applies to new sessions only`);
      }

      console.log("[settings] Settings updated");
      res.json(updated);
    } catch (err) {
      const status = err instanceof SettingsValidationError ? 400 : 500;
      res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  function computerUseStatus() {
    const settings = ctx.settingsStore.getSettings();
    const { pluginDirectory: _pluginDirectory, ...plugin } = resolveComputerUsePlugin();
    const { executablePath: _executablePath, ...cua } = ctx.cuaDriver?.getStatus()
      ?? { supported: false, installed: false, version: CUA_DRIVER_RELEASE.version, installing: false };
    return {
      enabled: settings.computerUse?.enabled === true,
      engine: resolveComputerUseEngine(settings),
      awayAfterMinutes: resolveComputerUseAwayMinutes(settings),
      plugin,
      cua,
    };
  }

  // GET /computer-use/status — the chosen engine and whether each one is ready
  router.get("/computer-use/status", (_req, res) => {
    try {
      res.json(computerUseStatus());
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // POST /computer-use/cua/install — download and verify the pinned Cua Driver release
  router.post("/computer-use/cua/install", (req, res) => {
    if (rejectCrossSiteUiMutation(req, res, "Cua Driver installation")) return;
    const installer = ctx.cuaDriver;
    if (!installer) return res.status(503).json({ error: "Cua Driver installation is not available here." });
    if (!installer.getStatus().supported) return res.status(400).json({ error: "Cua Driver is not available for this platform." });
    const wasInstalled = installer.getStatus().installed;
    void installer.install()
      .then(() => {
        // Chats built before the install have no desktop tools; rebuild them on their next turn.
        if (!wasInstalled) void ctx.sessionManager.evictAllCachedSessions();
      })
      .catch(() => undefined);
    res.status(202).json(computerUseStatus());
  });

  // GET /mcp-status — global MCP server status from any recent session
  router.get("/mcp-status", (_req, res) => {
    try {
      const servers = ctx.sessionManager.getLatestMcpStatus();
      res.json({ servers });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // GET /models/roles — what each kind of work runs on (Settings › Models)
  router.get("/models/roles", async (_req, res) => {
    try {
      const settings = ctx.settingsStore.getSettings();
      const models = await ctx.sessionManager.listModels().catch(() => undefined);
      res.json(describeModelRoles(settings, models, MODEL_ROLES));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // GET /models — list available models from the Copilot SDK
  router.get("/models", async (_req, res) => {
    try {
      const models = await ctx.sessionManager.listModels();
      res.json({ models });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  // GET /models/client-info — when the current SDK/CLI client object was created
  router.get("/models/client-info", (_req, res) => {
    try {
      res.json({ createdAt: ctx.sessionManager.getBackendCreatedAt() });
    } catch (err) {
      res.status(500).json({ error: String(err) });
    }
  });

  router.post("/models/refresh", async (_req, res) => {
    try {
      res.json(await ctx.sessionManager.refreshModels());
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ── Docs / Knowledge Base ─────────────────────────────────────────

  if (ctx.docsStore && ctx.docsIndex) {
    const docs = ctx.docsStore;
    const docsIdx = ctx.docsIndex;
    const docsSnapshots = ctx.docsSnapshotStore;
    const createPreDeleteDocsSnapshot = () => {
      if (!docsSnapshots) return;
      try {
        docsSnapshots.createSnapshot({
          reason: "pre-delete",
          allowEmpty: false,
          skipIfRecentMs: PRE_DELETE_SNAPSHOT_MIN_INTERVAL_MS,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Cannot delete docs page because pre-delete snapshot failed: ${message}`);
      }
    };

    // A save from an older revision is refused so it can't silently undo an agent's later write.
    const docsEditConflict = (pagePath: string, baseModified: unknown) => {
      if (typeof baseModified !== "string" || !baseModified) return null;
      const current = docs.readPage(pagePath);
      if (!current?.modified || current.modified === baseModified) return null;
      return {
        error: "This page changed after you started editing it.",
        code: "docs_page_conflict" as const,
        currentModified: current.modified,
      };
    };

    router.get("/docs/tree", (_req, res) => {
      try {
        const tree = docs.listTree();
        const hasRootIndex = docs.readPage("index") !== null;
        let decorated = tree;
        try {
          decorated = docsIdx.decorateTree(tree);
        } catch (error) {
          // Titles are a nicety; the filesystem tree alone is still a usable answer.
          console.warn(`[docs] Tree metadata unavailable: ${error instanceof Error ? error.message : String(error)}`);
        }
        res.json({ tree: decorated, hasRootIndex });
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    router.get("/docs/search", (req, res) => {
      try {
        const q = String(req.query.q || "");
        const limit = parsePositiveIntegerQuery(req.query.limit, "limit", 200, 50);
        const offset = parseNonNegativeIntegerQuery(req.query.offset, "offset", Number.MAX_SAFE_INTEGER, 0);
        const prefix = ["1", "true"].includes(String(req.query.prefix ?? "").toLowerCase());
        res.json(prefix ? docsIdx.search(q, limit, offset, { prefix: true }) : docsIdx.search(q, limit, offset));
      } catch (err) {
        if (err instanceof ManagementJobApiError) {
          return res.status(err.statusCode).json({ error: err.message });
        }
        const ftsError = docsFtsHttpError(err);
        if (ftsError) return res.status(ftsError.status).json(ftsError.body);
        res.status(500).json({ error: String(err) });
      }
    });

    // Wikilink resolution
    router.get("/docs/resolve", (req, res) => {
      try {
        const target = String(req.query.target || "");
        if (!target) return res.status(400).json({ error: "target is required" });
        const resolved = docsIdx.resolveWikilink(target);
        if (!resolved) return res.status(404).json({ error: "Page not found", target });
        res.json(resolved);
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    router.post("/docs/resolve", (req, res) => {
      try {
        const { targets } = req.body;
        if (!Array.isArray(targets)) return res.status(400).json({ error: "targets array is required" });
        res.json(docsIdx.resolveWikilinks(targets));
      } catch (err) {
        res.status(500).json({ error: String(err) });
      }
    });

    router.post("/docs/reindex", (_req, res) => {
      try {
        const result = docsIdx.reindex();
        res.json(result);
      } catch (err) {
        const ftsError = docsFtsHttpError(err);
        if (ftsError) return res.status(ftsError.status).json(ftsError.body);
        res.status(500).json({ error: String(err) });
      }
    });

    // Page CRUD — explicit sub-path to avoid wildcard conflicts
    router.get("/docs/pages/*path", (req, res) => {
      try {
        const raw = req.params.path;
        const pagePath = Array.isArray(raw) ? raw.join("/") : String(raw);
        const page = docs.readPage(pagePath);
        if (!page) return res.status(404).json({ error: "Page not found" });
        res.json(page);
      } catch (err) {
        const message = thrownMessage(err) || String(err);
        res.status(err instanceof DocsStoreValidationError ? 400 : 500).json({ error: message });
      }
    });

    router.put("/docs/pages/*path", (req, res) => {
      try {
        const raw = req.params.path;
        const pagePath = Array.isArray(raw) ? raw.join("/") : String(raw);
        const { content, frontmatter, body, baseModified } = req.body ?? {};
        // The editor sends { frontmatter, body } to serialize here; agents send raw { content }.
        let rawContent: string;
        if (typeof content === "string") rawContent = content;
        else if (isRecord(frontmatter) && typeof body === "string") rawContent = serializeDocContent(frontmatter, body);
        else return res.status(400).json({ error: "content is required" });
        const conflict = docsEditConflict(pagePath, baseModified);
        if (conflict) return res.status(409).json(conflict);
        const page = docs.writePage(pagePath, rawContent);
        const indexResult = docsIdx.indexPage(page);
        res.json({ path: page.path, success: true, ...docsIndexMutationWarning(indexResult) });
      } catch (err) {
        const ftsError = docsFtsHttpError(err);
        if (ftsError) return res.status(ftsError.status).json(ftsError.body);
        res.status(400).json({ error: thrownMessage(err) || String(err) });
      }
    });

    router.delete("/docs/pages/*path", (req, res) => {
      try {
        const raw = req.params.path;
        const pagePath = Array.isArray(raw) ? raw.join("/") : String(raw);
        const result = docs.deleteUserPage(pagePath, createPreDeleteDocsSnapshot);
        let indexResult: DocsFtsMutationResult | undefined;
        if (result.deleted) {
          indexResult = docsIdx.removePage(result.path);
        }
        res.json({ ...result, ...docsIndexMutationWarning(indexResult) });
      } catch (err) {
        const ftsError = docsFtsHttpError(err);
        if (ftsError) return res.status(ftsError.status).json(ftsError.body);
        const message = thrownMessage(err) || String(err);
        res.status(err instanceof DocsStoreValidationError ? 400 : 500).json({ error: message });
      }
    });

    // DB collection routes use a wildcard (*) for nested folders, e.g. areas/cooking/recipes
    const paramPath = (raw: string | string[] | undefined): string => Array.isArray(raw) ? raw.join("/") : String(raw);

    router.get("/docs/schema/*folder", (req, res) => {
      try {
        const folder = paramPath(req.params.folder);
        const schema = docs.readSchema(folder);
        if (!schema) return res.status(404).json({ error: "Schema not found" });
        const entries = docs.listDbEntries(folder);
        res.json({ ...schema, entryCount: entries.length });
      } catch (err) {
        const message = thrownMessage(err) || String(err);
        res.status(err instanceof DocsStoreValidationError ? 400 : 500).json({ error: message });
      }
    });

    router.put("/docs/schema/*folder", (req, res) => {
      try {
        const folder = paramPath(req.params.folder);
        const { name, fields } = req.body;
        if (!name || !Array.isArray(fields)) return res.status(400).json({ error: "name and fields are required" });
        const schema = docs.writeSchema(folder, { name, fields });
        docsIdx.notifyChanged({ kind: "schema", path: folder });
        res.json({ ...schema, success: true });
      } catch (err) {
        res.status(400).json({ error: thrownMessage(err) || String(err) });
      }
    });

    router.get("/docs/db/*folder", (req, res) => {
      try {
        const folder = paramPath(req.params.folder);
        const limit = parsePositiveIntegerQuery(req.query.limit, "limit", 10000, 10000);
        const offset = parseNonNegativeIntegerQuery(req.query.offset, "offset", Number.MAX_SAFE_INTEGER, 0);
        const sortField = req.query._sort as string | undefined;
        const sortOrder = (req.query._order as string | undefined) === "asc" ? "asc" as const : "desc" as const;
        const includeBody = ["1", "true", "yes", "on"].includes(String(req.query._includeBody ?? "").toLowerCase());

        // Extract field filters from query (skip meta params)
        const filters: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(req.query)) {
          if (key.startsWith("_") || key === "limit" || key === "offset") continue;
          filters[key] = value;
        }

        const result = docsIdx.queryByFolder(
          folder,
          Object.keys(filters).length ? filters : undefined,
          sortField ? { field: sortField, order: sortOrder } : undefined,
          limit,
          offset,
          includeBody,
        );
        res.json(result);
      } catch (err) {
        const message = thrownMessage(err) || String(err);
        res.status(err instanceof DocsStoreValidationError || err instanceof ManagementJobApiError ? 400 : 500).json({ error: message });
      }
    });

    router.post("/docs/db/*folder", (req, res) => {
      try {
        const folder = paramPath(req.params.folder);
        const { fields, body } = docs.normalizeDbEntryInput(req.body ?? {}, "add", folder);
        const entry = docs.addDbEntry(folder, fields, body);
        // Index the new page
        const page = docs.readPage(entry.path);
        const indexResult = page ? docsIdx.indexPage(page) : undefined;
        res.json({ path: entry.path, slug: entry.slug, success: true, ...docsIndexMutationWarning(indexResult) });
      } catch (err) {
        const ftsError = docsFtsHttpError(err);
        if (ftsError) return res.status(ftsError.status).json(ftsError.body);
        res.status(400).json({ error: thrownMessage(err) || String(err) });
      }
    });

    router.patch("/docs/db/*path", (req, res) => {
      try {
        const fullPath = paramPath(req.params.path);
        const lastSlash = fullPath.lastIndexOf("/");
        const folder = lastSlash === -1 ? "" : fullPath.slice(0, lastSlash);
        const slug = lastSlash === -1 ? "" : fullPath.slice(lastSlash + 1);
        if (!folder || !slug) return res.status(400).json({ error: "Path must be folder/slug" });
        const conflict = docsEditConflict(fullPath, req.body?.baseModified);
        if (conflict) return res.status(409).json(conflict);
        const { baseModified: _baseModified, ...entryInput } = req.body ?? {};
        const { fields, body } = docs.normalizeDbEntryInput(entryInput, "update", folder);
        const entry = docs.updateDbEntry(folder, slug, fields, body);
        // Re-index the updated page
        const page = docs.readPage(entry.path);
        const indexResult = page ? docsIdx.indexPage(page) : undefined;
        res.json({ path: entry.path, success: true, ...docsIndexMutationWarning(indexResult) });
      } catch (err) {
        const ftsError = docsFtsHttpError(err);
        if (ftsError) return res.status(ftsError.status).json(ftsError.body);
        res.status(400).json({ error: thrownMessage(err) || String(err) });
      }
    });

    router.delete("/docs/db/*path", (req, res) => {
      try {
        const fullPath = paramPath(req.params.path);
        const lastSlash = fullPath.lastIndexOf("/");
        const folder = lastSlash === -1 ? "" : fullPath.slice(0, lastSlash);
        const slug = lastSlash === -1 ? "" : fullPath.slice(lastSlash + 1);
        if (!folder || !slug) return res.status(400).json({ error: "Path must be folder/slug" });
        const result = docs.deleteDbEntry(folder, slug, createPreDeleteDocsSnapshot);
        let indexResult: DocsFtsMutationResult | undefined;
        if (result.deleted) {
          indexResult = docsIdx.removePage(result.path);
        }
        res.json({ ...result, ...docsIndexMutationWarning(indexResult) });
      } catch (err) {
        const ftsError = docsFtsHttpError(err);
        if (ftsError) return res.status(ftsError.status).json(ftsError.body);
        const message = thrownMessage(err) || String(err);
        res.status(err instanceof DocsStoreValidationError ? 400 : 500).json({ error: message });
      }
    });
  }

  // ── Telemetry routes ────────────────────────────────────────────

  const parseTelemetrySpan = (
    span: unknown,
  ): { id?: string; name: string; sessionId?: string; duration: number; metadata?: Record<string, unknown> } | null => {
    // An array has no name, so it was rejected by the name check before.
    if (!isRecord(span)) return null;
    const { id, name, duration, sessionId, metadata } = span;
    if (!name || typeof name !== "string" || typeof duration !== "number") return null;
    if (id != null && typeof id !== "string") return null;
    if (sessionId != null && typeof sessionId !== "string") return null;
    if (metadata != null && !isRecord(metadata)) return null;
    return {
      ...(id != null ? { id } : {}),
      name,
      duration,
      ...(sessionId != null ? { sessionId } : {}),
      ...(metadata != null ? { metadata } : {}),
    };
  };

  router.post("/telemetry", (req, res) => {
    if (!ctx.telemetryStore) return res.status(501).json({ error: "Telemetry not available" });
    const span = parseTelemetrySpan(req.body);
    if (!span) {
      return res.status(400).json({ error: "name (string) and duration (number) are required" });
    }
    ctx.telemetryStore.recordSpan({ ...span, ingestKey: span.id, source: "client" });
    res.json({ ok: true });
  });

  router.post("/telemetry/batch", (req, res) => {
    if (!ctx.telemetryStore) return res.status(501).json({ error: "Telemetry not available" });
    const { spans } = req.body ?? {};
    if (!Array.isArray(spans)) {
      return res.status(400).json({ error: "spans array is required" });
    }

    const parsed = spans.map(parseTelemetrySpan);
    const invalidIndex = parsed.findIndex((span) => span == null);
    if (invalidIndex >= 0) {
      return res.status(400).json({ error: `Invalid telemetry span at index ${invalidIndex}` });
    }

    ctx.telemetryStore.recordSpans(parsed.map((span) => ({
      ...span!,
      ingestKey: span!.id,
      source: "client",
    })));
    res.json({ ok: true, accepted: parsed.length });
  });

  // An unknown API URL must not fall through to the SPA's index.html.
  router.use((req, res, next) => {
    if (req.method === "OPTIONS") return next();
    res.status(404).json({ error: "API route not found" });
  });
  return router;
}
