import { randomUUID } from "node:crypto";
import {
  getContextPromptTokensForTier,
  isCopilotContextTier,
  modelSupportsLongContext,
  resolveContextTierForModel,
  type CopilotContextTier,
  type CopilotModelContextMetadata,
} from "../shared/copilot-context.js";
import { isRecord } from "../shared/is-record.js";
import { resolveSupportedReasoningEffort } from "../shared/reasoning-effort.js";
import {
  SESSION_MODEL_MOVE_OUTCOMES,
  canMoveFrom,
  type SessionModelMoveRetry,
  type SessionModelMoveCandidate,
  type SessionModelMoveJob,
  type SessionModelMoveOutcome,
  type SessionModelMovePlan,
  type SessionModelMoveRequest,
  type SessionModelMoveResult,
  type SessionModelUsage,
  type SessionModelUsageOptions,
} from "../shared/session-model-move.js";
import { isCanonicalSessionId } from "./outbound-attachments.js";
import type { SessionModelSwitchResult } from "./session-manager.js";

/** Reading hundreds of event logs takes seconds; more readers would crowd other file I/O. */
const SCAN_CONCURRENCY = 8;
/** Form, dry run and move share one read; stale is fine, as each switch re-reads the model. */
const USAGE_CACHE_MS = 60_000;
/** A dead runtime or full session cache fails every chat alike; stop instead of trying them all. */
const MAX_CONSECUTIVE_FAILURES = 3;
/** Moving chats to the model they are on only makes sense to change their effort or context. */
const SAME_MODEL_ERROR = "fromModel and toModel must differ unless reasoningEffort or contextTier is given";

export interface SessionModelMoveSessionState {
  model?: string;
  reasoningEffort?: string;
  contextTier?: CopilotContextTier;
}

export interface SessionModelMoverDeps {
  listSessions(includeArchived: boolean): Promise<Array<{ sessionId: string; title?: string }>>;
  isSessionArchived(sessionId: string): boolean;
  getSessionModelState(sessionId: string): Promise<SessionModelMoveSessionState>;
  isSessionBusy(sessionId: string): boolean;
  isSessionLoaded(sessionId: string): boolean;
  setSessionModel(
    sessionId: string,
    model: string,
    reasoningEffort?: string,
    contextTier?: CopilotContextTier,
    options?: { compactionDecision?: "compact"; expectedModel: string },
  ): Promise<SessionModelSwitchResult>;
  /** Unloads a chat the move loaded, so long moves don't leave every chat's processes running. */
  unloadSession(sessionId: string): Promise<unknown>;
  listModels(): Promise<readonly CopilotModelContextMetadata[]>;
  now?: () => number;
  createId?: () => string;
  /** Starts the background work. Tests pass their own to await the returned promise. */
  schedule?: (run: () => Promise<void>) => void;
}

/** The request cannot be carried out as written; the caller should fix it. */
export class SessionModelMoveRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionModelMoveRequestError";
  }
}

/** Only one move runs at a time, since each one loads and unloads chats in the shared runtime. */
export class SessionModelMoveInProgressError extends Error {
  constructor(readonly job: SessionModelMoveJob) {
    super(`A move to ${job.toModel} is already running`);
    this.name = "SessionModelMoveInProgressError";
  }
}

interface ScannedSession extends Omit<SessionModelMoveCandidate, "model"> {
  model?: string;
}

/** Undefined lets the switch carry the chat's own effort over. */
export function resolveMoveReasoningEffort(
  requested: string | undefined,
  current: string | undefined,
  target: CopilotModelContextMetadata | undefined,
): string | undefined {
  if (requested) return requested;
  if (!target) return undefined;
  return resolveSupportedReasoningEffort(current, target.supportedReasoningEfforts);
}

/** Long context when the chat's window exceeds the target's standard one; 1M-only counts. */
export function resolveMoveContextTier(
  requested: CopilotContextTier | undefined,
  current: CopilotContextTier | undefined,
  source: CopilotModelContextMetadata | undefined,
  target: CopilotModelContextMetadata | undefined,
): CopilotContextTier | undefined {
  if (requested) return requested;
  if (!modelSupportsLongContext(target)) return undefined;
  if (current === "long_context") return "long_context";
  const currentWindow = getContextPromptTokensForTier(source, resolveContextTierForModel(source, current));
  const targetStandardWindow = getContextPromptTokensForTier(target, "default");
  return currentWindow !== undefined && targetStandardWindow !== undefined && currentWindow > targetStandardWindow
    ? "long_context"
    : undefined;
}

