import type { DatabaseSync } from "./db.js";
import { runInOwnOrOuterTransaction } from "./db-transaction.js";
import { syncHelmArchive } from "./helm/helm-store.js";
import { createBridgeSessionStateStore, type BridgeSessionState } from "./bridge-session-state-store.js";
import type { SyntheticTerminalOverlay } from "../shared/session-stream.js";

/** Default number of schedule_runs rows retained per schedule. */
export const DEFAULT_SCHEDULE_RUNS_KEEP = 500;
/** Extra rows kept above a schedule's autoArchiveKeep so retention has headroom. */
export const SCHEDULE_RUNS_KEEP_HEADROOM = 50;

function readScheduleRunsKeepEnv(): number {
  const raw = process.env.BRIDGE_SCHEDULE_RUNS_KEEP;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isInteger(parsed) && parsed >= 1) return parsed;
    }
  }
  return DEFAULT_SCHEDULE_RUNS_KEEP;
}

/** Env default, raised to autoArchiveKeep + headroom so retention sees its full window. */
export function resolveScheduleRunsKeep(autoArchiveKeep?: number | null): number {
  const base = readScheduleRunsKeepEnv();
  if (typeof autoArchiveKeep === "number" && Number.isInteger(autoArchiveKeep) && autoArchiveKeep > 0) {
    return Math.max(base, autoArchiveKeep + SCHEDULE_RUNS_KEEP_HEADROOM);
  }
  return base;
}

// ── Types ─────────────────────────────────────────────────────────

export interface SessionMeta {
  archived: boolean;
  archivedAt: string;
  triggeredBy?: "user" | "schedule";
  scheduleId?: string;
  scheduleName?: string;
  lastVisibleActivityAt?: string;
  lastAttentionAt?: string;
  terminalOverlay?: SyntheticTerminalOverlay;
  lastReplyPreview?: string;
}

export interface ScheduleRunRecord {
  id: number;
  sessionId: string;
  recordedAt: string;
}

export interface PendingSessionAutoName {
  replaceTitle?: string;
}

export interface OpenTaskChatCallRecord {
  taskId?: string;
  requestText: string;
  sessionId: string;
  taskLinked: boolean;
  status: "prompt_accepted" | "prompt_acceptance_unconfirmed" | "not_sent";
}

type OpenTaskChatCallRow = {
  taskId: string | null;
  requestText: string;
  sessionId: string;
  taskLinked: number;
  status: OpenTaskChatCallRecord["status"];
};

const OPEN_TASK_CHAT_CALL_DB_LIMIT = 500;

type MetaMap = Record<string, SessionMeta>;

// ── Factory ───────────────────────────────────────────────────────

