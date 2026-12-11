// Helm conversations: which are open, which is current, and activity for retention.
import type { DatabaseSync } from "../db.js";
import type { HelmCard } from "../../shared/helm-card.js";
import { runImmediateTransaction } from "../db-transaction.js";
import { createHelmSessionOwnership } from "./session-ownership.js";

export interface HelmConversationRecord {
  sessionId: string;
  card?: HelmCard;
  createdAt: string;
  lastActiveAt: string;
  /** User-visible turns sent to the conversation (typed or spoken). */
  turnCount: number;
  /** The single conversation the phone app shows; separate from the web's open set. */
  isCurrent: boolean;
  /** Shown side by side in Helm on the web; several can be open at once. */
  isOpen: boolean;
  /** Kept conversations are exempt from retention. */
  kept: boolean;
  /** The visible activity time of Helm's latest finished reply; null until it has replied. */
  lastReplyAt: string | null;
}

interface HelmConversationRow {
  sessionId: string;
  cardJson: string | null;
  createdAt: string;
  lastActiveAt: string;
  turnCount: number;
  isCurrent: number;
  isOpen: number;
  kept: number;
  lastReplyAt: string | null;
}

function hydrate(row: HelmConversationRow): HelmConversationRecord {
  return {
    sessionId: row.sessionId,
    ...(row.cardJson ? { card: JSON.parse(row.cardJson) as HelmCard } : {}),
    createdAt: row.createdAt,
    lastActiveAt: row.lastActiveAt,
    turnCount: Number(row.turnCount) || 0,
    isCurrent: Number(row.isCurrent) === 1,
    isOpen: Number(row.isOpen) === 1,
    kept: Number(row.kept) === 1,
    lastReplyAt: row.lastReplyAt ?? null,
  };
}

/** Keep the unpin so an old browser import cannot bring the chat back. */
export function clearExistingHelmPin(db: DatabaseSync, sessionId: string): void {
  db.prepare("UPDATE helm_pins SET state = 'unpinned' WHERE sessionId = ? AND state = 'pinned'").run(sessionId);
}

