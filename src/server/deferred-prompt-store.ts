// Chat outbox: "delivery" rows come from triggers, jobs and stopped commands; "defer" are restarts.

import { randomUUID } from "node:crypto";
import type { ChatRetirementReason } from "../shared/trigger-delivery.js";
import type { DatabaseSync } from "./db.js";
import { directPeerId, type PeerDispatch } from "./peer-message.js";
import { prepareChatTriggerGeneration } from "./triggers/retirement.js";
import { parseTriggerResultPrompt, type TriggerDelivery } from "./triggers/messages.js";

// ── Types ─────────────────────────────────────────────────────────

export type DeferredPromptStatus = "pending" | "running" | "completed" | "failed" | "cancelled";
export type DeferredPromptPurpose = "defer" | "delivery";

export { MANAGEMENT_JOB_DELIVERY_ID_PREFIX } from "./defer-ids.js";

/** Delivery id prefix for chat messages the session could not take (see chat-message-outbox.ts). */
export const CHAT_MESSAGE_DELIVERY_ID_PREFIX = "chat-message:";

/** Delivery and source id prefix for stopped-command notices (see background-commands.ts). */
export const BACKGROUND_COMMAND_DELIVERY_ID_PREFIX = "background-commands:";

/** Upper bound on rows removed by a single terminal-row prune pass. */
export const DEFAULT_TERMINAL_PRUNE_LIMIT = 500;

export interface DeferredPrompt {
  peerJson?: string;
  /** The only runtime that could still drain this unconfirmed message. */
  peerRuntime?: string;
  id: string;
  sessionId: string;
  prompt: string;
  purpose: DeferredPromptPurpose;
  sourceId?: string;
  /** ISO timestamp — when the prompt should be dispatched */
  runAt: string;
  status: DeferredPromptStatus;
  retirementReason?: ChatRetirementReason;
  attempts: number;
  claimToken?: string;
  leaseExpiresAt?: string;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
}

export function prepareTriggerDeliveryInsert(db: DatabaseSync) {
  const insert = db.prepare(`
    INSERT OR IGNORE INTO deferred_prompts
      (id, sessionId, prompt, purpose, sourceId, peerJson, runAt, status, attempts, createdAt, updatedAt)
    VALUES (?, ?, ?, 'delivery', ?, ?, ?, 'pending', 0, ?, ?)
  `);
  return (message: TriggerDelivery, now = new Date().toISOString()): boolean =>
    insert.run(
      message.id,
      message.sessionId,
      message.prompt,
      message.sourceId,
      message.peer ? JSON.stringify(message.peer) : null,
      now,
      now,
      now,
    ).changes > 0;
}

export interface SettleOptions {
  /** Require the row to still be running under this claim. */
  claimToken?: string;
  now?: string;
}

// ── Factory ───────────────────────────────────────────────────────

type DeferredPromptRow = {
  id: string;
  sessionId: string;
  prompt: string;
  purpose: string;
  sourceId: string | null;
  peerJson: string | null;
  peerRuntime: string | null;
  runAt: string;
  status: string;
  retirementReason: ChatRetirementReason | null;
  attempts: number;
  claimToken: string | null;
  leaseExpiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastError: string | null;
};