export function createSessionMetaStore(db: DatabaseSync) {
  const bridgeSessionStateStore = createBridgeSessionStateStore(db);

  function hasMetaFields(state: BridgeSessionState): boolean {
    return state.archived
      || state.archivedAt !== undefined
      || state.triggeredBy !== undefined
      || state.scheduleId !== undefined
      || state.scheduleName !== undefined
      || state.lastVisibleActivityAt !== undefined
      || state.lastAttentionAt !== undefined
      || state.terminalOverlay !== undefined
      || state.lastReplyPreview !== undefined;
  }

  function hydrate(state: BridgeSessionState): SessionMeta {
    return {
      archived: state.archived,
      archivedAt: state.archivedAt ?? "",
      triggeredBy: state.triggeredBy,
      scheduleId: state.scheduleId,
      scheduleName: state.scheduleName,
      lastVisibleActivityAt: state.lastVisibleActivityAt,
      lastAttentionAt: state.lastAttentionAt,
      terminalOverlay: state.terminalOverlay,
      lastReplyPreview: state.lastReplyPreview,
    };
  }

  function getMeta(sessionId: string): SessionMeta | undefined {
    const state = bridgeSessionStateStore.getState(sessionId);
    return state && hasMetaFields(state) ? hydrate(state) : undefined;
  }

  function isArchived(sessionId: string): boolean {
    return bridgeSessionStateStore.getState(sessionId)?.archived === true;
  }

  function setArchived(sessionId: string, archived: boolean): SessionMeta {
    return runInOwnOrOuterTransaction(db, () => {
      bridgeSessionStateStore.setArchived(sessionId, archived);
      syncHelmArchive(db, sessionId, archived);
      return getMeta(sessionId) ?? { archived: false, archivedAt: "" };
    });
  }

  function deleteMeta(sessionId: string): void {
    bridgeSessionStateStore.deleteState(sessionId);
  }

  function setScheduleMeta(sessionId: string, scheduleId: string, scheduleName: string): void {
    bridgeSessionStateStore.setScheduleMeta(sessionId, scheduleId, scheduleName);
  }

  function setLastVisibleActivityAt(sessionId: string, lastVisibleActivityAt: string): void {
    bridgeSessionStateStore.setLastVisibleActivityAt(sessionId, lastVisibleActivityAt);
  }

  function replaceLastVisibleActivityAt(sessionId: string, lastVisibleActivityAt?: string): void {
    bridgeSessionStateStore.replaceLastVisibleActivityAt(sessionId, lastVisibleActivityAt);
  }

  function setLastAttentionAt(sessionId: string, lastAttentionAt: string): void {
    bridgeSessionStateStore.setLastAttentionAt(sessionId, lastAttentionAt);
  }

  function replaceLastAttentionAt(sessionId: string, lastAttentionAt?: string): void {
    bridgeSessionStateStore.replaceLastAttentionAt(sessionId, lastAttentionAt);
  }

  function getTerminalOverlay(sessionId: string): SyntheticTerminalOverlay | undefined {
    return bridgeSessionStateStore.getState(sessionId)?.terminalOverlay;
  }

  function setTerminalOverlay(sessionId: string, overlay: SyntheticTerminalOverlay): void {
    bridgeSessionStateStore.setTerminalOverlay(sessionId, overlay);
  }

  function clearTerminalOverlay(sessionId: string): void {
    bridgeSessionStateStore.clearTerminalOverlay(sessionId);
  }

  function setLastReplyPreview(sessionId: string, preview: string): void {
    bridgeSessionStateStore.setLastReplyPreview(sessionId, preview);
  }

  function setLastReplyPreviewIfNull(sessionId: string, preview: string): boolean {
    return bridgeSessionStateStore.setLastReplyPreviewIfNull(sessionId, preview);
  }

  function clearLastReplyPreview(sessionId: string): void {
    bridgeSessionStateStore.clearLastReplyPreview(sessionId);
  }

  function setPendingAutoName(sessionId: string, replaceTitle?: string): void {
    bridgeSessionStateStore.setPendingAutoName(sessionId, replaceTitle);
  }

  function consumePendingAutoName(sessionId: string): PendingSessionAutoName | undefined {
    const state = bridgeSessionStateStore.getState(sessionId);
    if (!state?.pendingAutoName) return undefined;
    bridgeSessionStateStore.clearPendingAutoName(sessionId);
    return {
      replaceTitle: state.pendingAutoNameReplaceTitle,
    };
  }

  function clearPendingAutoName(sessionId: string): void {
    bridgeSessionStateStore.clearPendingAutoName(sessionId);
  }

  function getPendingHandoffSummary(sessionId: string): string | undefined {
    return bridgeSessionStateStore.getState(sessionId)?.pendingHandoffSummary;
  }

  function setPendingHandoffSummary(sessionId: string, summary: string): void {
    bridgeSessionStateStore.setPendingHandoffSummary(sessionId, summary);
  }

  function clearPendingHandoffSummary(sessionId: string): void {
    bridgeSessionStateStore.clearPendingHandoffSummary(sessionId);
  }

  function getOpenTaskChatCall(callKey: string): OpenTaskChatCallRecord | undefined {
    const row = db.prepare(`
      SELECT taskId, requestText, sessionId, taskLinked, status
      FROM open_task_chat_calls
      WHERE callKey = ?
    `).get(callKey) as OpenTaskChatCallRow | undefined;
    if (!row) return undefined;
    return {
      ...(row.taskId !== null ? { taskId: row.taskId } : {}),
      requestText: row.requestText,
      sessionId: row.sessionId,
      taskLinked: row.taskLinked === 1,
      status: row.status,
    };
  }

  function upsertOpenTaskChatCall(callKey: string, record: OpenTaskChatCallRecord): void {
    const now = new Date().toISOString();
    runInOwnOrOuterTransaction(db, () => {
      db.prepare(`
        INSERT INTO open_task_chat_calls (
          callKey, taskId, requestText, sessionId, taskLinked, status, createdAt, updatedAt
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(callKey) DO UPDATE SET
          taskId = excluded.taskId,
          requestText = excluded.requestText,
          sessionId = excluded.sessionId,
          taskLinked = excluded.taskLinked,
          status = excluded.status,
          updatedAt = excluded.updatedAt
      `).run(
        callKey,
        record.taskId ?? null,
        record.requestText,
        record.sessionId,
        record.taskLinked ? 1 : 0,
        record.status,
        now,
        now,
      );
      db.prepare(`
        DELETE FROM open_task_chat_calls
        WHERE callKey NOT IN (
          SELECT callKey FROM open_task_chat_calls
          ORDER BY updatedAt DESC
          LIMIT ?
        )
      `).run(OPEN_TASK_CHAT_CALL_DB_LIMIT);
    });
  }

  function recordScheduleRun(scheduleId: string, sessionId: string, recordedAt = new Date().toISOString()): void {
    db.prepare(`
      INSERT INTO schedule_runs (scheduleId, sessionId, recordedAt)
      VALUES (?, ?, ?)
    `).run(scheduleId, sessionId, recordedAt);
  }

  /** Keeps the newest `keep` rows; rows of retainSessionIds (still retried) are never pruned. */
  function pruneScheduleRuns(scheduleId: string, keep: number, retainSessionIds: string[] = []): number {
    if (!Number.isInteger(keep) || keep <= 0) return 0;
    const retained = [...new Set(retainSessionIds)];
    const exclusion = retained.length > 0
      ? `AND sessionId NOT IN (${retained.map(() => "?").join(", ")})`
      : "";
    const result = db.prepare(`
      DELETE FROM schedule_runs
      WHERE id IN (
        SELECT id FROM schedule_runs
        WHERE scheduleId = ?
        ORDER BY datetime(recordedAt) DESC, id DESC
        LIMIT -1 OFFSET ?
      )
      ${exclusion}
    `).run(scheduleId, keep, ...retained) as { changes?: number };
    return result.changes ?? 0;
  }

  function toMetaMap(states: Record<string, BridgeSessionState>): MetaMap {
    const result: MetaMap = {};
    for (const state of Object.values(states)) {
      if (hasMetaFields(state)) {
        result[state.sessionId] = hydrate(state);
      }
    }
    return result;
  }

  /** Reads the whole table: for maintenance, or a list too long to read by id. */
  function listMeta(): MetaMap {
    return toMetaMap(bridgeSessionStateStore.listStates());
  }

  function listMetaFor(sessionIds: readonly string[]): MetaMap {
    return toMetaMap(bridgeSessionStateStore.listStatesFor(sessionIds));
  }

  function listScheduleRuns(scheduleId: string): ScheduleRunRecord[] {
    const rows = db.prepare(
      `SELECT id, sessionId, COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', recordedAt), recordedAt) AS recordedAt
       FROM schedule_runs
       WHERE scheduleId = ?
       ORDER BY datetime(recordedAt) DESC, id DESC`,
    ).all(scheduleId);
    return rows.map((row) => ({
      id: Number(row.id),
      sessionId: String(row.sessionId),
      recordedAt: String(row.recordedAt),
    }));
  }

  function listSessionIdsBySchedule(scheduleId: string): string[] {
    return listScheduleRuns(scheduleId).map((run) => run.sessionId);
  }

  return {
    getMeta,
    isArchived,
    setArchived,
    deleteMeta,
    setScheduleMeta,
    setLastVisibleActivityAt,
    replaceLastVisibleActivityAt,
    setLastAttentionAt,
    replaceLastAttentionAt,
    getTerminalOverlay,
    setTerminalOverlay,
    clearTerminalOverlay,
    setLastReplyPreview,
    setLastReplyPreviewIfNull,
    clearLastReplyPreview,
    setPendingAutoName,
    consumePendingAutoName,
    clearPendingAutoName,
    getPendingHandoffSummary,
    setPendingHandoffSummary,
    clearPendingHandoffSummary,
    getOpenTaskChatCall,
    upsertOpenTaskChatCall,
    recordScheduleRun,
    pruneScheduleRuns,
    listMeta,
    listMetaFor,
    listArchivedSessionIds: bridgeSessionStateStore.listArchivedSessionIds,
    listScheduleRuns,
    listSessionIdsBySchedule,
  };
}

export type SessionMetaStore = ReturnType<typeof createSessionMetaStore>;
