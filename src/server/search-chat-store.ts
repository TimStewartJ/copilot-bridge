import type { DatabaseSync } from "./db.js";
import { runImmediateTransaction } from "./db-transaction.js";
import type { LogFingerprint, LogPosition } from "./search-chat-log.js";
import type { SearchableMessage } from "./search-message-projection.js";

/** A message's id is its chat's id times this plus its place, so a chat's ids are one range. */
export const MESSAGE_ID_SPAN = 2 ** 20;

const NO_LOG: LogFingerprint = { size: -1, mtimeMs: -1, ctimeMs: -1, ino: -1 };
const CHAT_TABLES = ["search_chats", "search_messages", "search_message_fts", "search_chat_fts", "search_state"] as const;
const LEGACY_CHAT_TABLES = [
  "search_chat_messages",
  "search_chat_titles",
  "search_indexed_sessions",
  "search_index_state",
  "search_quarantined_sessions",
] as const;

export interface IndexedChat extends LogFingerprint, LogPosition {
  /** Never used again: a chat read anew gets another, so an id stands for one reading of it. */
  id: number;
  sessionId: string;
  title: string;
  /** 1 once the log was read to its end; a chat being read for the first time is not searchable. */
  complete: number;
  nextSeq: number;
  /** `nextSeq` when the whole-chat text was last indexed. */
  bodySeq: number;
}

export function sentAtMs(timestamp: string | null | undefined): number | null {
  const time = Date.parse(timestamp ?? "");
  return Number.isFinite(time) ? time : null;
}

/** Drops the index tables, old and new; `createSearchIndex` builds them again. */
export function clearSearchIndex(db: DatabaseSync): void {
  runImmediateTransaction(db, () => {
    for (const table of [...CHAT_TABLES, "search_tasks", ...LEGACY_CHAT_TABLES]) db.exec(`DROP TABLE IF EXISTS ${table}`);
  });
}

function hasTables(db: DatabaseSync, tables: readonly string[]): boolean {
  const { total } = db.prepare("SELECT count(*) AS total FROM sqlite_master WHERE name IN (SELECT value FROM json_each(?))")
    .get(JSON.stringify(tables)) as { total: number };
  return total === tables.length;
}

export function hasLegacyChatIndex(db: DatabaseSync): boolean {
  return hasTables(db, ["search_chat_messages"]);
}

/** False for an index from before automated messages had roles of their own. */
export function isLegacyChatIndexUsable(db: DatabaseSync): boolean {
  return hasTables(db, ["search_chat_titles", "search_indexed_sessions", "search_index_state"])
    && db.prepare("SELECT 1 FROM search_index_state WHERE key = 'coordination-v1'").get() !== undefined;
}

/** Whether every chat was indexed at least once; a partial index must not pass for all history. */
export function isSearchIndexBuilt(db: DatabaseSync): boolean {
  return hasTables(db, ["search_state"])
    && db.prepare("SELECT 1 FROM search_state WHERE key = 'built'").get() !== undefined;
}

export function dropLegacyChatIndex(db: DatabaseSync): void {
  runImmediateTransaction(db, () => {
    for (const table of LEGACY_CHAT_TABLES) db.exec(`DROP TABLE IF EXISTS ${table}`);
  });
}