function emptyCounts(): Record<SessionModelMoveOutcome, number> {
  return Object.fromEntries(SESSION_MODEL_MOVE_OUTCOMES.map((outcome) => [outcome, 0])) as Record<
    SessionModelMoveOutcome,
    number
  >;
}

function snapshot(job: SessionModelMoveJob): SessionModelMoveJob {
  return { ...job, fromModels: [...job.fromModels], counts: { ...job.counts }, results: job.results.map((result) => ({ ...result })) };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Checks the shape of a move request body. Whether the new model exists is the caller's check. */
export function parseSessionModelMoveRequest(
  body: unknown,
): { request: SessionModelMoveRequest } | { retry: SessionModelMoveRetry } | { error: string } {
  if (!isRecord(body)) return { error: "A JSON body is required" };
  const { fromModel, fromModels, toModel, reasoningEffort, contextTier, compact, sessionIds, dryRun, includeArchived, retryJobId } = body;
  if (retryJobId !== undefined) {
    if (typeof retryJobId !== "string" || !retryJobId || typeof compact !== "boolean" || Object.keys(body).length !== 2) {
      return { error: "A retry takes only retryJobId and compact" };
    }
    return { retry: { retryJobId, compact } };
  }
  if (fromModel !== undefined && fromModels !== undefined) return { error: "Give either fromModel or fromModels, not both" };
  const sources: unknown = fromModel === undefined ? fromModels : [fromModel];
  if (!Array.isArray(sources) || !sources.length || !sources.every((id: unknown): id is string => typeof id === "string" && !!id.trim())) {
    return { error: "Give a fromModel or a non-empty fromModels list of model IDs" };
  }
  if (typeof toModel !== "string" || !toModel.trim()) return { error: "toModel must be a non-empty string" };
  if (reasoningEffort !== undefined && (typeof reasoningEffort !== "string" || !reasoningEffort.trim())) {
    return { error: "reasoningEffort must be a non-empty string" };
  }
  if (contextTier !== undefined && !isCopilotContextTier(contextTier)) {
    return { error: "contextTier must be default or long_context" };
  }
  if (compact !== undefined && typeof compact !== "boolean") return { error: "compact must be a boolean" };
  if (dryRun !== undefined && typeof dryRun !== "boolean") return { error: "dryRun must be a boolean" };
  if (includeArchived !== undefined && typeof includeArchived !== "boolean") {
    return { error: "includeArchived must be a boolean" };
  }
  if (
    sessionIds !== undefined
    && (!Array.isArray(sessionIds) || sessionIds.length === 0 || !sessionIds.every(isCanonicalSessionId))
  ) {
    return { error: "sessionIds must be a non-empty array of session IDs" };
  }
  return {
    request: {
      fromModels: sources,
      toModel: toModel.trim(),
      ...(reasoningEffort ? { reasoningEffort: reasoningEffort.trim() } : {}),
      ...(contextTier ? { contextTier } : {}),
      ...(compact ? { compact } : {}),
      ...(sessionIds ? { sessionIds: sessionIds as string[] } : {}),
      ...(includeArchived ? { includeArchived } : {}),
      ...(dryRun ? { dryRun } : {}),
    },
  };
}

export function createSessionModelMover(deps: SessionModelMoverDeps) {
  const now = deps.now ?? Date.now;
  const createId = deps.createId ?? randomUUID;
  const schedule = deps.schedule ?? ((run: () => Promise<void>) => { setImmediate(() => { void run(); }); });
  let job: SessionModelMoveJob | undefined;
  let originalCandidates: SessionModelMoveCandidate[] = [];
  const usageScans = new Map<boolean, { at: number; scan: Promise<ScannedSession[]> }>();

  async function scanSessions(includeArchived: boolean): Promise<ScannedSession[]> {
    const sessions = await deps.listSessions(includeArchived);
    const scanned = new Array<ScannedSession>(sessions.length);
    let next = 0;
    const reader = async () => {
      for (let index = next++; index < sessions.length; index = next++) {
        const session = sessions[index]!;
        let state: SessionModelMoveSessionState = {};
        try {
          state = await deps.getSessionModelState(session.sessionId);
        } catch {
          // Counted as a chat whose model is unknown.
        }
        scanned[index] = {
          sessionId: session.sessionId,
          ...(session.title ? { title: session.title } : {}),
          busy: deps.isSessionBusy(session.sessionId),
          ...(state.model ? { model: state.model } : {}),
          ...(state.reasoningEffort ? { reasoningEffort: state.reasoningEffort } : {}),
          ...(state.contextTier ? { contextTier: state.contextTier } : {}),
        };
      }
    };
    await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, sessions.length) }, reader));
    return scanned;
  }

  function scanSessionsOnce({ includeArchived = false, refresh = false }: SessionModelUsageOptions) {
    const cached = usageScans.get(includeArchived);
    if (!refresh && cached && now() - cached.at < USAGE_CACHE_MS) return cached;
    const entry = { at: now(), scan: scanSessions(includeArchived) };
    usageScans.set(includeArchived, entry);
    entry.scan.catch(() => {
      if (usageScans.get(includeArchived) === entry) usageScans.delete(includeArchived);
    });
    return entry;
  }

  async function getUsage(options: SessionModelUsageOptions = {}): Promise<SessionModelUsage> {
    const entry = scanSessionsOnce(options);
    const scanned = await entry.scan;
    const scannedAt = new Date(entry.at).toISOString();
    const byModel = new Map<string, { sessionCount: number; busyCount: number }>();
    let unknownCount = 0;
    for (const session of scanned) {
      if (!session.model) {
        unknownCount += 1;
        continue;
      }
      const entry = byModel.get(session.model) ?? { sessionCount: 0, busyCount: 0 };
      entry.sessionCount += 1;
      if (session.busy) entry.busyCount += 1;
      byModel.set(session.model, entry);
    }
    return {
      scannedAt,
      sessionCount: scanned.length,
      unknownCount,
      models: [...byModel]
        .map(([model, entry]) => ({ model, ...entry }))
        .sort((left, right) => right.sessionCount - left.sessionCount || left.model.localeCompare(right.model)),
    };
  }

  async function plan(request: SessionModelMoveRequest): Promise<SessionModelMovePlan> {
    const toModel = request.toModel.trim();
    const sources = new Set((request.fromModels ?? [request.fromModel]).map((model) => model.trim()));
    if (!sources.size || sources.has("") || !toModel) throw new SessionModelMoveRequestError("Source and destination are required");
    if (!canMoveFrom(toModel, toModel, request.reasoningEffort, request.contextTier)) sources.delete(toModel);
    const fromModels = [...sources];
    const fromModel = fromModels[0];
    if (!fromModel) throw new SessionModelMoveRequestError(SAME_MODEL_ERROR);
    const only = request.sessionIds ? new Set(request.sessionIds) : undefined;
    const sessions: SessionModelMoveCandidate[] = [];
    for (const entry of await scanSessionsOnce(request).scan) {
      const { sessionId, model } = entry;
      if (!model || !sources.has(model) || (only && !only.has(sessionId))) continue;
      if (!request.includeArchived && deps.isSessionArchived(sessionId)) continue;
      sessions.push({ ...entry, model });
    }
    return { dryRun: true, fromModel, fromModels, toModel, sessions };
  }

  function record(active: SessionModelMoveJob, result: SessionModelMoveResult): void {
    active.results.push(result);
    active.counts[result.outcome] += 1;
    active.processed += 1;
    active.updatedAt = new Date(now()).toISOString();
  }

  async function moveOne(
    active: SessionModelMoveJob,
    candidate: SessionModelMoveCandidate,
    source: CopilotModelContextMetadata | undefined,
    target: CopilotModelContextMetadata | undefined,
  ): Promise<SessionModelMoveResult> {
    const { sessionId, model: expectedModel } = candidate;
    const base = { sessionId, previousModel: expectedModel, ...(candidate.title ? { title: candidate.title } : {}) };
    if (deps.isSessionBusy(sessionId)) return { ...base, outcome: "busy" };

    // The scan can be minutes old by now, and the chat may have been switched by hand since.
    let state: SessionModelMoveSessionState;
    try {
      state = await deps.getSessionModelState(sessionId);
    } catch (error) {
      return { ...base, outcome: "failed", detail: `Its current model could not be read: ${errorMessage(error)}` };
    }
    if (state.model !== expectedModel) {
      return {
        ...base,
        outcome: "changed",
        detail: state.model ? `Now on ${state.model}` : "Its current model could not be read",
      };
    }

    const outOfScope = () => !active.includeArchived && deps.isSessionArchived(sessionId);
    const archived: SessionModelMoveResult = { ...base, outcome: "changed", detail: "Archived since the count" };
    if (outOfScope()) return archived;

    const previous = {
      ...(state.reasoningEffort ? { previousReasoningEffort: state.reasoningEffort } : {}),
      ...(state.contextTier ? { previousContextTier: state.contextTier } : {}),
    };
    const reasoningEffort = resolveMoveReasoningEffort(active.reasoningEffort, state.reasoningEffort, target);
    const contextTier = resolveMoveContextTier(active.contextTier, state.contextTier, source, target);
    // A same-model move that changes nothing here: the chat already has what was asked.
    if (
      expectedModel === active.toModel
      && (reasoningEffort === undefined || reasoningEffort === state.reasoningEffort)
      && (contextTier ?? state.contextTier ?? "default") === (state.contextTier ?? "default")
    ) {
      return { ...base, outcome: "moved", ...previous };
    }
    const wasLoaded = deps.isSessionLoaded(sessionId);
    try {
      let result = await deps.setSessionModel(sessionId, active.toModel, reasoningEffort, contextTier, { expectedModel });
      if (result.status === "confirmation_required") {
        const { currentTokens, targetLimit } = result.confirmation;
        if (!active.compact) {
          return {
            ...base,
            outcome: "needs-compaction",
            detail: `${currentTokens.toLocaleString("en-US")} tokens, and ${active.toModel} takes ${targetLimit.toLocaleString("en-US")}`,
          };
        }
        if (outOfScope()) return archived;
        result = await deps.setSessionModel(sessionId, active.toModel, reasoningEffort, contextTier, {
          expectedModel, compactionDecision: "compact",
        });
      }
      if (result.status === "cancelled" && result.sourceChanged) {
        return { ...base, outcome: "changed", detail: result.warning };
      }
      if (result.status === "confirmation_required" || result.status === "cancelled") {
        return {
          ...base,
          outcome: "failed",
          detail: (result.status === "cancelled" ? result.warning : undefined) ?? "The runtime did not apply the switch",
        };
      }
      return { ...base, outcome: "moved", ...previous };
    } catch (error) {
      const message = errorMessage(error);
      // A turn that started between the check above and the switch.
      return /busy/i.test(message) ? { ...base, outcome: "busy" } : { ...base, outcome: "failed", detail: message };
    } finally {
      if (!wasLoaded) {
        await deps.unloadSession(sessionId).catch((error: unknown) => {
          console.warn(`[model-move] [${sessionId.slice(0, 8)}] Could not unload the chat: ${errorMessage(error)}`);
        });
      }
    }
  }

  async function run(
    active: SessionModelMoveJob,
    candidates: SessionModelMoveCandidate[],
    pending: Map<string, SessionModelMoveResult>,
  ): Promise<void> {
    const models = new Map<string, CopilotModelContextMetadata>();
    try {
      for (const model of await deps.listModels()) models.set(model.id, model);
    } catch (error) {
      console.warn(`[model-move] Model catalog unavailable: ${errorMessage(error)}`);
    }
    const target = models.get(active.toModel);

    let consecutiveFailures = 0;
    for (const candidate of candidates) {
      if (active.cancelRequested) {
        active.status = "cancelled";
        break;
      }
      active.currentSessionId = candidate.sessionId;
      let result: SessionModelMoveResult;
      try {
        result = await moveOne(active, candidate, models.get(candidate.model), target);
      } catch (error) {
        result = {
          sessionId: candidate.sessionId,
          previousModel: candidate.model,
          ...(candidate.title ? { title: candidate.title } : {}),
          outcome: "failed",
          detail: errorMessage(error),
        };
      }
      pending.delete(candidate.sessionId);
      record(active, result);
      consecutiveFailures = result.outcome === "failed" ? consecutiveFailures + 1 : 0;
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES && candidate !== candidates.at(-1)) {
        active.status = "stopped";
        active.stopReason = `${MAX_CONSECUTIVE_FAILURES} chats in a row failed. The last error: ${result.detail ?? "unknown"}`;
        break;
      }
    }

    // Stopping partway through a retry must not erase the outcomes it did not revisit.
    for (const result of pending.values()) record(active, result);
    if (active.status === "running") active.status = "completed";
    delete active.currentSessionId;
    active.completedAt = new Date(now()).toISOString();
    active.updatedAt = active.completedAt;
    usageScans.clear();
    const { counts } = active;
    console.log(
      `[model-move] ${active.status}: ${active.fromModels.join(", ")} -> ${active.toModel}, ${counts.moved} moved, `
      + `${counts.busy} busy, ${counts["needs-compaction"]} need compaction, ${counts.changed} changed, `
      + `${counts.failed} failed, ${active.total - active.processed} not tried`,
    );
  }

  function getRunningJob(): SessionModelMoveJob | undefined {
    return job?.status === "running" ? job : undefined;
  }

  function assertNoMoveRunning(): void {
    const running = getRunningJob();
    if (running) throw new SessionModelMoveInProgressError(snapshot(running));
  }

  function launch(
    request: Pick<SessionModelMoveJob, "fromModel" | "fromModels" | "toModel" | "reasoningEffort" | "contextTier">
      & Pick<SessionModelMoveRequest, "compact" | "includeArchived">,
    candidates: SessionModelMoveCandidate[],
    previous?: SessionModelMoveJob,
  ): SessionModelMoveJob {
    const startedAt = new Date(now()).toISOString();
    const active: SessionModelMoveJob = {
      id: createId(),
      status: candidates.length > 0 ? "running" : "completed",
      fromModel: request.fromModel,
      fromModels: request.fromModels,
      toModel: request.toModel,
      includeArchived: request.includeArchived === true,
      ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
      ...(request.contextTier ? { contextTier: request.contextTier } : {}),
      compact: request.compact === true,
      startedAt,
      updatedAt: startedAt,
      ...(candidates.length > 0 ? {} : { completedAt: startedAt }),
      total: previous?.total ?? candidates.length,
      processed: 0,
      counts: emptyCounts(),
      cancelRequested: false,
      results: [],
    };
    const pending = new Map<string, SessionModelMoveResult>();
    if (previous) {
      const queued = new Set(candidates.map((candidate) => candidate.sessionId));
      for (const result of previous.results) {
        if (queued.has(result.sessionId)) pending.set(result.sessionId, result);
        else record(active, result);
      }
    } else {
      originalCandidates = candidates;
    }
    job = active;
    if (candidates.length > 0) {
      console.log(`[model-move] started: ${active.fromModels.join(", ")} -> ${active.toModel}, ${candidates.length} chat(s)`);
      schedule(() => run(active, candidates, pending));
    }
    return snapshot(active);
  }

  async function start(request: SessionModelMoveRequest): Promise<SessionModelMoveJob> {
    assertNoMoveRunning();
    const { sessions, fromModel, fromModels, toModel } = await plan(request);
    assertNoMoveRunning();
    return launch({ ...request, fromModel, fromModels, toModel }, sessions);
  }

  function retry({ retryJobId, compact }: SessionModelMoveRetry): SessionModelMoveJob {
    assertNoMoveRunning();
    if (!job || job.id !== retryJobId) throw new SessionModelMoveRequestError("This move has expired. Start a new move.");
    const outcomes = new Map(job.results.map((result) => [result.sessionId, result.outcome]));
    const candidates = originalCandidates.filter(({ sessionId }) => {
      const outcome = outcomes.get(sessionId);
      return compact ? outcome === "needs-compaction" : !outcome || outcome === "busy" || outcome === "failed";
    });
    if (!candidates.length) throw new SessionModelMoveRequestError("No chats left to retry.");
    // Untried chats go first so repeated failures cannot keep blocking the rest.
    if (!compact) candidates.sort((a, b) => Number(outcomes.has(a.sessionId)) - Number(outcomes.has(b.sessionId)));
    return launch({ ...job, compact }, candidates, job);
  }

  function getJob(): SessionModelMoveJob | undefined {
    return job ? snapshot(job) : undefined;
  }

  /** Stops a running move after the chat it is switching; chats already moved stay moved. */
  function cancel(): SessionModelMoveJob | undefined {
    const running = getRunningJob();
    if (running) {
      running.cancelRequested = true;
      running.updatedAt = new Date(now()).toISOString();
    }
    return getJob();
  }

  return { getUsage, plan, start, retry, getJob, cancel };
}

export type SessionModelMover = ReturnType<typeof createSessionModelMover>;
