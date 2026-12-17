import { randomUUID } from "node:crypto";
import {
  isSessionResetJobTerminal,
  toSessionResetJobSummary,
  type SessionResetJob,
  type SessionResetJobSummary,
  type SessionResetMode,
  type StartSessionResetResponse,
} from "../shared/session-reset.js";
import { SessionResetError, type ResetSessionResult } from "./session-manager.js";

export interface StartSessionResetInput {
  sourceSessionId: string;
  mode: SessionResetMode;
  customInstructions?: string;
  carryForward?: boolean;
}

export interface SessionResetExecutionHandle {
  run: () => Promise<ResetSessionResult>;
  cancel: () => void;
}

interface CreateSessionResetJobManagerOptions {
  /** Synchronously validates and acquires the session hold before returning the async runner. */
  beginReset: (input: StartSessionResetInput) => SessionResetExecutionHandle;
  onJobChanged?: (job: SessionResetJobSummary) => void;
  now?: () => number;
  createId?: () => string;
  schedule?: (run: () => void) => void;
  terminalRetentionMs?: number;
  maxTerminalJobs?: number;
}

interface StoredSessionResetJob extends SessionResetJob {
  dedupeKey: string;
}

const DEFAULT_TERMINAL_RETENTION_MS = 24 * 60 * 60_000;
const DEFAULT_MAX_TERMINAL_JOBS = 100;

function normalizeCarryForward(mode: SessionResetMode, carryForward?: boolean): boolean {
  return mode === "fresh" ? carryForward !== false : false;
}

function createDedupeKey(input: StartSessionResetInput): string {
  const carryForward = normalizeCarryForward(input.mode, input.carryForward);
  const instructions = input.customInstructions?.trim() ?? "";
  return `${input.sourceSessionId}\n${input.mode}\n${String(carryForward)}\n${instructions}`;
}

function toFullSnapshot(job: StoredSessionResetJob): SessionResetJob {
  const { dedupeKey: _dedupeKey, ...snapshot } = job;
  return { ...snapshot };
}

export function createSessionResetJobManager({
  beginReset,
  onJobChanged,
  now = Date.now,
  createId = randomUUID,
  schedule = (run) => { queueMicrotask(run); },
  terminalRetentionMs = DEFAULT_TERMINAL_RETENTION_MS,
  maxTerminalJobs = DEFAULT_MAX_TERMINAL_JOBS,
}: CreateSessionResetJobManagerOptions) {
  const jobs = new Map<string, StoredSessionResetJob>();
  const activeJobIdBySession = new Map<string, string>();

  function emitChanged(job: StoredSessionResetJob): void {
    try {
      onJobChanged?.(toSessionResetJobSummary(toFullSnapshot(job)));
    } catch { /* listeners must not disrupt job transitions */ }
  }

  function pruneTerminalJobs(): void {
    const cutoff = now() - terminalRetentionMs;
    const terminalJobs = [...jobs.values()]
      .filter((job) => isSessionResetJobTerminal(job.status))
      .sort((left, right) =>
        Date.parse(left.completedAt ?? left.updatedAt) - Date.parse(right.completedAt ?? right.updatedAt));

    for (const job of terminalJobs) {
      if (Date.parse(job.completedAt ?? job.updatedAt) < cutoff) {
        jobs.delete(job.id);
      }
    }

    const retainedTerminalJobs = terminalJobs.filter((job) => jobs.has(job.id));
    const overflow = retainedTerminalJobs.length - maxTerminalJobs;
    for (let index = 0; index < overflow; index += 1) {
      jobs.delete(retainedTerminalJobs[index].id);
    }
  }

  async function processJob(jobId: string, handle: SessionResetExecutionHandle): Promise<void> {
    const job = jobs.get(jobId);
    if (!job || job.status !== "queued") {
      handle.cancel();
      return;
    }

    const startedAt = new Date(now()).toISOString();
    job.status = "running";
    job.startedAt = startedAt;
    job.updatedAt = startedAt;
    emitChanged(job);

    try {
      const result = await handle.run();
      if (result.mode === "compact") {
        job.sessionId = result.sessionId;
        job.tokensRemoved = result.tokensRemoved;
        job.messagesRemoved = result.messagesRemoved;
        if (result.summary !== undefined) job.summary = result.summary;
      } else {
        job.sessionId = result.sessionId;
        job.taskId = result.taskId;
        job.triggersRemainOnPrevious = result.triggersRemainOnPrevious;
        job.hasHandoffSummary = Boolean(result.handoffSummary);
        if (result.handoffSummary !== undefined) job.handoffSummary = result.handoffSummary;
      }
      job.status = "succeeded";
    } catch (error) {
      job.status = "failed";
      job.error = error instanceof Error ? error.message : String(error);
    } finally {
      const completedAt = new Date(now()).toISOString();
      job.completedAt = completedAt;
      job.updatedAt = completedAt;
      if (activeJobIdBySession.get(job.sourceSessionId) === job.id) {
        activeJobIdBySession.delete(job.sourceSessionId);
      }
      emitChanged(job);
      pruneTerminalJobs();
    }
  }

  function start(input: StartSessionResetInput): StartSessionResetResponse {
    pruneTerminalJobs();
    const dedupeKey = createDedupeKey(input);
    const activeJobId = activeJobIdBySession.get(input.sourceSessionId);
    if (activeJobId) {
      const activeJob = jobs.get(activeJobId);
      if (activeJob && !isSessionResetJobTerminal(activeJob.status)) {
        if (activeJob.dedupeKey === dedupeKey) {
          return { job: toSessionResetJobSummary(toFullSnapshot(activeJob)), reused: true };
        }
        throw new SessionResetError("busy", "A context reset is already running for this session");
      }
      activeJobIdBySession.delete(input.sourceSessionId);
    }

    const handle = beginReset(input);
    const timestamp = new Date(now()).toISOString();
    const job: StoredSessionResetJob = {
      id: createId(),
      sourceSessionId: input.sourceSessionId,
      mode: input.mode,
      carryForward: normalizeCarryForward(input.mode, input.carryForward),
      status: "queued",
      createdAt: timestamp,
      updatedAt: timestamp,
      dedupeKey,
    };
    jobs.set(job.id, job);
    activeJobIdBySession.set(input.sourceSessionId, job.id);
    emitChanged(job);

    try {
      schedule(() => {
        void processJob(job.id, handle);
      });
    } catch (error) {
      jobs.delete(job.id);
      activeJobIdBySession.delete(input.sourceSessionId);
      handle.cancel();
      throw error;
    }

    return { job: toSessionResetJobSummary(toFullSnapshot(job)), reused: false };
  }

  function get(jobId: string): SessionResetJob | undefined {
    pruneTerminalJobs();
    const job = jobs.get(jobId);
    return job ? toFullSnapshot(job) : undefined;
  }

  function list(opts?: { sessionId?: string }): SessionResetJobSummary[] {
    pruneTerminalJobs();
    const filterId = opts?.sessionId;
    return [...jobs.values()]
      .filter((job) => !filterId || job.sourceSessionId === filterId || job.sessionId === filterId)
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .map((job) => toSessionResetJobSummary(toFullSnapshot(job)));
  }

  return { start, get, list };
}

export type SessionResetJobManager = ReturnType<typeof createSessionResetJobManager>;
