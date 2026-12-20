import { join } from "node:path";
import type { TransformedEntry } from "./event-transform.js";
import type { ReadMessagesFromDiskResult } from "./session-disk-reader.js";
import { safeDirectName } from "./session-attachments.js";
import { isRecord } from "../shared/is-record.js";

export const SESSION_HISTORY_DEFAULT_LIMIT = 10;
export const SESSION_HISTORY_MAX_LIMIT = 40;
const SESSION_HISTORY_MAX_CHARS = 4_000;
/** Transcript entries a latest-page read scans for items before it reads the whole log. */
const SESSION_HISTORY_TAIL_ENTRIES = 400;

export interface SessionHistoryAttachment {
  displayName: string;
  path?: string;
  mimeType?: string;
}

export interface SessionHistoryItem {
  offset: number;
  role: "user" | "assistant" | "agent" | "automation";
  coordination?: TransformedEntry["coordination"];
  agent?: string;
  timestamp?: string;
  content: string;
  attachments?: SessionHistoryAttachment[];
  truncated?: boolean;
}

export interface SessionHistoryPage {
  items: SessionHistoryItem[];
  /** Items matching the query; set only when a query was given. */
  matches?: number;
  /** Pass as `before` to read the items just older than this page. */
  nextBefore?: number;
}

export interface SessionHistoryOptions {
  query?: string;
  before?: number;
  limit?: number;
  /** Session `files/` folder, used to attach disk paths to saved blob uploads. */
  filesDir?: string;
}

type ReadTranscript = (
  sessionId: string,
  opts?: { limit?: number },
) => Promise<Pick<ReadMessagesFromDiskResult, "messages" | "total">>;

/** Normalizes transcript attachments and resolves saved blob names under `filesDir`. */
export function formatHistoryAttachments(
  attachments: TransformedEntry["attachments"],
  filesDir?: string,
): SessionHistoryAttachment[] | undefined {
  if (!attachments?.length) return undefined;
  const formatted: SessionHistoryAttachment[] = [];
  for (const att of attachments) {
    if (att.type === "file") {
      formatted.push({ displayName: att.displayName, path: att.path });
      continue;
    }
    const safeName = att.displayName ? safeDirectName(att.displayName) : null;
    formatted.push({
      displayName: safeName ?? att.displayName ?? "image",
      mimeType: att.mimeType,
      ...(filesDir && safeName ? { path: join(filesDir, safeName) } : {}),
    });
  }
  return formatted.length > 0 ? formatted : undefined;
}

function readableItem(
  entry: TransformedEntry,
  offset: number,
  filesDir?: string,
): SessionHistoryItem | undefined {
  if (entry.type === "message" && (entry.role === "user" || entry.role === "assistant") && !entry.progressUpdate) {
    const content = typeof entry.content === "string" ? entry.content : "";
    const attachments = formatHistoryAttachments(entry.attachments, filesDir);
    if (content.trim() || attachments) {
      return {
        offset,
        role: entry.role,
        timestamp: entry.timestamp,
        content,
        ...(attachments ? { attachments } : {}),
      };
    }
  }
  if (entry.type === "coordination" && entry.coordination && entry.content) {
    return {
      offset, role: entry.coordination.sender.kind === "automation" ? "automation" : "agent",
      coordination: entry.coordination, timestamp: entry.timestamp, content: entry.content,
    };
  }
  const call = entry.toolCall;
  if (entry.type === "tool" && call?.isSubAgent && !call.parentToolCallId
    && typeof call.result === "string" && call.result.trim()) {
    const args = isRecord(call.args) ? call.args : {};
    const name = [args.name, args.description, call.name].find((value) => typeof value === "string" && value.trim());
    return { offset, role: "agent", agent: name as string, timestamp: call.completedAt ?? entry.timestamp, content: call.result };
  }
  return undefined;
}

function clipContent(item: SessionHistoryItem, matchAt = 0): SessionHistoryItem {
  if (item.content.length <= SESSION_HISTORY_MAX_CHARS) return item;
  const start = Math.max(0, Math.min(matchAt - 500, item.content.length - SESSION_HISTORY_MAX_CHARS));
  const clipped = item.content.slice(start, start + SESSION_HISTORY_MAX_CHARS);
  return { ...item, content: `${start > 0 ? "…" : ""}${clipped}…`, truncated: true };
}

/** Messages and sub-agent results, oldest first, through the Bridge's transcript reader. */
export async function readSessionHistory(
  readTranscript: ReadTranscript,
  sessionId: string,
  options: SessionHistoryOptions = {},
): Promise<SessionHistoryPage> {
  const limit = Math.min(SESSION_HISTORY_MAX_LIMIT, Math.max(1, Math.floor(options.limit ?? SESSION_HISTORY_DEFAULT_LIMIT)));
  const tokens = (options.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const readable = (entries: TransformedEntry[], firstOffset: number) => entries
    .map((entry, index) => readableItem(entry, firstOffset + index, options.filesDir))
    .filter((item): item is SessionHistoryItem => item !== undefined);

  let items: SessionHistoryItem[] | undefined;
  let windowStart = 0;
  if (options.before === undefined && tokens.length === 0) {
    const tail = await readTranscript(sessionId, { limit: SESSION_HISTORY_TAIL_ENTRIES });
    windowStart = Math.max(0, tail.total - tail.messages.length);
    const tailItems = readable(tail.messages, windowStart);
    if (tailItems.length >= limit || windowStart === 0) items = tailItems;
  }
  if (!items) {
    const all = await readTranscript(sessionId);
    windowStart = 0;
    items = readable(all.messages, 0).filter((item) => options.before === undefined || item.offset < options.before);
  }
  const matched = tokens.length === 0
    ? items.map((item) => ({ item, at: 0 }))
    : items.flatMap((item) => {
      const lowerContent = item.content.toLowerCase();
      const attachmentText = (item.attachments ?? []).map((att) => att.displayName.toLowerCase()).join("\n");
      const searchable = attachmentText ? `${lowerContent}\n${attachmentText}` : lowerContent;
      if (!tokens.every((token) => searchable.includes(token))) return [];
      const firstHit = lowerContent.indexOf(tokens[0]!);
      return [{ item, at: firstHit >= 0 ? firstHit : 0 }];
    });
  const page = matched.slice(-limit);
  const hasEarlier = page.length > 0 && (matched.length > page.length || windowStart > 0);
  return {
    items: page.map(({ item, at }) => clipContent(item, at)),
    ...(tokens.length > 0 ? { matches: matched.length } : {}),
    ...(hasEarlier ? { nextBefore: page[0]!.item.offset } : {}),
  };
}
