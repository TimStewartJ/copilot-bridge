import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, openSync, readSync, statSync, closeSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { isRecord } from "../shared/is-record.js";
import type { DatabaseSync } from "./db.js";
import { runImmediateTransaction } from "./db-transaction.js";
import {
  pruneRetainedLogFiles,
  removeRetainedFiles,
  resolveLogRetentionPolicy,
  selectRetentionDeletions,
  type LogRetentionPolicy,
} from "./log-retention.js";
import { isPathAtOrUnder, pathsEqual } from "./path-utils.js";
import { MANAGEMENT_JOB_DELIVERY_ID_PREFIX } from "./deferred-prompt-store.js";
import {
  isDeployAwaitingActivation,
  markManagementJobResultSeen,
  queueManagementJobDelivery,
  reconcileManagementJobDeliveries,
  suppressManagementJobDelivery,
  withdrawPendingManagementJobDeliveries,
} from "./management-job-delivery.js";

export const MANAGEMENT_JOB_TYPES = ["self_update", "staging_preview", "staging_deploy"] as const;
export const MANAGEMENT_JOB_STATUSES = ["queued", "running", "succeeded", "failed", "cancelled"] as const;

export type ManagementJobType = typeof MANAGEMENT_JOB_TYPES[number];
export type ManagementJobStatus = typeof MANAGEMENT_JOB_STATUSES[number];

export interface ManagementJob {
  id: string;
  type: ManagementJobType;
  status: ManagementJobStatus;
  input: unknown;
  result?: unknown;
  error?: string;
  logPath?: string;
  runnerPid?: number;
  heartbeatAt?: string;
  cancelRequestedAt?: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  /** Session whose tool call queued the job; it receives the job's final result. */
  originSessionId?: string;
}

export interface ManagementJobEnqueueOptions {
  originSessionId?: string;
}

export interface ManagementJobStore {
  enqueue(type: ManagementJobType, input?: unknown, options?: ManagementJobEnqueueOptions): ManagementJob;
  get(id: string): ManagementJob | null;
  list(options?: ManagementJobListOptions): ManagementJob[];
  listActive(types?: readonly ManagementJobType[]): ManagementJob[];
  listDeploysAwaitingActivation(): ManagementJob[];
  claimNext(options?: ClaimNextManagementJobOptions): ManagementJob | null;
  claimNextDeploy(options?: ClaimNextManagementJobOptions): ManagementJob | null;
  heartbeat(id: string, runnerPid?: number): void;
  succeed(id: string, result?: unknown): ManagementJob;
  fail(id: string, error: string, result?: unknown): ManagementJob;
  cancel(id: string, reason?: string): ManagementJob | null;
  readLogTail(jobOrId: ManagementJob | string, maxBytes?: number): string;
  /** The origin session read the final status itself; do not also send it the result. */
  markResultSeen(job: ManagementJob): boolean;
  suppressResultDelivery(job: ManagementJob, sessionId: string, reason: string): boolean;
  /** Stop must suppress both queued results and results of previews that are still running. */
  suppressPreviewResultDeliveries(sessionId: string): number;
  /** Queue results of recently finished jobs whose final transition did not queue one. */
  reconcileResultDeliveries(nowMs?: number): number;
  pruneRetention(options?: ManagementJobRetentionOptions): Promise<ManagementJobRetentionResult>;
}

export interface ManagementJobRetentionOptions {
  policy?: Partial<LogRetentionPolicy>;
  env?: NodeJS.ProcessEnv;
  nowMs?: number;
  graceMs?: number;
}

export interface ManagementJobRetentionResult {
  deletedJobIds: string[];
  deletedLogPaths: string[];
  failedLogDeletions: number;
}

export interface CreateManagementJobStoreOptions {
  dataDir: string;
  now?: () => Date;
}

export interface ClaimNextManagementJobOptions {
  runnerPid?: number;
  staleAfterMs?: number;
  types?: readonly ManagementJobType[];
}

export interface ManagementJobListOptions {
  types?: readonly ManagementJobType[];
  statuses?: readonly ManagementJobStatus[];
  limit?: number;
  order?: "created-desc" | "created-asc";
}

interface ManagementJobRow {
  id: string;
  type: string;
  status: string;
  input: string;
  result: string | null;
  error: string | null;
  logPath: string | null;
  runnerPid: number | null;
  heartbeatAt: string | null;
  cancelRequestedAt: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  originSessionId?: string | null;
}

