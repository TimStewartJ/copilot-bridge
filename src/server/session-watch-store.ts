// Receipts for chats waiting on another chat's result; fired ones queue an outbox delivery.

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "./db.js";
import { runImmediateTransaction } from "./db-transaction.js";

/** Delivery id prefix for watched-session results (see session-watch-service.ts). */
export const SESSION_WATCH_DELIVERY_ID_PREFIX = "session-watch:";

export const SESSION_WATCH_SOURCES = [
  "session_start", "session_send", "session_watch", "read_session",
  "helm_start", "helm_send", "helm_answer",
] as const;
export type SessionWatchSource = typeof SESSION_WATCH_SOURCES[number];

export type SessionWatchStatus = "active" | "fired" | "cancelled";
/** replied/no_reply: sent; inline: a read_session wait took it; gone: the target was deleted. */
export type SessionWatchOutcome = "replied" | "no_reply" | "inline" | "gone" | "cancelled" | "expired";

export interface SessionWatchResult {
  title: string;
  reply?: string;
  repliedAt?: string;
  report?: { status: string; summary: string; createdAt: string };
  gone?: boolean;
}

export interface SessionWatch {
  id: string;
  watcherSessionId: string;
  targetSessionId: string;
  source: SessionWatchSource;
  status: SessionWatchStatus;
  /** Messages this receipt covers; a later dispatch to the same chat joins the active receipt. */
  dispatches: number;
  createdAt: string;
  armedAt: string;
  /** When the target had the latest dispatched work; unset until then. */
  acceptedAt?: string;
  /** When a run of the target ended after acceptedAt. */
  turnEndedAt?: string;
  notifiedQuestionIds: string[];
  firedAt?: string;
  outcome?: SessionWatchOutcome;
  inlineToolCallId?: string;
  result?: SessionWatchResult;
}

type SessionWatchRow = {
  id: string;
  watcherSessionId: string;
  targetSessionId: string;
  source: string;
  status: string;
  dispatches: number;
  createdAt: string;
  armedAt: string;
  acceptedAt: string | null;
  turnEndedAt: string | null;
  notifiedQuestionIdsJson: string;
  firedAt: string | null;
  outcome: string | null;
  inlineToolCallId: string | null;
  resultJson: string | null;
};