export function createSearchChatStore(db: DatabaseSync) {
  // The full-text tables keep no copy of the text: snippets come from search_messages.
  db.exec(`
    CREATE TABLE IF NOT EXISTS search_chats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sessionId TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      complete INTEGER NOT NULL DEFAULT 0,
      size INTEGER NOT NULL DEFAULT -1,
      mtimeMs REAL NOT NULL DEFAULT -1,
      ctimeMs REAL NOT NULL DEFAULT -1,
      ino REAL NOT NULL DEFAULT -1,
      position INTEGER NOT NULL DEFAULT 0,
      tailLength INTEGER NOT NULL DEFAULT 0,
      tailDigest TEXT NOT NULL DEFAULT '',
      nextSeq INTEGER NOT NULL DEFAULT 1,
      bodySeq INTEGER NOT NULL DEFAULT 0,
      lastMessageAt INTEGER
    );
    CREATE TABLE IF NOT EXISTS search_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS search_messages (
      id INTEGER PRIMARY KEY,
      sourceEventId TEXT NOT NULL,
      role TEXT NOT NULL,
      sentAt INTEGER,
      content TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS search_message_fts USING fts5(
      content, content='', contentless_delete=1, tokenize='porter unicode61'
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS search_chat_fts USING fts5(
      title, body, content='', contentless_delete=1, tokenize='porter unicode61'
    );
  `);

  const messageRange = (chatId: number) => [chatId * MESSAGE_ID_SPAN, (chatId + 1) * MESSAGE_ID_SPAN - 1] as const;

  const selectChat = db.prepare("SELECT * FROM search_chats WHERE sessionId = ?");
  function get(sessionId: string): IndexedChat | undefined {
    return selectChat.get(sessionId) as unknown as IndexedChat | undefined;
  }

  function list(): IndexedChat[] {
    return db.prepare("SELECT * FROM search_chats").all() as unknown as IndexedChat[];
  }

  function listCompleteIds(): Set<string> {
    const rows = db.prepare("SELECT sessionId FROM search_chats WHERE complete = 1").all() as Array<{ sessionId: string }>;
    return new Set(rows.map((row) => row.sessionId));
  }

  function countComplete(): number {
    return (db.prepare("SELECT count(*) AS total FROM search_chats WHERE complete = 1").get() as { total: number }).total;
  }

  function deleteRows(chatId: number): void {
    const [first, last] = messageRange(chatId);
    db.prepare(`
      DELETE FROM search_message_fts WHERE rowid IN (SELECT id FROM search_messages WHERE id BETWEEN ? AND ?)
    `).run(first, last);
    db.prepare("DELETE FROM search_messages WHERE id BETWEEN ? AND ?").run(first, last);
    db.prepare("DELETE FROM search_chat_fts WHERE rowid = ?").run(chatId);
    db.prepare("DELETE FROM search_chats WHERE id = ?").run(chatId);
  }

  function insertChat(sessionId: string, title: string, ino: number): IndexedChat {
    db.prepare("INSERT INTO search_chats(sessionId, title, ino) VALUES (?, ?, ?)").run(sessionId, title, ino);
    return get(sessionId)!;
  }

  function insertMessages(chat: IndexedChat, messages: readonly SearchableMessage[], read: LogPosition): void {
    const insertRow = db.prepare("INSERT INTO search_messages(id, sourceEventId, role, sentAt, content) VALUES (?, ?, ?, ?, ?)");
    const insertText = db.prepare("INSERT INTO search_message_fts(rowid, content) VALUES (?, ?)");
    let lastMessageAt: number | null = null;
    for (const message of messages) {
      if (chat.nextSeq >= MESSAGE_ID_SPAN) throw new Error("the chat has too many messages to index");
      const id = chat.id * MESSAGE_ID_SPAN + chat.nextSeq;
      const sentAt = sentAtMs(message.timestamp);
      insertRow.run(id, message.sourceEventId, message.role, sentAt, message.content);
      insertText.run(id, message.content);
      chat.nextSeq += 1;
      if (sentAt !== null && (lastMessageAt === null || sentAt > lastMessageAt)) lastMessageAt = sentAt;
    }
    db.prepare(`
      UPDATE search_chats SET position = ?, tailLength = ?, tailDigest = ?, nextSeq = ?,
        lastMessageAt = max(coalesce(lastMessageAt, ?), coalesce(?, lastMessageAt))
      WHERE id = ?
    `).run(read.position, read.tailLength, read.tailDigest, chat.nextSeq, lastMessageAt, lastMessageAt, chat.id);
    chat.position = read.position;
  }

  function markComplete(chat: IndexedChat, source: LogFingerprint, title: string): void {
    if (chat.bodySeq !== chat.nextSeq || chat.title !== title) {
      const [first, last] = messageRange(chat.id);
      const rows = db.prepare("SELECT content FROM search_messages WHERE id BETWEEN ? AND ? ORDER BY id")
        .all(first, last) as Array<{ content: string }>;
      db.prepare("DELETE FROM search_chat_fts WHERE rowid = ?").run(chat.id);
      db.prepare("INSERT INTO search_chat_fts(rowid, title, body) VALUES (?, ?, ?)")
        .run(chat.id, title, rows.map((row) => row.content).join("\n"));
    }
    db.prepare(`
      UPDATE search_chats SET complete = 1, title = ?, bodySeq = nextSeq, size = ?, mtimeMs = ?, ctimeMs = ?, ino = ? WHERE id = ?
    `).run(title, source.size, source.mtimeMs, source.ctimeMs, source.ino, chat.id);
  }

  /** Hides a chat whose earlier text may be gone, until it is read from the start. */
  function invalidate(sessionId: string): void {
    db.prepare("UPDATE search_chats SET complete = 0, ino = -1 WHERE sessionId = ?").run(sessionId);
  }

  function markBuilt(): void {
    db.prepare("INSERT OR IGNORE INTO search_state(key, value) VALUES ('built', '1')").run();
  }

  /** Forgets what was read and starts the chat again, absent from results until `finish`. */
  function restart(sessionId: string, title: string, ino: number): IndexedChat {
    return runImmediateTransaction(db, () => {
      const previous = get(sessionId);
      if (previous) deleteRows(previous.id);
      return insertChat(sessionId, title, ino);
    });
  }

  function append(chat: IndexedChat, messages: readonly SearchableMessage[], read: LogPosition): void {
    runImmediateTransaction(db, () => insertMessages(chat, messages, read));
  }

  /** `source` is the log as it was before reading, so anything written since counts as a change. */
  function finish(chat: IndexedChat, source: LogFingerprint, title: string): void {
    runImmediateTransaction(db, () => markComplete(chat, source, title));
  }

  /** A chat whose messages are all at hand; without a log, only its title can be found. */
  function insertWhole(
    sessionId: string,
    title: string,
    log?: { source: LogFingerprint; read: LogPosition; messages: readonly SearchableMessage[] },
  ): void {
    const previous = get(sessionId);
    if (previous) deleteRows(previous.id);
    const chat = insertChat(sessionId, title, log?.source.ino ?? -1);
    if (log) insertMessages(chat, log.messages, log.read);
    markComplete(chat, log?.source ?? NO_LOG, title);
  }

  function remove(chats: readonly IndexedChat[]): void {
    runImmediateTransaction(db, () => {
      for (const chat of chats) deleteRows(chat.id);
    });
  }

  return {
    get, list, listCompleteIds, countComplete, invalidate, markBuilt, restart, append, finish, insertWhole, remove,
    transaction: (operation: () => void) => runImmediateTransaction(db, operation),
  };
}

export type SearchChatStore = ReturnType<typeof createSearchChatStore>;