export class ActiveManagementJobError extends Error {
  readonly activeJob: ManagementJob;

  constructor(activeJob: ManagementJob) {
    super(`A ${activeJob.type} management job is already ${activeJob.status}.`);
    this.name = "ActiveManagementJobError";
    this.activeJob = activeJob;
  }
}

export class ManagementJobNotCancellableError extends Error {
  readonly job: ManagementJob;

  constructor(job: ManagementJob) {
    super(`Only queued management jobs can be cancelled; ${job.id} is ${job.status}.`);
    this.name = "ManagementJobNotCancellableError";
    this.job = job;
  }
}

const ACTIVE_STATUSES: readonly ManagementJobStatus[] = ["queued", "running"];
const CUTOVER_TYPES: readonly ManagementJobType[] = ["self_update", "staging_deploy"];
export const DEFAULT_MANAGEMENT_JOB_STALE_AFTER_MS = 5 * 60_000;
export const DEFAULT_MANAGEMENT_JOB_LIST_LIMIT = 50;
export const MAX_MANAGEMENT_JOB_LIST_LIMIT = 200;
export const MANAGEMENT_JOB_MAX_AGE_DAYS_ENV = "BRIDGE_MANAGEMENT_JOB_MAX_AGE_DAYS";
export const MANAGEMENT_JOB_MAX_COUNT_ENV = "BRIDGE_MANAGEMENT_JOB_MAX_COUNT";
export const DEFAULT_MANAGEMENT_JOB_MAX_AGE_DAYS = 30;
export const DEFAULT_MANAGEMENT_JOB_MAX_COUNT = 200;
const DEFAULT_STALE_AFTER_MS = DEFAULT_MANAGEMENT_JOB_STALE_AFTER_MS;
const DEFAULT_LOG_TAIL_BYTES = 16 * 1024;

function nowIso(now: () => Date): string {
  return now().toISOString();
}

function jsonStringify(value: unknown): string {
  return JSON.stringify(value ?? {});
}

function parseJson(value: string | null): unknown {
  if (value === null) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function optionalText(value: string | null): string | undefined {
  return value ?? undefined;
}

function optionalNumber(value: number | null): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function assertManagementJobType(value: string): ManagementJobType {
  if ((MANAGEMENT_JOB_TYPES as readonly string[]).includes(value)) return value as ManagementJobType;
  throw new Error(`Unknown management job type in database: ${value}`);
}

function assertManagementJobStatus(value: string): ManagementJobStatus {
  if ((MANAGEMENT_JOB_STATUSES as readonly string[]).includes(value)) return value as ManagementJobStatus;
  throw new Error(`Unknown management job status in database: ${value}`);
}

export function isManagementJobType(value: string): value is ManagementJobType {
  return (MANAGEMENT_JOB_TYPES as readonly string[]).includes(value);
}

export function isManagementJobStatus(value: string): value is ManagementJobStatus {
  return (MANAGEMENT_JOB_STATUSES as readonly string[]).includes(value);
}

export function getManagementJobStaleAfterMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.BRIDGE_MANAGEMENT_JOB_STALE_AFTER_MS);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_MANAGEMENT_JOB_STALE_AFTER_MS;
}

function rowToJob(row: ManagementJobRow): ManagementJob {
  return {
    id: row.id,
    type: assertManagementJobType(row.type),
    status: assertManagementJobStatus(row.status),
    input: parseJson(row.input) ?? {},
    result: parseJson(row.result),
    error: optionalText(row.error),
    logPath: optionalText(row.logPath),
    runnerPid: optionalNumber(row.runnerPid),
    heartbeatAt: optionalText(row.heartbeatAt),
    cancelRequestedAt: optionalText(row.cancelRequestedAt),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    startedAt: optionalText(row.startedAt),
    completedAt: optionalText(row.completedAt),
    originSessionId: optionalText(row.originSessionId ?? null),
  };
}

function placeholders(values: readonly unknown[]): string {
  return values.map(() => "?").join(", ");
}

function normalizeManagementJobListLimit(limit: number | undefined): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return DEFAULT_MANAGEMENT_JOB_LIST_LIMIT;
  return Math.min(MAX_MANAGEMENT_JOB_LIST_LIMIT, Math.max(1, Math.floor(limit)));
}