function parseJson<T>(text: string | null, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function hydrate(row: SessionWatchRow): SessionWatch {
  const source = (SESSION_WATCH_SOURCES as readonly string[]).includes(row.source)
    ? row.source as SessionWatchSource
    : "session_watch";
  const ids = parseJson<unknown>(row.notifiedQuestionIdsJson, []);
  return {
    id: row.id,
    watcherSessionId: row.watcherSessionId,
    targetSessionId: row.targetSessionId,
    source,
    status: row.status === "fired" || row.status === "cancelled" ? row.status : "active",
    dispatches: Number(row.dispatches) || 1,
    createdAt: row.createdAt,
    armedAt: row.armedAt,
    ...(row.acceptedAt ? { acceptedAt: row.acceptedAt } : {}),
    ...(row.turnEndedAt ? { turnEndedAt: row.turnEndedAt } : {}),
    notifiedQuestionIds: Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [],
    ...(row.firedAt ? { firedAt: row.firedAt } : {}),
    ...(row.outcome ? { outcome: row.outcome as SessionWatchOutcome } : {}),
    ...(row.inlineToolCallId ? { inlineToolCallId: row.inlineToolCallId } : {}),
    ...(row.resultJson ? { result: parseJson<SessionWatchResult | undefined>(row.resultJson, undefined) } : {}),
  };
}

export function sessionWatchDeliveryId(watchId: string): string {
  return `${SESSION_WATCH_DELIVERY_ID_PREFIX}${watchId}`;
}

export function sessionWatchQuestionDeliveryId(watchId: string, requestId: string): string {
  return `${SESSION_WATCH_DELIVERY_ID_PREFIX}${watchId}:question:${requestId}`;
}

export function createSessionWatchStore(db: DatabaseSync) {
  const selectById = db.prepare("SELECT * FROM session_watches WHERE id = ?");
  const selectActivePair = db.prepare(
    "SELECT * FROM session_watches WHERE watcherSessionId = ? AND targetSessionId = ? AND status = 'active'",
  );
  const selectActive = db.prepare("SELECT * FROM session_watches WHERE status = 'active' ORDER BY armedAt ASC");
  const selectActiveForTarget = db.prepare(
    "SELECT * FROM session_watches WHERE targetSessionId = ? AND status = 'active' ORDER BY armedAt ASC",
  );
  const selectActiveForWatcher = db.prepare(
    "SELECT * FROM session_watches WHERE watcherSessionId = ? AND status = 'active' ORDER BY armedAt ASC",
  );
  const selectLatestPair = db.prepare(`
    SELECT * FROM session_watches WHERE watcherSessionId = ? AND targetSessionId = ?
    ORDER BY armedAt DESC, rowid DESC LIMIT 1
  `);
  const selectInline = db.prepare(`
    SELECT * FROM session_watches
    WHERE watcherSessionId = ? AND targetSessionId = ? AND inlineToolCallId = ? LIMIT 1
  `);
  const insertDelivery = db.prepare(`
    INSERT OR IGNORE INTO deferred_prompts
      (id, sessionId, prompt, purpose, sourceId, runAt, status, attempts, createdAt, updatedAt)
    VALUES (?, ?, ?, 'delivery', ?, ?, 'pending', 0, ?, ?)
  `);

  function get(id: string): SessionWatch | undefined {
    const row = selectById.get(id) as SessionWatchRow | undefined;
    return row ? hydrate(row) : undefined;
  }

  function getActive(watcherSessionId: string, targetSessionId: string): SessionWatch | undefined {
    const row = selectActivePair.get(watcherSessionId, targetSessionId) as SessionWatchRow | undefined;
    return row ? hydrate(row) : undefined;
  }

  /** A new dispatch joins the pair's active receipt, else opens one; a passive watch keeps it. */
  function arm(
    watcherSessionId: string,
    targetSessionId: string,
    source: SessionWatchSource,
    options: { acceptedAt?: string; now?: string; passive?: boolean } = {},
  ): SessionWatch {
    const now = options.now ?? new Date().toISOString();
    return runImmediateTransaction(db, () => {
      const existing = getActive(watcherSessionId, targetSessionId);
      if (existing && options.passive) return existing;
      if (existing) {
        db.prepare(`
          UPDATE session_watches
          SET dispatches = dispatches + 1, armedAt = ?, acceptedAt = ?, turnEndedAt = NULL, source = ?
          WHERE id = ? AND status = 'active'
        `).run(now, options.acceptedAt ?? null, source, existing.id);
        return get(existing.id)!;
      }
      const id = randomUUID();
      db.prepare(`
        INSERT INTO session_watches
          (id, watcherSessionId, targetSessionId, source, status, dispatches, createdAt, armedAt, acceptedAt)
        VALUES (?, ?, ?, ?, 'active', 1, ?, ?, ?)
      `).run(id, watcherSessionId, targetSessionId, source, now, now, options.acceptedAt ?? null);
      return get(id)!;
    });
  }

  /** First acceptance wins: a run that started (busy event) before the send returned counts. */
  function markAccepted(id: string, at: string): boolean {
    return Number(db.prepare(`
      UPDATE session_watches SET acceptedAt = ? WHERE id = ? AND status = 'active' AND acceptedAt IS NULL
    `).run(at, id).changes) > 0;
  }

  /** Accepts every unaccepted receipt on the target: its run has the work now. */
  function acceptPendingForTarget(targetSessionId: string, at: string): number {
    return Number(db.prepare(`
      UPDATE session_watches SET acceptedAt = ?
      WHERE targetSessionId = ? AND status = 'active' AND acceptedAt IS NULL
    `).run(at, targetSessionId).changes);
  }

  /** A run of the target ended; it counts for receipts accepted no later than it ended. */
  function markTurnEnded(targetSessionId: string, at: string): number {
    return Number(db.prepare(`
      UPDATE session_watches SET turnEndedAt = ?
      WHERE targetSessionId = ? AND status = 'active' AND acceptedAt IS NOT NULL AND acceptedAt <= ?
        AND (turnEndedAt IS NULL OR turnEndedAt < ?)
    `).run(at, targetSessionId, at, at).changes);
  }

  function noteQuestions(id: string, requestIds: readonly string[]): void {
    db.prepare("UPDATE session_watches SET notifiedQuestionIdsJson = ? WHERE id = ? AND status = 'active'")
      .run(JSON.stringify([...new Set(requestIds)]), id);
  }

  /** A closed receipt's question notices are stale; unsent ones are dropped. */
  function withdrawAllQuestionNotices(id: string, now: string): void {
    const prefix = `${sessionWatchDeliveryId(id)}:question:`;
    db.prepare(`
      UPDATE deferred_prompts SET status = 'completed', lastError = NULL, updatedAt = ?
      WHERE substr(id, 1, ?) = ? AND purpose = 'delivery' AND status = 'pending'
    `).run(now, prefix.length, prefix);
  }

  /** Whether anything queued for the chat will start another turn there. */
  function hasQueuedWork(sessionId: string): boolean {
    return db.prepare(`
      SELECT 1 AS found FROM deferred_prompts WHERE sessionId = ? AND status IN ('pending', 'running') LIMIT 1
    `).get(sessionId) !== undefined;
  }

  /** A read_session wait takes a result whose message has not been sent yet. */
  function claimPendingDelivery(id: string, toolCallId: string | undefined, now = new Date().toISOString()): SessionWatch | undefined {
    return runImmediateTransaction(db, () => {
      const claimed = Number(db.prepare(`
        UPDATE deferred_prompts SET status = 'completed', lastError = NULL, updatedAt = ?
        WHERE id = ? AND purpose = 'delivery' AND status = 'pending'
      `).run(now, sessionWatchDeliveryId(id)).changes) > 0;
      if (!claimed) return undefined;
      db.prepare("UPDATE session_watches SET outcome = 'inline', inlineToolCallId = ? WHERE id = ?").run(toolCallId ?? null, id);
      return get(id);
    });
  }

  /** Atomic: the receipt closes and its one message is queued, or neither happens. */
  function fire(
    id: string,
    outcome: SessionWatchOutcome,
    result: SessionWatchResult,
    delivery: { prompt: string } | { inlineToolCallId?: string },
    now = new Date().toISOString(),
  ): SessionWatch | undefined {
    return runImmediateTransaction(db, () => {
      const current = get(id);
      if (!current || current.status !== "active") return undefined;
      const inlineToolCallId = "inlineToolCallId" in delivery ? delivery.inlineToolCallId ?? null : null;
      db.prepare(`
        UPDATE session_watches
        SET status = 'fired', firedAt = ?, outcome = ?, resultJson = ?, inlineToolCallId = ?
        WHERE id = ? AND status = 'active'
      `).run(now, outcome, JSON.stringify(result), inlineToolCallId, id);
      withdrawAllQuestionNotices(id, now);
      if ("prompt" in delivery) {
        const deliveryId = sessionWatchDeliveryId(id);
        insertDelivery.run(deliveryId, current.watcherSessionId, delivery.prompt, deliveryId, now, now, now);
      }
      return get(id);
    });
  }

  /** Queues one notice per question the target opened, keyed by the question's request id. */
  function queueQuestionNotice(watch: SessionWatch, requestId: string, prompt: string, now = new Date().toISOString()): boolean {
    const deliveryId = sessionWatchQuestionDeliveryId(watch.id, requestId);
    return runImmediateTransaction(db, () => {
      const current = get(watch.id);
      if (!current || current.status !== "active" || current.notifiedQuestionIds.includes(requestId)) return false;
      noteQuestions(watch.id, [...current.notifiedQuestionIds, requestId]);
      return Number(insertDelivery.run(deliveryId, current.watcherSessionId, prompt, deliveryId, now, now, now).changes) > 0;
    });
  }

  /** Drops queued question notices for questions the target no longer asks. */
  function withdrawQuestionNotices(watch: SessionWatch, openRequestIds: ReadonlySet<string>, now = new Date().toISOString()): number {
    let changed = 0;
    for (const requestId of watch.notifiedQuestionIds) {
      if (openRequestIds.has(requestId)) continue;
      changed += Number(db.prepare(`
        UPDATE deferred_prompts SET status = 'completed', lastError = NULL, updatedAt = ?
        WHERE id = ? AND purpose = 'delivery' AND status = 'pending'
      `).run(now, sessionWatchQuestionDeliveryId(watch.id, requestId)).changes);
    }
    return changed;
  }

  function cancel(id: string, outcome: Extract<SessionWatchOutcome, "cancelled" | "expired"> = "cancelled", now = new Date().toISOString()): boolean {
    const changed = Number(db.prepare(`
      UPDATE session_watches SET status = 'cancelled', firedAt = ?, outcome = ? WHERE id = ? AND status = 'active'
    `).run(now, outcome, id).changes) > 0;
    if (changed) withdrawAllQuestionNotices(id, now);
    return changed;
  }

  /** Cancels receipts the chat holds as a watcher, e.g. when it is deleted. */
  function cancelForWatcher(watcherSessionId: string, now = new Date().toISOString()): number {
    let changed = 0;
    for (const watch of listActiveForWatcher(watcherSessionId)) if (cancel(watch.id, "cancelled", now)) changed += 1;
    return changed;
  }

  function listActive(): SessionWatch[] {
    return (selectActive.all() as SessionWatchRow[]).map(hydrate);
  }

  function listActiveForTarget(targetSessionId: string): SessionWatch[] {
    return (selectActiveForTarget.all(targetSessionId) as SessionWatchRow[]).map(hydrate);
  }

  function listActiveForWatcher(watcherSessionId: string): SessionWatch[] {
    return (selectActiveForWatcher.all(watcherSessionId) as SessionWatchRow[]).map(hydrate);
  }

  function getLatest(watcherSessionId: string, targetSessionId: string): SessionWatch | undefined {
    const row = selectLatestPair.get(watcherSessionId, targetSessionId) as SessionWatchRow | undefined;
    return row ? hydrate(row) : undefined;
  }

  function getInline(watcherSessionId: string, targetSessionId: string, toolCallId: string): SessionWatch | undefined {
    const row = selectInline.get(watcherSessionId, targetSessionId, toolCallId) as SessionWatchRow | undefined;
    return row ? hydrate(row) : undefined;
  }

  /** Keeps closed receipts a while (session_send's default reads them), then deletes them. */
  function prune(closedBefore: string): number {
    return Number(db.prepare("DELETE FROM session_watches WHERE status != 'active' AND firedAt < ?").run(closedBefore).changes);
  }

  return {
    get,
    getActive,
    getLatest,
    getInline,
    arm,
    markAccepted,
    acceptPendingForTarget,
    markTurnEnded,
    fire,
    queueQuestionNotice,
    withdrawQuestionNotices,
    cancel,
    cancelForWatcher,
    hasQueuedWork,
    claimPendingDelivery,
    noteQuestions,
    listActive,
    listActiveForTarget,
    listActiveForWatcher,
    prune,
  };
}

export type SessionWatchStore = ReturnType<typeof createSessionWatchStore>;
