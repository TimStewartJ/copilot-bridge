import { open } from "node:fs/promises";
import type { DatabaseSync } from "./db.js";
import { readLogFingerprint, readLogPosition, type LogFingerprint, type LogPosition } from "./search-chat-log.js";
import { dropLegacyChatIndex, hasLegacyChatIndex, isLegacyChatIndexUsable, type SearchChatStore } from "./search-chat-store.js";
import type { SearchableMessage } from "./search-message-projection.js";

const READ_AHEAD = 32;
const WRITE_SLICE_MS = 20;

interface LegacyChat {
  sessionId: string;
  title: string | null;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

type LegacyMessage = Omit<SearchableMessage, "timestamp"> & { timestamp: string | null };

interface UnchangedChat {
  chat: LegacyChat;
  log?: { source: LogFingerprint; read: LogPosition };
}

/** Moves the previous index's rows over, so an upgrade does not read every log again. */
export async function importLegacyChatIndex(db: DatabaseSync, store: SearchChatStore, deps: {
  isListed: (sessionId: string) => boolean;
  eventsPath: (sessionId: string) => string;
  betweenSlices: () => Promise<void>;
  isStopped: () => boolean;
}): Promise<void> {
  if (!hasLegacyChatIndex(db)) return;
  if (!isLegacyChatIndexUsable(db)) return dropLegacyChatIndex(db);
  // The old tables have no index by chat, so one pass over them notes which rows are whose.
  db.exec("CREATE TEMP TABLE search_legacy_rows AS SELECT sessionId, rowid AS messageId FROM search_chat_messages");
  await deps.betweenSlices();
  try {
    db.exec("CREATE INDEX temp.search_legacy_rows_by_chat ON search_legacy_rows(sessionId, messageId)");
    const titles = new Map((db.prepare("SELECT sessionId, title FROM search_chat_titles").all() as Array<{ sessionId: string; title: string }>)
      .map((row) => [row.sessionId, row.title]));
    const chats = (db.prepare(`
      SELECT sessionId, size, mtimeMs, ctimeMs FROM search_indexed_sessions ORDER BY mtimeMs DESC
    `).all() as unknown as LegacyChat[]).filter((chat) => deps.isListed(chat.sessionId));
    const readMessages = db.prepare(`
      SELECT sourceEventId, role, timestamp, content FROM search_chat_messages
      WHERE rowid IN (SELECT messageId FROM search_legacy_rows WHERE sessionId = ?) ORDER BY rowid
    `);

    for (let start = 0; start < chats.length; start += READ_AHEAD) {
      const unchanged = await Promise.all(chats.slice(start, start + READ_AHEAD).map((chat) => checkUnchanged(chat, deps.eventsPath(chat.sessionId))));
      const queue = unchanged.filter((item) => item !== undefined);
      while (queue.length > 0) {
        if (deps.isStopped()) return;
        const sliceStartedAt = performance.now();
        store.transaction(() => {
          while (queue.length > 0 && performance.now() - sliceStartedAt < WRITE_SLICE_MS) {
            const { chat, log } = queue.shift()!;
            if (store.get(chat.sessionId)) continue;
            const messages = (readMessages.all(chat.sessionId) as unknown as LegacyMessage[])
              .map(({ timestamp, ...message }) => ({ ...message, ...(timestamp ? { timestamp } : {}) }));
            store.insertWhole(chat.sessionId, titles.get(chat.sessionId) ?? "Untitled chat", log && { ...log, messages });
          }
        });
        await deps.betweenSlices();
      }
    }
    if (!deps.isStopped()) dropLegacyChatIndex(db);
  } finally {
    db.exec("DROP TABLE IF EXISTS temp.search_legacy_rows");
  }
}

/** What the importer may keep: a chat whose log is still the one the old index read. */
async function checkUnchanged(chat: LegacyChat, eventsPath: string): Promise<UnchangedChat | undefined> {
  try {
    const source = await readLogFingerprint(eventsPath);
    if (!source) return chat.size === -1 ? { chat } : undefined;
    if (source.size !== chat.size || source.mtimeMs !== chat.mtimeMs || source.ctimeMs !== chat.ctimeMs) return undefined;
    const file = await open(eventsPath);
    try {
      return { chat, log: { source, read: await readLogPosition(file, source.size) } };
    } finally {
      await file.close();
    }
  } catch {
    // Read from its log like any other chat, which reports what is wrong with it.
    return undefined;
  }
}
