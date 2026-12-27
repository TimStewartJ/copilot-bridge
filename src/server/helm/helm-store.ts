// Helm conversations: which are open, which is current, and their history.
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
    lastReplyAt: row.lastReplyAt ?? null,
  };
}

function writeCurrent(db: DatabaseSync, sessionId: string | null): void {
  db.prepare("UPDATE helm_conversations SET isCurrent = 0 WHERE isCurrent = 1").run();
  if (sessionId) db.prepare("UPDATE helm_conversations SET isCurrent = 1 WHERE sessionId = ? AND isOpen = 1").run(sessionId);
}

/** Call after a write that may take a chat out of Multiview, inside that write's transaction. */
function dropHiddenUnlessShown(db: DatabaseSync, sessionId: string): void {
  db.prepare(`DELETE FROM helm_hidden WHERE sessionId = ?
    AND NOT EXISTS (SELECT 1 FROM helm_pins p WHERE p.sessionId = helm_hidden.sessionId AND p.state = 'pinned')
    AND NOT EXISTS (SELECT 1 FROM helm_conversations c WHERE c.sessionId = helm_hidden.sessionId AND c.isOpen = 1)`).run(sessionId);
}

/** Runs in the session archive transaction, after the trigger retirement reason is set. */
export function syncHelmArchive(db: DatabaseSync, sessionId: string, archived: boolean): void {
  if (archived) {
    // Keep the unpin so an old browser import cannot bring the chat back.
    db.prepare("UPDATE helm_pins SET state = 'unpinned' WHERE sessionId = ? AND state = 'pinned'").run(sessionId);
    db.prepare(
      "UPDATE helm_conversations SET isOpen = 0, isCurrent = 0, superseded = 0 WHERE sessionId = ? AND (isOpen = 1 OR superseded = 1)",
    ).run(sessionId);
    dropHiddenUnlessShown(db, sessionId);
  } else if (db.prepare("SELECT 1 FROM helm_conversations WHERE sessionId = ? AND isOpen = 0").get(sessionId)) {
    db.prepare("UPDATE helm_conversations SET isOpen = 1, superseded = 0 WHERE sessionId = ?").run(sessionId);
    writeCurrent(db, sessionId);
  }
}

