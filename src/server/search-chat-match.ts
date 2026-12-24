import type { SearchTerm } from "../shared/search-terms.js";
import type { DatabaseSync } from "./db.js";
import type { SearchableMessage } from "./search-message-projection.js";
import { MESSAGE_ID_SPAN } from "./search-chat-store.js";

const TITLE_WEIGHT = 5;
// A small lead for words that stand together; ranking those chats first found the right one less.
const ALL_IN_ONE_MESSAGE_BOOST = 1.2;
const ALL_IN_TITLE_BOOST = 1.5;

export interface TimeRange {
  /** Inclusive. */
  after?: number;
  /** Exclusive. */
  before?: number;
}

export interface RankedChat {
  id: number;
  sessionId: string;
  hasAllTerms: boolean;
  /** Whether one message, of any date, has every word. */
  hasFullMessage: boolean;
}

export interface MatchedMessage {
  sourceEventId: string;
  role: SearchableMessage["role"];
  sentAt: number | null;
  content: string;
}

function phrase({ text }: SearchTerm): string {
  return `"${text.replaceAll('"', '""')}"`;
}

const allOf = (terms: readonly SearchTerm[]) => terms.map(phrase).join(" AND ");
const anyOf = (terms: readonly SearchTerm[]) => terms.map(phrase).join(" OR ");

function rangeSql(column: string, range: TimeRange | undefined): { sql: string; params: number[] } {
  const params: number[] = [];
  let sql = "";
  if (range?.after !== undefined) {
    sql += ` AND ${column} >= ?`;
    params.push(range.after);
  }
  if (range?.before !== undefined) {
    sql += ` AND ${column} < ?`;
    params.push(range.before);
  }
  return { sql, params };
}

export function createChatMatcher(db: DatabaseSync) {
  // A page runs the same statement for each of its chats, and compiling one costs more than it.
  const statements = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  function statement(sql: string): ReturnType<DatabaseSync["prepare"]> {
    let prepared = statements.get(sql);
    if (!prepared) statements.set(sql, prepared = db.prepare(sql));
    return prepared;
  }

  function chatsWithMessage(expression: string, range?: TimeRange): Set<number> {
    const dates = rangeSql("message.sentAt", range);
    const rows = db.prepare(`
      SELECT DISTINCT search_message_fts.rowid / ${MESSAGE_ID_SPAN} AS chatId FROM search_message_fts
      ${range ? "JOIN search_messages message ON message.id = search_message_fts.rowid" : ""}
      WHERE search_message_fts MATCH ?${dates.sql}
    `).all(expression, ...dates.params) as Array<{ chatId: number }>;
    return new Set(rows.map((row) => row.chatId));
  }

  function chatsTitled(expression: string): Set<number> {
    const rows = db.prepare("SELECT rowid AS chatId FROM search_chat_fts WHERE search_chat_fts MATCH ?")
      .all(`{title} : (${expression})`) as Array<{ chatId: number }>;
    return new Set(rows.map((row) => row.chatId));
  }

  /** Best first: chats with any of the words and, in one message or title, each quoted phrase. */
  function rank(terms: readonly SearchTerm[], range?: TimeRange): RankedChat[] {
    if (terms.length === 0) return [];
    const several = terms.length > 1;
    const found = db.prepare(`
      SELECT chat.id, chat.sessionId, chat.lastMessageAt,
        bm25(search_chat_fts, ${TITLE_WEIGHT}.0, 1.0) AS score
      FROM search_chat_fts JOIN search_chats chat ON chat.id = search_chat_fts.rowid
      WHERE search_chat_fts MATCH ? AND chat.complete = 1
    `).all(anyOf(terms)) as Array<{ id: number; sessionId: string; lastMessageAt: number | null; score: number }>;

    const titledAll = chatsTitled(allOf(terms));
    const inOneMessage = several ? chatsWithMessage(allOf(terms)) : undefined;
    const withAll = several
      ? new Set((db.prepare("SELECT rowid AS chatId FROM search_chat_fts WHERE search_chat_fts MATCH ?")
        .all(allOf(terms)) as Array<{ chatId: number }>).map((row) => row.chatId))
      : undefined;

    let candidates = found;
    for (const term of terms.filter(({ quoted }) => quoted)) {
      const spoken = chatsWithMessage(phrase(term), range);
      const titled = chatsTitled(phrase(term));
      candidates = candidates.filter(({ id }) => spoken.has(id) || titled.has(id));
    }
    if (range) {
      const spoken = chatsWithMessage(anyOf(terms), range);
      const titled = chatsTitled(anyOf(terms));
      // A chat found by its title has no message to date it, so it counts by its last message.
      const lastedInto = (time: number | null) => time !== null
        && (range.after === undefined || time >= range.after) && (range.before === undefined || time < range.before);
      candidates = candidates.filter(({ id, lastMessageAt }) => spoken.has(id) || (titled.has(id) && lastedInto(lastMessageAt)));
    }

    const score = (chat: { id: number; score: number }) => chat.score
      * (inOneMessage?.has(chat.id) ? ALL_IN_ONE_MESSAGE_BOOST : 1)
      * (titledAll.has(chat.id) ? ALL_IN_TITLE_BOOST : 1);
    return candidates
      .map(({ id, sessionId, lastMessageAt, score: base }) => ({
        id, sessionId, lastMessageAt, score: score({ id, score: base }), hasAllTerms: withAll?.has(id) ?? true,
        hasFullMessage: inOneMessage?.has(id) ?? true,
      }))
      .sort((a, b) => a.score - b.score || (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0) || a.id - b.id);
  }

  function missingTerms(chatId: number, terms: readonly SearchTerm[]): string[] {
    // An untyped number binds as REAL, which FTS5 ignores as a rowid limit and scans every row.
    const has = statement(`
      SELECT 1 FROM search_chat_fts WHERE search_chat_fts MATCH ? AND rowid = CAST(? AS INTEGER)
    `);
    return terms.filter((term) => !has.get(phrase(term), chatId)).map(({ text }) => text);
  }

  /** The chat's messages with every word if there are any, else those with some of the words. */
  function messages(
    chatId: number,
    terms: readonly SearchTerm[],
    hasFullMessage: boolean,
    page: { limit: number; offset: number },
    range?: TimeRange,
  ): { items: MatchedMessage[]; total: number } {
    const dates = rangeSql("message.sentAt", range);
    const matching = statement(`
      SELECT hit.id FROM (
        SELECT rowid AS id, bm25(search_message_fts) AS score FROM search_message_fts
        WHERE search_message_fts MATCH ? AND rowid BETWEEN CAST(? AS INTEGER) AND CAST(? AS INTEGER)
      ) hit
      ${range ? `JOIN search_messages message ON message.id = hit.id WHERE 1${dates.sql}` : ""}
      ORDER BY hit.score, hit.id
    `);
    const find = (expression: string) => matching.all(
      expression, chatId * MESSAGE_ID_SPAN, (chatId + 1) * MESSAGE_ID_SPAN - 1, ...dates.params,
    ) as Array<{ id: number }>;
    let ids = hasFullMessage ? find(allOf(terms)) : [];
    if (ids.length === 0 && terms.length > 1) ids = find(anyOf(terms));
    const read = statement("SELECT sourceEventId, role, sentAt, content FROM search_messages WHERE id = ?");
    return {
      total: ids.length,
      items: ids.slice(page.offset, page.offset + page.limit).map(({ id }) => read.get(id) as unknown as MatchedMessage),
    };
  }

  return { rank, missingTerms, messages };
}