function validateListTypes(types: readonly ManagementJobType[] | undefined): readonly ManagementJobType[] | undefined {
  if (types === undefined) return undefined;
  for (const type of types) {
    if (!isManagementJobType(type)) throw new Error(`Unsupported management job type: ${String(type)}`);
  }
  return types;
}

function validateListStatuses(statuses: readonly ManagementJobStatus[] | undefined): readonly ManagementJobStatus[] | undefined {
  if (statuses === undefined) return undefined;
  for (const status of statuses) {
    if (!isManagementJobStatus(status)) throw new Error(`Unsupported management job status: ${String(status)}`);
  }
  return statuses;
}

function findActiveExclusiveJob(db: DatabaseSync): ManagementJob | null {
  const row = db.prepare(`
    SELECT *
    FROM management_jobs
    WHERE type IN (${placeholders(CUTOVER_TYPES)})
      AND status IN (${placeholders(ACTIVE_STATUSES)})
    ORDER BY createdAt ASC
    LIMIT 1
  `).get(...CUTOVER_TYPES, ...ACTIVE_STATUSES) as ManagementJobRow | undefined;
  return row ? rowToJob(row) : null;
}

function normalizedStagingDir(input: unknown): string {
  const record = isRecord(input) ? input : {};
  const value = String(record.stagingDir ?? "").trim();
  return value ? resolve(value) : "";
}

function findStagingJob(
  db: DatabaseSync,
  type: "staging_preview" | "staging_deploy",
  input: unknown,
): ManagementJob | null {
  const stagingDir = normalizedStagingDir(input);
  if (!stagingDir) return null;
  const statuses = type === "staging_deploy"
    ? [...ACTIVE_STATUSES, "succeeded"] as const
    : ACTIVE_STATUSES;
  const rows = db.prepare(`
    SELECT *
    FROM management_jobs
    WHERE type = ?
      AND status IN (${placeholders(statuses)})
    ORDER BY createdAt ASC
  `).all(type, ...statuses) as unknown as ManagementJobRow[];
  const active = rows
    .map(rowToJob)
    .find((job) => (
      (job.status !== "succeeded" || isDeployAwaitingActivation(job))
      && pathsEqual(normalizedStagingDir(job.input), stagingDir)
    ));
  return active ?? null;
}

/** Older finished jobs of the same kind and worktree (any self-update): their results are stale. */
function findSupersededJobIds(
  db: DatabaseSync,
  type: ManagementJobType,
  input: unknown,
  originSessionId: string,
): string[] {
  const stagingDir = normalizedStagingDir(input);
  if (type !== "self_update" && !stagingDir) return [];
  const rows = db.prepare(`
    SELECT *
    FROM management_jobs
    WHERE type = ?
      AND originSessionId = ?
      AND status NOT IN (${placeholders(ACTIVE_STATUSES)})
  `).all(type, originSessionId, ...ACTIVE_STATUSES) as unknown as ManagementJobRow[];
  return rows
    .map(rowToJob)
    .filter((job) => type === "self_update" || pathsEqual(normalizedStagingDir(job.input), stagingDir))
    .map((job) => job.id);
}

/** A job's final status must be recorded even when its result cannot be queued for the session. */
function queueDeliveryWithoutFailingJob(db: DatabaseSync, job: ManagementJob, timestamp: string): void {
  try {
    queueManagementJobDelivery(db, job, timestamp);
  } catch (error) {
    console.error(`[management-jobs] Could not queue the result of job ${job.id} for its session:`, error);
  }
}

function getJobRow(db: DatabaseSync, id: string): ManagementJobRow | undefined {
  return db.prepare("SELECT * FROM management_jobs WHERE id = ?").get(id) as ManagementJobRow | undefined;
}

function createLogPath(dataDir: string, id: string): string {
  return join(dataDir, "management-jobs", "logs", `${id}.log`);
}

function readFileTail(path: string, maxBytes: number): string {
  if (!existsSync(path)) return "";
  let fd: number | undefined;
  try {
    const stat = statSync(path);
    const bytesToRead = Math.min(maxBytes, stat.size);
    const start = Math.max(0, stat.size - bytesToRead);
    const buffer = Buffer.alloc(bytesToRead);
    fd = openSync(path, "r");
    readSync(fd, buffer, 0, bytesToRead, start);
    return buffer.toString("utf-8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors while reading a best-effort tail.
      }
    }
  }
}

export function sanitizeManagementJobLogTail(value: string): string {
  return value
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[^\x09\x0A\x0D\x20-\x7E]/g, "�");
}