export function createHelmStore(db: DatabaseSync) {
  const ownership = createHelmSessionOwnership(db, "SELECT sessionId FROM helm_conversations");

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
      dropHiddenUnlessShown(db, sessionId);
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

  /** Return times by chat. A past time means it is back but not opened yet. */
  function listHidden(): Record<string, string> {
    type HiddenRow = { sessionId: string; until: string };
    const rows = db.prepare("SELECT sessionId, until FROM helm_hidden ORDER BY until").all() as HiddenRow[];
    return Object.fromEntries(rows.map((row) => [row.sessionId, row.until]));
  }

  /** Forgets a passed return time, unless another device has hidden the chat again since. */
  function clearReturned(sessionId: string, until: string): boolean {
    return !!db.prepare("DELETE FROM helm_hidden WHERE sessionId = ? AND until = ?").run(sessionId, until).changes;
  }

  /** Null shows the chat again. Returns false when the chat is not in Multiview. */
  function setHidden(sessionId: string, until: string | null): boolean {
    return runImmediateTransaction(db, () => {
      if (until === null) db.prepare("DELETE FROM helm_hidden WHERE sessionId = ?").run(sessionId);
      else db.prepare("INSERT OR REPLACE INTO helm_hidden (sessionId, until) VALUES (?, ?)").run(sessionId, until);
      dropHiddenUnlessShown(db, sessionId);
      return until === null || !!db.prepare("SELECT 1 FROM helm_hidden WHERE sessionId = ?").get(sessionId);
    });
  }

  /** May name chats that have left Multiview; the next swap drops them. */
  function listOrder(): string[] {
    type OrderRow = { sessionId: string };
    const rows = db.prepare("SELECT sessionId FROM helm_order ORDER BY position").all() as OrderRow[];
    return rows.map((row) => row.sessionId);
  }

  /** Returns false when either chat is not in Multiview. */
  function swapOrder(a: string, b: string): boolean {
    return runImmediateTransaction(db, () => {
      const shown = [...listPins(), ...listOpen().map((record) => record.sessionId)];
      const order = [...new Set([...listOrder(), ...shown])].filter((id) => shown.includes(id));
      const first = order.indexOf(a);
      const second = order.indexOf(b);
      if (first < 0 || second < 0) return false;
      order[first] = b;
      order[second] = a;
      clearOrder();
      const insert = db.prepare("INSERT INTO helm_order (sessionId) VALUES (?)");
      for (const id of order) insert.run(id);
      return true;
    });
  }

  function clearOrder(): void {
    db.prepare("DELETE FROM helm_order").run();
  }

  function setCurrent(sessionId: string | null): void {
    runImmediateTransaction(db, () => writeCurrent(db, sessionId));
  }

  /** Records a new open conversation and makes it current. */
  function create(sessionId: string, now = new Date().toISOString(), card?: HelmCard): HelmConversationRecord {
    runImmediateTransaction(db, () => {
      db.prepare(
        `INSERT INTO helm_conversations (sessionId, createdAt, lastActiveAt, turnCount, isCurrent, isOpen, cardJson)
         VALUES (?, ?, ?, 0, 0, 1, ?)`,
      ).run(sessionId, now, now, card ? JSON.stringify(card) : null);
      writeCurrent(db, sessionId);
    });
    ownership.added(sessionId);
    return get(sessionId)!;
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

  function remove(sessionId: string): boolean {
    const result = db.prepare("DELETE FROM helm_conversations WHERE sessionId = ?").run(sessionId);
    dropHiddenUnlessShown(db, sessionId);
    ownership.removed(sessionId);
    return !!result.changes;
  }

  // Renames before delete so helm_chat_removed never retires a promoted or live chat.
  function deleteWithoutRetirement(sessionId: string): void {
    const sentinel = `__helm_release:${crypto.randomUUID()}`;
    db.prepare("UPDATE helm_conversations SET sessionId = ? WHERE sessionId = ?").run(sentinel, sessionId);
    db.prepare("DELETE FROM helm_conversations WHERE sessionId = ?").run(sentinel);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'helm_chat_retirements'").get()) {
      db.prepare("DELETE FROM helm_chat_retirements WHERE sessionId = ?").run(sentinel);
    }
  }

  /** Promotes a Helm chat to an ordinary pinned pane without archiving or retiring triggers. */
  function promoteToTaskSession(
    sessionId: string,
  ): { promoted: boolean; pinnedPosition: number | null; wasCurrent: boolean } {
    if (!ownership.has(sessionId)) {
      return { promoted: false, pinnedPosition: null, wasCurrent: false };
    }
    const result = runImmediateTransaction(db, () => {
      type StatusRow = { isOpen: number; isCurrent: number };
      const row = db.prepare("SELECT isOpen, isCurrent FROM helm_conversations WHERE sessionId = ?")
        .get(sessionId) as StatusRow | undefined;
      if (!row) return { promoted: false, pinnedPosition: null, wasCurrent: false };

      const wasOpen = Number(row.isOpen) === 1;
      const wasCurrent = Number(row.isCurrent) === 1;
      deleteWithoutRetirement(sessionId);

      if (wasCurrent) {
        type NextRow = { sessionId: string };
        const next = db.prepare(
          "SELECT sessionId FROM helm_conversations WHERE isOpen = 1 ORDER BY lastActiveAt DESC, createdAt DESC LIMIT 1",
        ).get() as NextRow | undefined;
        writeCurrent(db, next?.sessionId ?? null);
      }

      let pinnedPosition: number | null = null;
      if (wasOpen) {
        type PinRow = { position: number; state: PinState };
        const existingPin = db.prepare("SELECT position, state FROM helm_pins WHERE sessionId = ?")
          .get(sessionId) as PinRow | undefined;
        if (existingPin?.state === "pinned") {
          pinnedPosition = Number(existingPin.position);
        } else if (existingPin?.state !== "deleted") {
          db.prepare("INSERT OR REPLACE INTO helm_pins (sessionId, state) VALUES (?, 'pinned')").run(sessionId);
          const inserted = db.prepare("SELECT position FROM helm_pins WHERE sessionId = ?")
            .get(sessionId) as { position: number };
          pinnedPosition = Number(inserted.position);
        }
      }

      dropHiddenUnlessShown(db, sessionId);
      return { promoted: true, pinnedPosition, wasCurrent };
    });
    if (result.promoted) ownership.removed(sessionId);
    return result;
  }

  /** Moves a fresh-reset replacement into the old chat's exact Multiview pin or Helm slot. */
  function replaceSessionSlot(
    oldSessionId: string,
    newSessionId: string,
    now = new Date().toISOString(),
  ): { replacedPin: boolean; replacedHelm: boolean } {
    if (oldSessionId === newSessionId) return { replacedPin: false, replacedHelm: false };
    const result = runImmediateTransaction(db, () => {
      let replacedPin = false;
      let replacedHelm = false;

      type PinSlotRow = { position: number; state: PinState };
      const oldPin = db.prepare("SELECT position, state FROM helm_pins WHERE sessionId = ?")
        .get(oldSessionId) as PinSlotRow | undefined;
      if (oldPin?.state === "pinned") {
        db.prepare("DELETE FROM helm_pins WHERE sessionId = ?").run(newSessionId);
        db.prepare("UPDATE helm_pins SET sessionId = ? WHERE position = ?").run(newSessionId, oldPin.position);
        db.prepare("INSERT INTO helm_pins (sessionId, state) VALUES (?, 'unpinned')").run(oldSessionId);
        replacedPin = true;
      }

      type HelmSlotRow = {
        rowid: number;
        cardJson: string | null;
        createdAt: string;
        lastActiveAt: string;
        turnCount: number;
        isCurrent: number;
        isOpen: number;
        lastReplyAt: string | null;
        kept: number;
      };
      const oldHelm = db.prepare(
        `SELECT rowid, cardJson, createdAt, lastActiveAt, turnCount, isCurrent, isOpen, lastReplyAt, kept
         FROM helm_conversations WHERE sessionId = ?`,
      ).get(oldSessionId) as HelmSlotRow | undefined;
      if (oldHelm && Number(oldHelm.isOpen) === 1) {
        if (db.prepare("SELECT 1 FROM helm_conversations WHERE sessionId = ?").get(newSessionId)) {
          deleteWithoutRetirement(newSessionId);
        }
        // Reuse the open row's rowid and createdAt so listOpen keeps the exact pane position.
        db.prepare(
          `UPDATE helm_conversations
           SET sessionId = ?, lastActiveAt = ?, turnCount = 0, isCurrent = ?, isOpen = 1,
               lastReplyAt = NULL, kept = 0, superseded = 0
           WHERE rowid = ?`,
        ).run(newSessionId, now, oldHelm.isCurrent, oldHelm.rowid);
        // Mark superseded=1 so fresh reset keeps oldSessionId's active triggers alive.
        db.prepare(
          `INSERT INTO helm_conversations
           (sessionId, createdAt, lastActiveAt, turnCount, isCurrent, isOpen, cardJson, lastReplyAt, kept, superseded)
           VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, 1)`,
        ).run(
          oldSessionId,
          oldHelm.createdAt,
          oldHelm.lastActiveAt,
          oldHelm.turnCount,
          oldHelm.cardJson,
          oldHelm.lastReplyAt,
          oldHelm.kept,
        );
        replacedHelm = true;
      }

      if (replacedPin || replacedHelm) {
        db.prepare("DELETE FROM helm_hidden WHERE sessionId = ?").run(newSessionId);
        db.prepare("UPDATE helm_hidden SET sessionId = ? WHERE sessionId = ?").run(newSessionId, oldSessionId);
        db.prepare("DELETE FROM helm_order WHERE sessionId = ?").run(newSessionId);
        db.prepare("UPDATE helm_order SET sessionId = ? WHERE sessionId = ?").run(newSessionId, oldSessionId);
      }
      return { replacedPin, replacedHelm };
    });
    if (result.replacedHelm) ownership.added(newSessionId);
    return result;
  }

  return {
    isHelmSession: ownership.has,
    listPins, setPin, importPins, listHidden, setHidden, clearReturned, listOrder, swapOrder, clearOrder,
    promoteToTaskSession, replaceSessionSlot,
    legacyArchiveIds: () => (db.prepare(`
      SELECT h.sessionId FROM helm_conversations h LEFT JOIN bridge_session_state s USING (sessionId)
      WHERE h.isOpen = COALESCE(s.archived, 0) AND h.superseded = 0
    `).all() as { sessionId: string }[]).map((row) => row.sessionId),
    get, list, listOpen, getCurrent, setCurrent, create, recordTurn, touch, recordReply, clampReply, remove,
  };
}

export type HelmStore = ReturnType<typeof createHelmStore>;
