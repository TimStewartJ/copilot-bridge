import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "./db.js";
import { runImmediateTransaction } from "./db-transaction.js";
import type { TaskChangeActor, TaskChangeSource } from "./task-store.js";

export const MAX_TASK_HISTORY_TEXT_LENGTH = 4000;
export const MAX_TASK_HISTORY_LIST_LIMIT = 200;

/** One thing that happened in a task, written once and kept in order. */
export interface TaskHistoryEntry {
  id: number;
  taskId: string;
  at: string;
  source: TaskChangeSource;
  sessionId?: string;
  scheduleId?: string;
  scheduleName?: string;
  text: string;
}

/** What one history reset moved out of a task's history. */
export interface TaskHistoryArchive {
  id: string;
  archivedAt: string;
  entryCount: number;
  firstEntryAt: string;
  lastEntryAt: string;
}

export class InvalidTaskHistoryEntryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidTaskHistoryEntryError";
  }
}

type TaskHistoryRow = {
  id: number;
  taskId: string;
  at: string;
  source: string;
  sessionId: string | null;
  scheduleId: string | null;
  scheduleName: string | null;
  text: string;
};

type TaskHistoryArchiveRow = {
  id: string;
  archivedAt: string;
  entryCount: number;
  firstEntryAt: string;
  lastEntryAt: string;
};

function hydrate(row: TaskHistoryRow): TaskHistoryEntry {
  return {
    id: Number(row.id),
    taskId: String(row.taskId),
    at: String(row.at),
    source: row.source === "user" || row.source === "agent" ? row.source : "system",
    ...(row.sessionId ? { sessionId: String(row.sessionId) } : {}),
    ...(row.scheduleId ? { scheduleId: String(row.scheduleId) } : {}),
    ...(row.scheduleName ? { scheduleName: String(row.scheduleName) } : {}),
    text: String(row.text),
  };
}

export function normalizeTaskHistoryText(value: unknown): string {
  if (typeof value !== "string") throw new InvalidTaskHistoryEntryError("text must be a string");
  const text = value.trim();
  if (!text) throw new InvalidTaskHistoryEntryError("text must not be empty");
  if (text.length > MAX_TASK_HISTORY_TEXT_LENGTH) {
    throw new InvalidTaskHistoryEntryError(`text must be at most ${MAX_TASK_HISTORY_TEXT_LENGTH} characters`);
  }
  return text;
}

export function createTaskHistoryStore(db: DatabaseSync) {
  function addEntry(taskId: string, text: unknown, actor: TaskChangeActor, at = new Date().toISOString()): TaskHistoryEntry {
    const normalized = normalizeTaskHistoryText(text);
    const result = db.prepare(`
      INSERT INTO task_history_entries (taskId, at, source, sessionId, scheduleId, scheduleName, text)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      taskId, at, actor.source,
      actor.sessionId ?? null, actor.scheduleId ?? null, actor.scheduleName ?? null,
      normalized,
    ) as { lastInsertRowid: number | bigint };
    return hydrate(db.prepare("SELECT * FROM task_history_entries WHERE id = ?").get(Number(result.lastInsertRowid)) as TaskHistoryRow);
  }

  /** Newest first. `before` pages by entry id; `query` matches text case-insensitively. */
  function listEntries(taskId: string, options: { limit?: number; before?: number; query?: string } = {}): TaskHistoryEntry[] {
    const limit = Math.max(1, Math.min(options.limit ?? 20, MAX_TASK_HISTORY_LIST_LIMIT));
    const clauses = ["taskId = ?"];
    const values: Array<string | number> = [taskId];
    if (options.before !== undefined) { clauses.push("id < ?"); values.push(options.before); }
    const query = options.query?.trim();
    if (query) {
      clauses.push("text LIKE ? ESCAPE '!'");
      values.push(`%${query.replace(/[!%_]/g, (match) => `!${match}`)}%`);
    }
    return (db.prepare(`
      SELECT * FROM task_history_entries WHERE ${clauses.join(" AND ")} ORDER BY id DESC LIMIT ?
    `).all(...values, limit) as TaskHistoryRow[]).map(hydrate);
  }

  function countEntries(taskId: string): number {
    const row = db.prepare("SELECT COUNT(*) AS n FROM task_history_entries WHERE taskId = ?").get(taskId) as { n: number };
    return Number(row.n);
  }

  function deleteEntry(taskId: string, id: number): boolean {
    const result = db.prepare("DELETE FROM task_history_entries WHERE taskId = ? AND id = ?").run(taskId, id) as { changes?: number };
    return (result.changes ?? 0) > 0;
  }

  /** Newest first. Each reset is one archive. */
  function listArchives(taskId: string): TaskHistoryArchive[] {
    return (db.prepare(`
      SELECT archiveId AS id, archivedAt, COUNT(*) AS entryCount, MIN(at) AS firstEntryAt, MAX(at) AS lastEntryAt
      FROM task_history_archived_entries WHERE taskId = ?
      GROUP BY archiveId, archivedAt ORDER BY MAX(id) DESC
    `).all(taskId) as TaskHistoryArchiveRow[]).map((row) => ({ ...row, entryCount: Number(row.entryCount) }));
  }

  /** Newest first; empty when the task has no such archive. */
  function listArchivedEntries(taskId: string, archiveId: string): TaskHistoryEntry[] {
    return (db.prepare(`
      SELECT * FROM task_history_archived_entries WHERE taskId = ? AND archiveId = ? ORDER BY id DESC
    `).all(taskId, archiveId) as TaskHistoryRow[]).map(hydrate);
  }

  /** Moves every entry into a new archive; null when there is nothing to move. */
  function resetHistory(taskId: string, archivedAt = new Date().toISOString()): TaskHistoryArchive | null {
    const archiveId = randomUUID();
    const moved = runImmediateTransaction(db, () => {
      const copied = db.prepare(`
        INSERT INTO task_history_archived_entries
          (id, archiveId, archivedAt, taskId, at, source, sessionId, scheduleId, scheduleName, text)
        SELECT id, ?, ?, taskId, at, source, sessionId, scheduleId, scheduleName, text
        FROM task_history_entries WHERE taskId = ?
      `).run(archiveId, archivedAt, taskId);
      db.prepare("DELETE FROM task_history_entries WHERE taskId = ?").run(taskId);
      return Number(copied.changes);
    });
    if (moved === 0) return null;
    return listArchives(taskId).find((archive) => archive.id === archiveId) ?? null;
  }

  /** Entries a run wrote before its schedule was recorded, even if a reset moved them since. */
  function attributeToSchedule(sessionId: string, scheduleId: string, scheduleName: string): number {
    return ["task_history_entries", "task_history_archived_entries"].reduce((total, table) => {
      const result = db.prepare(`
        UPDATE ${table} SET scheduleId = ?, scheduleName = ? WHERE sessionId = ? AND scheduleId IS NULL
      `).run(scheduleId, scheduleName, sessionId) as { changes?: number };
      return total + Number(result.changes ?? 0);
    }, 0);
  }

  return {
    addEntry, listEntries, countEntries, deleteEntry, attributeToSchedule,
    resetHistory, listArchives, listArchivedEntries,
  };
}

export type TaskHistoryStore = ReturnType<typeof createTaskHistoryStore>;