function isActiveStatus(status: string): boolean {
  return (ACTIVE_STATUSES as readonly string[]).includes(status);
}

function retentionTimestampMs(value: string | null, fallbackMs: number): number {
  const parsed = value === null ? Number.NaN : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

/** Recheck status in the transaction; rows go before logs so a crash leaves only an orphan log. */
function deleteTerminalManagementJobRows(db: DatabaseSync, ids: readonly string[]): Set<string> {
  if (ids.length === 0) return new Set();
  return runImmediateTransaction(db, () => {
    const statement = db.prepare(`
      DELETE FROM management_jobs
      WHERE id = ?
        AND status NOT IN (${placeholders(ACTIVE_STATUSES)})
    `);
    const deleted = new Set<string>();
    for (const id of ids) {
      const result = statement.run(id, ...ACTIVE_STATUSES) as { changes?: number | bigint };
      if (Number(result.changes ?? 0) > 0) deleted.add(id);
    }
    return deleted;
  });
}

const TRANSIENT_LOG_DIR_FS_ERROR_CODES = new Set(["EACCES", "EBUSY", "EPERM"]);
const LOG_DIR_MKDIR_RETRY_DELAYS_MS = [25, 50, 100, 250, 500] as const;
const logDirSyncWaitBuffer = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

function defaultSyncWait(ms: number): void {
  Atomics.wait(logDirSyncWaitBuffer, 0, 0, ms);
}

function getFsErrorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function defaultIsDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
}

export interface EnsureLogDirOps {
  mkdir?: (path: string, options: { recursive: true }) => unknown;
  isDirectory?: (path: string) => boolean;
  sleepSync?: (ms: number) => void;
  retryDelaysMs?: readonly number[];
}

/** Ensures the job log dir exists, tolerating Windows EPERM/EACCES/EBUSY races on mkdir. */
export function ensureManagementJobLogDir(logDir: string, ops: EnsureLogDirOps = {}): void {
  const isDirectory = ops.isDirectory ?? defaultIsDirectory;
  if (isDirectory(logDir)) return;
  const mkdir = ops.mkdir ?? mkdirSync;
  const sleepSync = ops.sleepSync ?? defaultSyncWait;
  const retryDelaysMs = ops.retryDelaysMs ?? LOG_DIR_MKDIR_RETRY_DELAYS_MS;

  for (let attempt = 0; ; attempt++) {
    try {
      mkdir(logDir, { recursive: true });
      return;
    } catch (error) {
      if (isDirectory(logDir)) return;
      const code = getFsErrorCode(error);
      if (
        attempt >= retryDelaysMs.length
        || !code
        || !TRANSIENT_LOG_DIR_FS_ERROR_CODES.has(code)
      ) {
        throw error;
      }
      sleepSync(retryDelaysMs[attempt]);
      if (isDirectory(logDir)) return;
    }
  }
}