export function createHelmStore(db: DatabaseSync) {
  const ownership = createHelmSessionOwnership(db, "SELECT sessionId FROM helm_conversations", (sessionId) =>
    db.prepare("DELETE FROM helm_conversations WHERE sessionId = ? AND kept = 0 AND isOpen = 0 AND isCurrent = 0")
      .run(sessionId).changes);

  function get(sessionId: string): HelmConversationRecord | undefined {
    const row = db.prepare("SELECT * FROM helm_conversations WHERE sessionId = ?").get(sessionId) as HelmConversationRow | undefined;
    return row ? hydrate(row) : undefined;
  }

  function list(): HelmConversationRecord[] {
    const rows = db.prepare(
      "SELECT * FROM helm_conversations ORDER BY lastActiveAt DESC, createdAt DESC",
    ).all() as unknown as HelmConversationRow[];
    return rows.map(hydrate);
  }

  function getCurrent(): HelmConversationRecord | undefined {
    const row = db.prepare(
      "SELECT * FROM helm_conversations WHERE isCurrent = 1 ORDER BY lastActiveAt DESC LIMIT 1",
    ).get() as HelmConversationRow | undefined;
    return row ? hydrate(row) : undefined;
  }

  /** Open conversations in the order they were opened, so their places stay put. */
  function listOpen(): HelmConversationRecord[] {
    const rows = db.prepare(
      "SELECT * FROM helm_conversations WHERE isOpen = 1 ORDER BY createdAt ASC, rowid ASC",
    ).all() as unknown as HelmConversationRow[];
    return rows.map(hydrate);
  }

  function listPins(): string[] {
    type PinRow = { sessionId: string };
    const rows = db.prepare("SELECT sessionId FROM helm_pins WHERE state = 'pinned' ORDER BY position").all() as PinRow[];
    return rows.map((row) => row.sessionId);
  }

  type PinState = "pinned" | "unpinned" | "deleted";

  /** A repeat keeps its place; a re-pin gets a new position at the end. */
  function setPin(sessionId: string, state: PinState) {
    return runImmediateTransaction(db, () => {
      type StateRow = { state: PinState };
      const row = db.prepare("SELECT state FROM helm_pins WHERE sessionId = ?").get(sessionId) as StateRow | undefined;
      if (row?.state === "deleted") return "deleted";
      if (row?.state === state) return "unchanged";
      db.prepare("INSERT OR REPLACE INTO helm_pins (sessionId, state) VALUES (?, ?)").run(sessionId, state);
      return state === "pinned" || row?.state === "pinned" ? "changed" : "unchanged";
    });
  }

  function importPins(sessionIds: readonly string[]): boolean {
    return runImmediateTransaction(db, () => {
      const insert = db.prepare("INSERT INTO helm_pins (sessionId, state) VALUES (?, 'pinned') ON CONFLICT(sessionId) DO NOTHING");
      let changed = false;
      for (const sessionId of sessionIds) if (insert.run(sessionId).changes) changed = true;
      return changed;
    });
  }

  function writeCurrent(sessionId: string | null): void {
    db.prepare("UPDATE helm_conversations SET isCurrent = 0 WHERE isCurrent = 1").run();
    if (sessionId) db.prepare("UPDATE helm_conversations SET isCurrent = 1 WHERE sessionId = ?").run(sessionId);
  }

  function openCount(): number {
    return Number((db.prepare("SELECT COUNT(*) AS count FROM helm_conversations WHERE isOpen = 1").get() as { count: number }).count);
  }

  function setCurrent(sessionId: string | null): void {
    runImmediateTransaction(db, () => writeCurrent(sessionId));
  }

  /** Records a new open conversation and makes it current; undefined when maxOpen are open. */
  function create(sessionId: string, now = new Date().toISOString(), maxOpen = Infinity, card?: HelmCard): HelmConversationRecord | undefined {
    const created = runImmediateTransaction(db, () => {
      if (openCount() >= maxOpen) return false;
      db.prepare(
        `INSERT INTO helm_conversations (sessionId, createdAt, lastActiveAt, turnCount, isCurrent, isOpen, kept, cardJson)
         VALUES (?, ?, ?, 0, 0, 1, 0, ?)`,
      ).run(sessionId, now, now, card ? JSON.stringify(card) : null);
      writeCurrent(sessionId);
      return true;
    });
    if (!created) return undefined;
    ownership.added(sessionId);
    return get(sessionId);
  }

  /** Opens a conversation and makes it current; false when maxOpen others are already open. */
  function open(sessionId: string, maxOpen = Infinity): boolean {
    return runImmediateTransaction(db, () => {
      const row = db.prepare("SELECT isOpen FROM helm_conversations WHERE sessionId = ?").get(sessionId) as { isOpen: number } | undefined;
      if (!row) return false;
      if (Number(row.isOpen) !== 1 && openCount() >= maxOpen) return false;
      db.prepare("UPDATE helm_conversations SET isOpen = 1 WHERE sessionId = ?").run(sessionId);
      writeCurrent(sessionId);
      return true;
    });
  }

  /** Takes a conversation out of the open set (and off the phone app); it stays in history. */
  function close(sessionId: string): void {
    db.prepare("UPDATE helm_conversations SET isOpen = 0, isCurrent = 0 WHERE sessionId = ?").run(sessionId);
  }

  function recordTurn(sessionId: string, now = new Date().toISOString()): void {
    db.prepare(
      "UPDATE helm_conversations SET turnCount = turnCount + 1, lastActiveAt = ? WHERE sessionId = ?",
    ).run(now, sessionId);
  }

  function touch(sessionId: string, now = new Date().toISOString()): void {
    db.prepare("UPDATE helm_conversations SET lastActiveAt = ? WHERE sessionId = ? AND lastActiveAt < ?").run(now, sessionId, now);
  }

  /** Returns false when the time is not newer than the one recorded. */
  function recordReply(sessionId: string, at: string): boolean {
    const result = db.prepare(
      "UPDATE helm_conversations SET lastReplyAt = ? WHERE sessionId = ? AND (lastReplyAt IS NULL OR lastReplyAt < ?)",
    ).run(at, sessionId, at) as { changes?: number | bigint };
    return Number(result.changes ?? 0) > 0;
  }

  /** After an undo: a reply later than what is left of the transcript was removed with it. */
  function clampReply(sessionId: string, latestActivityAt: string | undefined): boolean {
    const result = latestActivityAt
      ? db.prepare("UPDATE helm_conversations SET lastReplyAt = ? WHERE sessionId = ? AND lastReplyAt > ?").run(latestActivityAt, sessionId, latestActivityAt)
      : db.prepare("UPDATE helm_conversations SET lastReplyAt = NULL WHERE sessionId = ? AND lastReplyAt IS NOT NULL").run(sessionId);
    return Number((result as { changes?: number | bigint }).changes ?? 0) > 0;
  }

  function setKept(sessionId: string, kept: boolean): HelmConversationRecord | undefined {
    db.prepare("UPDATE helm_conversations SET kept = ? WHERE sessionId = ?").run(kept ? 1 : 0, sessionId);
    return get(sessionId);
  }

  function remove(sessionId: string): boolean {
    const result = db.prepare("DELETE FROM helm_conversations WHERE sessionId = ?").run(sessionId);
    ownership.removed(sessionId);
    return !!result.changes;
  }

  return {
    isHelmSession: ownership.has, releaseSession: ownership.releaseSession,
    listPins, setPin, importPins,
    get, list, listOpen, getCurrent, setCurrent, create, open, close, recordTurn, touch, recordReply, clampReply, setKept, remove,
  };
}

export type HelmStore = ReturnType<typeof createHelmStore>;