export function createDeferredPromptStore(db: DatabaseSync) {
  // ── Prepared statements ──────────────────────────────────────────

  const insertRow = db.prepare(`
    INSERT INTO deferred_prompts
      (id, sessionId, prompt, runAt, status, attempts, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)
  `);
  const insertDelivery = prepareTriggerDeliveryInsert(db);

  const saveDirectPeer = db.prepare(`
    INSERT INTO deferred_prompts
      (id, sessionId, prompt, purpose, sourceId, peerJson, peerRuntime, runAt, status, attempts, createdAt, updatedAt)
    VALUES (?, ?, ?, 'delivery', ?, ?, ?, ?, 'pending', 1, ?, ?) ON CONFLICT(id) DO NOTHING
  `);
  const stampClaimedPeer = db.prepare(`
    UPDATE deferred_prompts SET peerRuntime = ?, updatedAt = ?
    WHERE id = ? AND sessionId = ? AND prompt = ? AND peerJson = ? AND peerRuntime IS NOT ?
      AND status = 'running' AND claimToken = ?
  `);

  /** Synchronous at the last point before the RPC. A failed write must prevent dispatch. */
  function beginPeerSend(sessionId: string, dispatch: PeerDispatch, runtime: string): string {
    const { peer, content, claim } = dispatch;
    const id = claim?.id ?? directPeerId(peer.deliveryId);
    const metadata = JSON.stringify(peer);
    const now = new Date().toISOString();
    const write = claim
      ? stampClaimedPeer.run(runtime, now, id, sessionId, content, metadata, runtime, claim.token)
      : saveDirectPeer.run(id, sessionId, content, id, metadata, runtime, now, now, now);
    if (!write.changes) throw new Error("This peer delivery already exists or no longer belongs to this attempt.");
    return id;
  }

  function cancelPendingPeers(sessionId: string): void {
    db.prepare(`UPDATE deferred_prompts SET status = 'cancelled', claimToken = NULL,
      leaseExpiresAt = NULL, lastError = 'Stopped', updatedAt = ?
      WHERE sessionId = ? AND peerJson IS NOT NULL AND status IN ('pending','running')`)
      .run(new Date().toISOString(), sessionId);
  }

  const selectById = db.prepare(
    "SELECT * FROM deferred_prompts WHERE id = ?",
  );

  const activePeer = db.prepare(`
    SELECT 1 FROM deferred_prompts WHERE status IN ('pending', 'running') AND peerJson IS NOT NULL
      AND (sessionId = ? OR (json_valid(peerJson) AND json_extract(peerJson, '$.sender.sessionId') = ?))
    LIMIT 1
  `);

  const selectForSession = db.prepare(`
    SELECT * FROM deferred_prompts
    WHERE sessionId = ? AND purpose = 'defer'
    ORDER BY runAt ASC, createdAt ASC
  `);
  const selectDeliveriesForSession = db.prepare(`
    SELECT * FROM deferred_prompts
    WHERE sessionId = ? AND purpose = 'delivery'
    ORDER BY createdAt DESC
  `);

  const selectDue = db.prepare(`
    SELECT * FROM deferred_prompts
    WHERE status = 'pending' AND runAt <= ?
    ORDER BY runAt ASC, createdAt ASC
  `);

  // Earliest future due time or running lease expiry: when the runner has to look again.
  const selectNextWakeAt = db.prepare(`
    SELECT MIN(wakeAt) AS wakeAt FROM (
      SELECT MIN(runAt) AS wakeAt FROM deferred_prompts WHERE status = 'pending' AND runAt > ?
      UNION ALL
      SELECT MIN(leaseExpiresAt) AS wakeAt FROM deferred_prompts WHERE status = 'running'
    )
  `);

  const selectExpiredRunningSessionIds = db.prepare(`
    SELECT DISTINCT sessionId FROM deferred_prompts
    WHERE status = 'running' AND leaseExpiresAt IS NOT NULL AND leaseExpiresAt <= ?
  `);

  const selectPendingDeliveryCounts = db.prepare(`
    SELECT sessionId, COUNT(*) AS count
    FROM deferred_prompts
    WHERE purpose = 'delivery' AND status IN ('pending', 'running')
    GROUP BY sessionId
  `);

  // CAS claim: only succeeds when status is still 'pending'
  const claimPending = db.prepare(`
    UPDATE deferred_prompts
    SET status = 'running',
        claimToken = ?,
        leaseExpiresAt = ?,
        attempts = attempts + 1,
        updatedAt = ?
    WHERE id = ? AND status = 'pending'
  `);

  // With a claimToken the row must still run under that claim; without, it must not be terminal.
  const settleByClaimStmt = db.prepare(`
    UPDATE deferred_prompts
    SET status = ?, claimToken = NULL, leaseExpiresAt = NULL, lastError = ?, updatedAt = ?
    WHERE id = ? AND status = 'running' AND claimToken = ?
  `);
  const settleByIdStmt = db.prepare(`
    UPDATE deferred_prompts
    SET status = ?, claimToken = NULL, leaseExpiresAt = NULL, lastError = ?, updatedAt = ?
    WHERE id = ? AND status IN ('pending', 'running')
  `);

  // A counted retry moves runAt; an uncounted wait gives the try back and leaves runAt alone.
  const retryStmt = db.prepare(`
    UPDATE deferred_prompts
    SET status = 'pending', claimToken = NULL, leaseExpiresAt = NULL,
        runAt = ?, lastError = ?, updatedAt = ?
    WHERE id = ? AND status = 'running' AND claimToken = ?
  `);
  const waitStmt = db.prepare(`
    UPDATE deferred_prompts
    SET status = 'pending', claimToken = NULL, leaseExpiresAt = NULL,
        attempts = MAX(attempts - 1, 0), lastError = COALESCE(?, lastError), updatedAt = ?
    WHERE id = ? AND status = 'running' AND claimToken = ?
  `);
  const noteWaitStmt = db.prepare(`
    UPDATE deferred_prompts
    SET lastError = ?
    WHERE id = ? AND status = 'pending' AND lastError IS NOT ?
  `);
  const reactivateStmt = db.prepare(`
    UPDATE deferred_prompts
    SET status = 'pending', claimToken = NULL, leaseExpiresAt = NULL, attempts = 0, lastError = NULL,
        runAt = ?, updatedAt = ?
    WHERE id = ? AND status IN ('failed', 'cancelled')
  `);

  const renewClaimStmt = db.prepare(`
    UPDATE deferred_prompts
    SET leaseExpiresAt = ?, updatedAt = ?
    WHERE id = ? AND status = 'running' AND claimToken = ?
  `);

  const markCancelledById = db.prepare(`
    UPDATE deferred_prompts
    SET status = 'cancelled', claimToken = NULL, leaseExpiresAt = NULL, updatedAt = ?
    WHERE id = ? AND status IN ('pending', 'running')
  `);

  const withdrawPendingStmt = db.prepare(`
    UPDATE deferred_prompts SET status = 'cancelled', updatedAt = ? WHERE id = ? AND status = 'pending'
  `);

  const cancelForSessionStmt = db.prepare(`
    UPDATE deferred_prompts
    SET status = 'cancelled', claimToken = NULL, leaseExpiresAt = NULL, updatedAt = ?
    WHERE sessionId = ?
      AND status IN ('pending', 'running')
      AND purpose = 'defer'
  `);
  const reactivateFailedDeliveryStmt = db.prepare(`
    UPDATE deferred_prompts
    SET status = 'pending', claimToken = NULL, leaseExpiresAt = NULL,
        attempts = 0, lastError = NULL, runAt = ?, updatedAt = ?
    WHERE sessionId = ? AND purpose = 'delivery' AND sourceId = ? AND status = 'failed'
  `);

  const selectUndeliveredForSource = db.prepare(`
    SELECT id, prompt FROM deferred_prompts
    WHERE sessionId = ? AND purpose = 'delivery' AND sourceId = ? AND status IN ('pending', 'failed')
  `);
  const retireDeliveryStmt = db.prepare(`
    UPDATE deferred_prompts
    SET status = 'cancelled', updatedAt = ?
    WHERE id = ? AND status IN ('pending', 'failed')
  `);

  const deleteForSessionStmt = db.prepare("DELETE FROM deferred_prompts WHERE sessionId = ?");

  const pruneTerminalStmt = db.prepare(`
    DELETE FROM deferred_prompts
    WHERE id IN (
      SELECT id FROM deferred_prompts
      WHERE status IN ('completed', 'failed', 'cancelled') AND updatedAt < ?
      ORDER BY updatedAt ASC
      LIMIT ?
    )
  `);

  const reclaimExpiredStmt = db.prepare(`
    UPDATE deferred_prompts
    SET status = 'pending',
        claimToken = NULL,
        leaseExpiresAt = NULL,
        lastError = 'Deferred execution lease expired before completion.',
        updatedAt = ?
    WHERE status = 'running' AND leaseExpiresAt IS NOT NULL AND leaseExpiresAt <= ?
  `);

  // ── Helpers ──────────────────────────────────────────────────────

  function toRow(raw: DeferredPromptRow): DeferredPrompt {
    return {
      id: raw.id,
      sessionId: raw.sessionId,
      prompt: raw.prompt,
      purpose: raw.purpose as DeferredPromptPurpose,
      sourceId: raw.sourceId ?? undefined,
      ...(raw.peerJson != null ? { peerJson: raw.peerJson } : {}),
      ...(raw.peerRuntime != null ? { peerRuntime: raw.peerRuntime } : {}),
      runAt: raw.runAt,
      status: raw.status as DeferredPromptStatus,
      ...(raw.retirementReason ? { retirementReason: raw.retirementReason } : {}),
      attempts: raw.attempts,
      claimToken: raw.claimToken ?? undefined,
      leaseExpiresAt: raw.leaseExpiresAt ?? undefined,
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
      lastError: raw.lastError ?? undefined,
    };
  }

  // ── Public API ────────────────────────────────────────────────────

  function create(
    sessionId: string,
    prompt: string,
    runAt: string,
  ): DeferredPrompt {
    const id = randomUUID();
    const now = new Date().toISOString();
    insertRow.run(id, sessionId, prompt, runAt, now, now);
    return toRow(selectById.get(id) as DeferredPromptRow);
  }

  function get(id: string): DeferredPrompt | undefined {
    const row = selectById.get(id) as DeferredPromptRow | undefined;
    return row ? toRow(row) : undefined;
  }

  function listForSession(sessionId: string): DeferredPrompt[] {
    return (selectForSession.all(sessionId) as DeferredPromptRow[]).map(toRow);
  }

  function listDeliveriesForSession(sessionId: string): DeferredPrompt[] {
    return (selectDeliveriesForSession.all(sessionId) as DeferredPromptRow[]).map(toRow);
  }

  function enqueueDelivery(
    message: TriggerDelivery,
    now = new Date().toISOString(),
  ): DeferredPrompt {
    if (!insertDelivery(message, now)) {
      throw new Error(`Deferred delivery ${message.id} already exists.`);
    }
    return get(message.id)!;
  }

  function listDue(now = new Date().toISOString()): DeferredPrompt[] {
    return (selectDue.all(now) as DeferredPromptRow[]).map(toRow);
  }

  function getNextWakeAt(now = new Date().toISOString()): string | undefined {
    return (selectNextWakeAt.get(now) as { wakeAt: string | null }).wakeAt ?? undefined;
  }

  function listPendingDeliveryCountsBySession(): Map<string, number> {
    const rows = selectPendingDeliveryCounts.all() as Array<{ sessionId: string; count: number }>;
    return new Map(rows.map(row => [row.sessionId, Number(row.count)]));
  }

  function hasActiveForSession(sessionId: string): boolean {
    const row = db.prepare(`
      SELECT 1 AS found
      FROM deferred_prompts
      WHERE sessionId = ?
        AND status IN ('pending', 'running')
        AND purpose = 'defer'
      LIMIT 1
    `).get(sessionId) as { found?: number } | undefined;
    return row?.found === 1;
  }

  /** Atomically claims a pending prompt; undefined if already claimed. */
  function claimDue(id: string, leaseMs: number): { prompt: DeferredPrompt; claimToken: string } | undefined {
    const claimToken = randomUUID();
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + leaseMs).toISOString();
    const nowIso = now.toISOString();
    const result = claimPending.run(claimToken, leaseExpiresAt, nowIso, id);
    if (result.changes === 0) return undefined;
    const row = selectById.get(id) as DeferredPromptRow | undefined;
    return row ? { prompt: toRow(row), claimToken } : undefined;
  }

  function settle(
    id: string,
    status: "completed" | "failed",
    lastError: string | null,
    options: SettleOptions,
  ): boolean {
    const now = options.now ?? new Date().toISOString();
    const result = options.claimToken
      ? settleByClaimStmt.run(status, lastError, now, id, options.claimToken)
      : settleByIdStmt.run(status, lastError, now, id);
    return Number((result as { changes?: number }).changes ?? 0) > 0;
  }

  /** Mark the message delivered. */
  function complete(id: string, options: SettleOptions = {}): boolean {
    return settle(id, "completed", null, options);
  }

  /** Mark the message failed for good. */
  function fail(id: string, lastError: string, options: SettleOptions = {}): boolean {
    return settle(id, "failed", lastError, options);
  }

  /** Requeues a failed or cancelled deferral with a fresh attempt budget, due at `runAt`. */
  function reactivate(id: string, runAt = new Date().toISOString()): boolean {
    const result = reactivateStmt.run(runAt, new Date().toISOString(), id);
    return result.changes > 0;
  }

  /** On restart: undelivered 'trigger stopped' results are no longer true, so retire them. */
  function retireUndeliveredFinalMessagesForSource(sessionId: string, sourceDeferId: string): number {
    const now = new Date().toISOString();
    let retired = 0;
    for (const row of selectUndeliveredForSource.all(sessionId, sourceDeferId) as Array<{ id: string; prompt: string }>) {
      // Only results saying the trigger stopped; a message trigger's own prompt is the fire itself.
      const result = parseTriggerResultPrompt(row.prompt);
      if (!result || result.continues) continue;
      retired += retireDeliveryStmt.run(now, row.id).changes as number;
    }
    return retired;
  }

  /** Gives a claim back; with `retryAt` the try counts and it is due then, else it stays due. */
  function release(
    id: string,
    claimToken: string,
    options: { error?: string; retryAt?: string } = {},
  ): boolean {
    const now = new Date().toISOString();
    const result = options.retryAt
      ? retryStmt.run(options.retryAt, options.error ?? null, now, id, claimToken)
      : waitStmt.run(options.error ?? null, now, id, claimToken);
    return result.changes > 0;
  }

  /** Record why a due prompt is not being started; cleared when it completes. */
  function noteWait(id: string, reason: string): void {
    noteWaitStmt.run(reason, id, reason);
  }

  function reactivateFailedDeliveryForSource(
    sessionId: string,
    sourceDeferId: string,
  ): number {
    const now = new Date().toISOString();
    return reactivateFailedDeliveryStmt.run(
      now,
      now,
      sessionId,
      sourceDeferId,
    ).changes as number;
  }

  function renewClaim(id: string, claimToken: string, leaseMs: number): boolean {
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + leaseMs).toISOString();
    const result = renewClaimStmt.run(leaseExpiresAt, now.toISOString(), id, claimToken);
    return result.changes > 0;
  }

  function cancelById(id: string): boolean {
    const result = markCancelledById.run(new Date().toISOString(), id);
    return result.changes > 0;
  }

  /** Cancels a message nobody has started to deliver; false once a runner has claimed it. */
  function withdrawPending(id: string): boolean {
    return Number(withdrawPendingStmt.run(new Date().toISOString(), id).changes) > 0;
  }

  /** Cancel all pending deferrals for a session. Returns number of rows affected. */
  function cancelForSession(sessionId: string): number {
    const result = cancelForSessionStmt.run(new Date().toISOString(), sessionId);
    return result.changes as number;
  }

  /** Hard-deletes every row a session owns, when the session is deleted. */
  function deleteForSession(sessionId: string): number {
    const result = deleteForSessionStmt.run(sessionId);
    return result.changes as number;
  }

  /** Bounded delete of terminal rows older than olderThanIso, which would otherwise pile up. */
  function pruneTerminalRows(olderThanIso: string, limit = DEFAULT_TERMINAL_PRUNE_LIMIT): number {
    const boundedLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_TERMINAL_PRUNE_LIMIT;
    const result = pruneTerminalStmt.run(olderThanIso, boundedLimit);
    return result.changes as number;
  }

  /** Moves rows whose lease ran out back to pending, try still counted; returns affected chats. */
  function reclaimExpiredRunning(now = new Date().toISOString()): string[] {
    const sessionIds = (selectExpiredRunningSessionIds.all(now) as Array<{ sessionId: string }>)
      .map((row) => row.sessionId);
    if (sessionIds.length > 0) reclaimExpiredStmt.run(now, now);
    return sessionIds;
  }

  return {
    create,
    get,
    listForSession,
    listDeliveriesForSession,
    enqueueDelivery,
    beginPeerSend,
    cancelPendingPeers,
    listDue,
    getNextWakeAt,
    listPendingDeliveryCountsBySession,
    chatGeneration: prepareChatTriggerGeneration(db),
    hasActiveForSession,
    hasActivePeer: (sessionId: string) => !!activePeer.get(sessionId, sessionId),
    claimDue,
    complete,
    fail,
    reactivate,
    reactivateFailedDeliveryForSource,
    retireUndeliveredFinalMessagesForSource,
    release,
    noteWait,
    renewClaim,
    cancelById,
    withdrawPending,
    cancelForSession,
    deleteForSession,
    pruneTerminalRows,
    reclaimExpiredRunning,
  };
}

export type DeferredPromptStore = ReturnType<typeof createDeferredPromptStore>;