export function createManagementJobStore(
  db: DatabaseSync,
  options: CreateManagementJobStoreOptions,
): ManagementJobStore {
  const now = options.now ?? (() => new Date());
  const logDir = join(options.dataDir, "management-jobs", "logs");

  const store: ManagementJobStore = {
    enqueue(type, input = {}, enqueueOptions = {}) {
      const originSessionId = enqueueOptions.originSessionId?.trim() || null;
      return runImmediateTransaction(db, () => {
        if (type === "self_update") {
          const active = findActiveExclusiveJob(db);
          if (active) throw new ActiveManagementJobError(active);
        } else if (type === "staging_deploy") {
          const activeUpdate = db.prepare(`
            SELECT * FROM management_jobs
            WHERE type = 'self_update' AND status IN ('queued', 'running')
            ORDER BY createdAt ASC LIMIT 1
          `).get() as ManagementJobRow | undefined;
          if (activeUpdate) throw new ActiveManagementJobError(rowToJob(activeUpdate));
          const active = findStagingJob(db, type, input);
          if (active) throw new ActiveManagementJobError(active);
        } else if (type === "staging_preview") {
          const active = findStagingJob(db, type, input);
          if (active) throw new ActiveManagementJobError(active);
        }

        const id = randomUUID();
        const timestamp = nowIso(now);
        const logPath = createLogPath(options.dataDir, id);
        ensureManagementJobLogDir(logDir);
        if (originSessionId) {
          try {
            withdrawPendingManagementJobDeliveries(
              db,
              originSessionId,
              findSupersededJobIds(db, type, input, originSessionId),
              timestamp,
            );
          } catch (error) {
            console.error("[management-jobs] Could not withdraw superseded job results:", error);
          }
        }
        db.prepare(`
          INSERT INTO management_jobs (
            id, type, status, input, logPath, createdAt, updatedAt, originSessionId
          )
          VALUES (?, ?, 'queued', ?, ?, ?, ?, ?)
        `).run(id, type, jsonStringify(input), logPath, timestamp, timestamp, originSessionId);
        const row = getJobRow(db, id);
        if (!row) throw new Error(`Failed to read enqueued management job ${id}`);
        return rowToJob(row);
      });
    },

    get(id) {
      const row = getJobRow(db, id);
      return row ? rowToJob(row) : null;
    },

    list(options = {}) {
      const types = validateListTypes(options.types);
      const statuses = validateListStatuses(options.statuses);
      if (types?.length === 0 || statuses?.length === 0) return [];

      const limit = normalizeManagementJobListLimit(options.limit);
      const order = options.order ?? "created-desc";
      if (order !== "created-desc" && order !== "created-asc") {
        throw new Error(`Unsupported management job list order: ${String(order)}`);
      }

      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (types) {
        clauses.push(`type IN (${placeholders(types)})`);
        params.push(...types);
      }
      if (statuses) {
        clauses.push(`status IN (${placeholders(statuses)})`);
        params.push(...statuses);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const direction = order === "created-asc" ? "ASC" : "DESC";
      const rows = db.prepare(`
        SELECT *
        FROM management_jobs
        ${where}
        ORDER BY createdAt ${direction}
        LIMIT ?
      `).all(...params, limit) as unknown as ManagementJobRow[];
      return rows.map(rowToJob);
    },

    listActive(types = MANAGEMENT_JOB_TYPES) {
      const rows = db.prepare(`
        SELECT *
        FROM management_jobs
        WHERE type IN (${placeholders(types)})
          AND status IN (${placeholders(ACTIVE_STATUSES)})
        ORDER BY createdAt ASC
      `).all(...types, ...ACTIVE_STATUSES) as unknown as ManagementJobRow[];
      return rows.map(rowToJob);
    },

    listDeploysAwaitingActivation() {
      const rows = db.prepare(`
        SELECT * FROM management_jobs
        WHERE type = 'staging_deploy' AND status = 'succeeded'
          AND (
            json_extract(result, '$.restartDeferred') = 1
            OR (
              json_extract(result, '$.restartQueued') = 1
              AND COALESCE(json_extract(result, '$.restartActivated'), 0) != 1
            )
          )
        ORDER BY createdAt ASC, rowid ASC
      `).all() as unknown as ManagementJobRow[];
      return rows.map(rowToJob);
    },

    claimNext(claimOptions = {}) {
      const staleAfterMs = claimOptions.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
      const cutoff = new Date(now().getTime() - staleAfterMs).toISOString();
      const runnerPid = claimOptions.runnerPid ?? process.pid;
      const types = validateListTypes(claimOptions.types);
      if (types?.length === 0) return null;
      const typeFilter = types ? `AND type IN (${placeholders(types)})` : "";
      return runImmediateTransaction(db, () => {
        const row = db.prepare(`
          SELECT *
          FROM management_jobs
          WHERE (
              status = 'queued'
              OR (
               status = 'running'
               AND (heartbeatAt IS NULL OR heartbeatAt < ?)
             )
            )
            ${typeFilter}
          ORDER BY
            CASE status WHEN 'queued' THEN 0 ELSE 1 END,
            createdAt ASC
          LIMIT 1
        `).get(cutoff, ...(types ?? [])) as ManagementJobRow | undefined;
        if (!row) return null;

        const timestamp = nowIso(now);
        db.prepare(`
          UPDATE management_jobs
          SET status = 'running',
              runnerPid = ?,
              heartbeatAt = ?,
              startedAt = COALESCE(startedAt, ?),
              updatedAt = ?
          WHERE id = ?
            AND status IN ('queued', 'running')
        `).run(runnerPid, timestamp, timestamp, timestamp, row.id);
        const claimed = getJobRow(db, row.id);
        if (!claimed) throw new Error(`Failed to read claimed management job ${row.id}`);
        return rowToJob(claimed);
      });
    },

    claimNextDeploy(claimOptions = {}) {
      const staleAfterMs = claimOptions.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
      const cutoff = new Date(now().getTime() - staleAfterMs).toISOString();
      const runnerPid = claimOptions.runnerPid ?? process.pid;
      return runImmediateTransaction(db, () => {
        const row = db.prepare(`
          SELECT *
          FROM management_jobs
          WHERE type = 'staging_deploy'
            AND (
              (
                status = 'queued'
                AND NOT EXISTS (
                  SELECT 1 FROM management_jobs AS active
                  WHERE active.type IN ('self_update', 'staging_deploy')
                    AND active.status = 'running'
                    AND active.heartbeatAt IS NOT NULL
                    AND active.heartbeatAt >= ?
                )
              )
              OR (status = 'running' AND (heartbeatAt IS NULL OR heartbeatAt < ?))
            )
          ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, createdAt ASC
          LIMIT 1
        `).get(cutoff, cutoff) as ManagementJobRow | undefined;
        if (!row) return null;
        const timestamp = nowIso(now);
        db.prepare(`
          UPDATE management_jobs
          SET status = 'running', runnerPid = ?, heartbeatAt = ?,
              startedAt = COALESCE(startedAt, ?), updatedAt = ?
          WHERE id = ? AND status IN ('queued', 'running')
        `).run(runnerPid, timestamp, timestamp, timestamp, row.id);
        const claimed = getJobRow(db, row.id);
        if (!claimed) throw new Error(`Failed to read claimed management job ${row.id}`);
        return rowToJob(claimed);
      });
    },

    heartbeat(id, runnerPid = process.pid) {
      const timestamp = nowIso(now);
      db.prepare(`
        UPDATE management_jobs
        SET heartbeatAt = ?,
            runnerPid = ?,
            updatedAt = ?
        WHERE id = ?
          AND status = 'running'
      `).run(timestamp, runnerPid, timestamp, id);
    },

    succeed(id, result = {}) {
      return runImmediateTransaction(db, () => {
        const timestamp = nowIso(now);
        db.prepare(`
          UPDATE management_jobs
          SET status = 'succeeded',
              result = ?,
              error = NULL,
              completedAt = ?,
              updatedAt = ?,
              heartbeatAt = ?
          WHERE id = ?
        `).run(jsonStringify(result), timestamp, timestamp, timestamp, id);
        const row = getJobRow(db, id);
        if (!row) throw new Error(`Failed to read completed management job ${id}`);
        const job = rowToJob(row);
        queueDeliveryWithoutFailingJob(db, job, timestamp);
        return job;
      });
    },

    fail(id, error, result = undefined) {
      return runImmediateTransaction(db, () => {
        const timestamp = nowIso(now);
        db.prepare(`
          UPDATE management_jobs
          SET status = 'failed',
              result = ?,
              error = ?,
              completedAt = ?,
              updatedAt = ?,
              heartbeatAt = ?
          WHERE id = ?
        `).run(result === undefined ? null : jsonStringify(result), error, timestamp, timestamp, timestamp, id);
        const row = getJobRow(db, id);
        if (!row) throw new Error(`Failed to read failed management job ${id}`);
        const job = rowToJob(row);
        queueDeliveryWithoutFailingJob(db, job, timestamp);
        return job;
      });
    },

    cancel(id, reason = "cancelled") {
      return runImmediateTransaction(db, () => {
        const row = getJobRow(db, id);
        if (!row) return null;
        const job = rowToJob(row);
        if (job.status !== "queued") throw new ManagementJobNotCancellableError(job);

        const timestamp = nowIso(now);
        db.prepare(`
          UPDATE management_jobs
          SET status = 'cancelled',
              error = ?,
              cancelRequestedAt = ?,
              completedAt = ?,
              updatedAt = ?
          WHERE id = ?
            AND status = 'queued'
        `).run(reason, timestamp, timestamp, timestamp, id);
        const updated = getJobRow(db, id);
        if (!updated || updated.status !== "cancelled") {
          throw new Error(`Failed to cancel management job ${id}; current status is ${updated?.status ?? "missing"}.`);
        }
        const cancelled = rowToJob(updated);
        queueDeliveryWithoutFailingJob(db, cancelled, timestamp);
        return cancelled;
      });
    },

    readLogTail(jobOrId, maxBytes = DEFAULT_LOG_TAIL_BYTES) {
      const job = typeof jobOrId === "string" ? store.get(jobOrId) : jobOrId;
      if (!job?.logPath) return "";
      return sanitizeManagementJobLogTail(readFileTail(job.logPath, maxBytes));
    },

    markResultSeen(job) {
      return runImmediateTransaction(db, () => markManagementJobResultSeen(db, job, now().getTime()));
    },

    suppressResultDelivery(job, sessionId, reason) {
      if (job.originSessionId !== sessionId) return false;
      return runImmediateTransaction(db, () => suppressManagementJobDelivery(db, job, reason, nowIso(now)));
    },

    suppressPreviewResultDeliveries(sessionId) {
      return runImmediateTransaction(db, () => {
        const rows = db.prepare(`
          SELECT job.id FROM management_jobs AS job
          LEFT JOIN deferred_prompts AS delivery ON delivery.id = ? || job.id
          WHERE job.originSessionId = ? AND job.type = 'staging_preview'
            AND (job.status IN ('queued', 'running') OR delivery.status IN ('pending', 'failed'))
        `).all(MANAGEMENT_JOB_DELIVERY_ID_PREFIX, sessionId);
        const timestamp = nowIso(now);
        let suppressed = 0;
        for (const row of rows) {
          if (typeof row.id !== "string") throw new Error("Invalid management job id in preview result suppression.");
          const job = store.get(row.id);
          if (!job) throw new Error(`Management job ${row.id} disappeared during result suppression.`);
          if (suppressManagementJobDelivery(db, job, "The user stopped the chat; this preview result will not start another turn.", timestamp)) {
            suppressed++;
          }
        }
        return suppressed;
      });
    },

    reconcileResultDeliveries(nowMs = now().getTime()) {
      return runImmediateTransaction(db, () => reconcileManagementJobDeliveries(db, (id) => store.get(id), nowMs));
    },

    async pruneRetention(retentionOptions = {}) {
      const policy = resolveLogRetentionPolicy({
        env: retentionOptions.env,
        maxAgeDaysEnvKey: MANAGEMENT_JOB_MAX_AGE_DAYS_ENV,
        maxCountEnvKey: MANAGEMENT_JOB_MAX_COUNT_ENV,
        defaultMaxAgeDays: DEFAULT_MANAGEMENT_JOB_MAX_AGE_DAYS,
        defaultMaxCount: DEFAULT_MANAGEMENT_JOB_MAX_COUNT,
        overrides: retentionOptions.policy,
      });
      const nowMs = retentionOptions.nowMs ?? now().getTime();

      const rows = db.prepare(`
        SELECT id, status, logPath, COALESCE(completedAt, updatedAt, createdAt) AS retentionAt
        FROM management_jobs
      `).all() as unknown as Array<{
        id: string;
        status: string;
        logPath: string | null;
        retentionAt: string | null;
      }>;

      const entries = rows.map((row) => ({
        id: row.id,
        timestampMs: retentionTimestampMs(row.retentionAt, nowMs),
        protected: isActiveStatus(row.status),
        logPath: row.logPath,
      }));
      const selected = selectRetentionDeletions(entries, policy, nowMs);
      const deletedIds = deleteTerminalManagementJobRows(db, selected.map((entry) => entry.id));

      const removableLogPaths = selected
        .filter((entry) => deletedIds.has(entry.id))
        .map((entry) => entry.logPath)
        .filter((logPath): logPath is string =>
          typeof logPath === "string" && isPathAtOrUnder(logDir, logPath));
      const removed = await removeRetainedFiles(removableLogPaths, {
        nowMs,
        graceMs: retentionOptions.graceMs,
      });

      const survivingLogNames = new Set(
        (db.prepare("SELECT logPath FROM management_jobs WHERE logPath IS NOT NULL")
          .all() as unknown as Array<{ logPath: string }>)
          .map((row) => basename(row.logPath)),
      );
      // Orphan logs all go (caps 0); this also retries files the row pass skipped.
      const orphans = await pruneRetainedLogFiles({
        dir: logDir,
        policy: { maxAgeMs: 0, maxCount: 0 },
        nowMs,
        graceMs: retentionOptions.graceMs,
        isEligible: (name) => name.endsWith(".log"),
        isProtected: (name) => survivingLogNames.has(name),
      });

      return {
        deletedJobIds: [...deletedIds],
        deletedLogPaths: [...removed.deleted, ...orphans.deleted],
        failedLogDeletions: removed.failed + orphans.failed,
      };
    },
  };
  return store;
}
