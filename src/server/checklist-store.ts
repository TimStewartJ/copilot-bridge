// Checklist store — per-task checklists for human tracking

import type { DatabaseSync } from "./db.js";
import type { GlobalBus } from "./global-bus.js";
import { isRecord } from "../shared/is-record.js";
import { runImmediateTransaction, runTransaction } from "./db-transaction.js";
import type { RecordTaskEdit, TaskEditActor } from "./task-edit-telemetry.js";

// ── Types ─────────────────────────────────────────────────────────

export interface ChecklistItem {
  id: string;
  taskId: string | null;
  text: string;
  done: boolean;
  order: number;
  createdAt: string;
  completedAt?: string;
  deadline?: string; // YYYY-MM-DD date string
  stableKey?: string;
  sourceUrl?: string;
  originalTaskId?: string;
  originalTaskTitle?: string;
  orphanedAt?: string;
}

export class ChecklistValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChecklistValidationError";
  }
}

export class ChecklistNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChecklistNotFoundError";
  }
}

export interface ChecklistItemCreateInput {
  text: string;
  deadline?: string | null;
}

export type ChecklistItemUpdate = Partial<Pick<ChecklistItem, "text" | "done">> & {
  deadline?: string | null;
};

const CHECKLIST_CREATE_FIELDS = ["text", "deadline"] as const;
const CHECKLIST_UPDATE_FIELDS = ["text", "done", "deadline"] as const;
const CHECKLIST_DEADLINE_RE = /^\d{4}-\d{2}-\d{2}$/;

function findUnknownFields(input: Record<string, unknown>, allowedFields: readonly string[]): string[] {
  const allowed = new Set(allowedFields);
  return Object.keys(input).filter((key) => !allowed.has(key)).sort();
}

function formatUnknownFieldsError(fields: readonly string[]): string {
  return fields.length === 1
    ? `Unknown field: "${fields[0]}"`
    : `Unknown fields: ${fields.map((field) => `"${field}"`).join(", ")}`;
}

function parseChecklistMutationBody(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) throw new ChecklistValidationError("Request body must be an object");
  return body;
}

function normalizeChecklistText(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ChecklistValidationError("text must be a non-empty string");
  }
  return value;
}

function isValidChecklistDeadline(value: string): boolean {
  if (!CHECKLIST_DEADLINE_RE.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function normalizeChecklistDeadline(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !isValidChecklistDeadline(value)) {
    throw new ChecklistValidationError("deadline must be null or a YYYY-MM-DD date");
  }
  return value;
}

export function normalizeChecklistItemCreate(body: unknown): ChecklistItemCreateInput {
  const input = parseChecklistMutationBody(body);
  const unknownFields = findUnknownFields(input, CHECKLIST_CREATE_FIELDS);
  if (unknownFields.length > 0) throw new ChecklistValidationError(formatUnknownFieldsError(unknownFields));

  const normalized: ChecklistItemCreateInput = {
    text: normalizeChecklistText(input.text),
  };
  if ("deadline" in input) normalized.deadline = normalizeChecklistDeadline(input.deadline);
  return normalized;
}

export function normalizeChecklistItemUpdate(body: unknown): ChecklistItemUpdate {
  const input = parseChecklistMutationBody(body);
  const unknownFields = findUnknownFields(input, CHECKLIST_UPDATE_FIELDS);
  if (unknownFields.length > 0) throw new ChecklistValidationError(formatUnknownFieldsError(unknownFields));

  const normalized: ChecklistItemUpdate = {};
  if ("text" in input) normalized.text = normalizeChecklistText(input.text);
  if ("done" in input) {
    if (typeof input.done !== "boolean") throw new ChecklistValidationError("done must be boolean");
    normalized.done = input.done;
  }
  if ("deadline" in input) normalized.deadline = normalizeChecklistDeadline(input.deadline);
  return normalized;
}

// ── Factory ───────────────────────────────────────────────────────

type ChecklistItemRow = {
  id: string;
  taskId: string | null;
  text: string;
  done: number;
  order: number;
  createdAt: string;
  completedAt: string | null;
  deadline: string | null;
};
type ChecklistItemWithTaskRow = ChecklistItemRow & { taskTitle: string | null };

export function createChecklistStore(db: DatabaseSync, bus: GlobalBus, recordEdit?: RecordTaskEdit) {
  function hydrate(row: ChecklistItemRow): ChecklistItem {
    const details = db.prepare("SELECT * FROM checklist_item_details WHERE itemId = ?").get(row.id);
    return {
      id: row.id,
      taskId: row.taskId ?? null,
      text: row.text,
      done: row.done === 1,
      order: row.order,
      createdAt: row.createdAt,
      completedAt: row.completedAt ?? undefined,
      deadline: row.deadline ?? undefined,
      ...(typeof details?.stableKey === "string" ? { stableKey: details.stableKey } : {}),
      ...(typeof details?.sourceUrl === "string" ? { sourceUrl: details.sourceUrl } : {}),
      ...(typeof details?.originalTaskId === "string" ? { originalTaskId: details.originalTaskId } : {}),
      ...(typeof details?.originalTaskTitle === "string" ? { originalTaskTitle: details.originalTaskTitle } : {}),
      ...(typeof details?.orphanedAt === "string" ? { orphanedAt: details.orphanedAt } : {}),
    };
  }

  function emitChange(taskId: string | null): void {
    bus.emit({ type: "task:changed", taskId: taskId ?? undefined });
  }

  function listChecklistItems(taskId: string | null): ChecklistItem[] {
    const rows = taskId === null
      ? db.prepare('SELECT * FROM checklist_items WHERE taskId IS NULL ORDER BY "order"').all() as ChecklistItemRow[]
      : db.prepare('SELECT * FROM checklist_items WHERE taskId = ? ORDER BY "order"').all(taskId) as ChecklistItemRow[];
    return rows.map(hydrate);
  }

  function getChecklistItem(id: string): ChecklistItem | undefined {
    const row = db.prepare("SELECT * FROM checklist_items WHERE id = ?").get(id) as ChecklistItemRow | undefined;
    return row ? hydrate(row) : undefined;
  }

  function createChecklistItem(taskId: string | null, text: string, deadline?: string | null, options: {
    key?: unknown; sourceUrl?: unknown; actor?: TaskEditActor;
  } = {}): ChecklistItem {
    const input = normalizeChecklistItemCreate(deadline === undefined ? { text } : { text, deadline });
    if (options.key !== undefined && (typeof options.key !== "string" || !options.key.trim() || options.key.length > 512)) {
      throw new ChecklistValidationError("key must be a non-empty string of at most 512 characters");
    }
    if (options.sourceUrl !== undefined && (typeof options.sourceUrl !== "string" || !/^https?:\/\//i.test(options.sourceUrl))) {
      throw new ChecklistValidationError("sourceUrl must be an http(s) URL");
    }
    const stableKey = typeof options.key === "string" ? options.key.trim() : null;
    const sourceUrl = typeof options.sourceUrl === "string" ? options.sourceUrl : null;
    const result = runImmediateTransaction(db, () => {
      if (stableKey) {
        const keyed = db.prepare("SELECT itemId FROM checklist_item_details WHERE stableKey = ?").get(stableKey);
        if (keyed) {
          const existing = getChecklistItem(String(keyed.itemId))!;
          if (existing.taskId !== taskId) throw new ChecklistValidationError("key belongs to an Action in a different task");
          return { item: existing, created: false };
        }
      }

      if (taskId !== null) {
        const task = db.prepare("SELECT id FROM tasks WHERE id = ?").get(taskId);
        if (!task) throw new ChecklistNotFoundError(`Task ${taskId} not found`);
      }

      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const maxOrder = Number(db.prepare('SELECT MAX("order") as mx FROM checklist_items WHERE taskId IS ?').get(taskId)?.mx ?? -1);

      db.prepare(`
        INSERT INTO checklist_items (id, taskId, text, done, "order", createdAt, deadline)
        VALUES (?, ?, ?, 0, ?, ?, ?)
      `).run(id, taskId, input.text, maxOrder + 1, now, input.deadline ?? null);
      db.prepare(`INSERT INTO checklist_item_details (itemId, stableKey, sourceUrl, originalTaskId, originalTaskTitle)
        VALUES (?, ?, ?, ?, (SELECT title FROM tasks WHERE id=?))`).run(id, stableKey, sourceUrl, taskId, taskId);
      return { item: getChecklistItem(id)!, created: true };
    });
    if (result.created) {
      recordEdit?.(options.actor ?? { source: "system" }, { operation: "action.add", taskId, itemId: result.item.id });
      emitChange(taskId);
    }
    return result.item;
  }

  function updateChecklistItemInTransaction(id: string, updates: ChecklistItemUpdate) {
    const normalizedUpdates = normalizeChecklistItemUpdate(updates);
    const checklistItem = getChecklistItem(id);
    if (!checklistItem) throw new ChecklistNotFoundError(`Checklist item ${id} not found`);
    const changed = (["text", "done", "deadline"] as const).filter(field =>
      field in normalizedUpdates && (normalizedUpdates[field] ?? undefined) !== checklistItem[field]);
    if (!changed.length) return { item: checklistItem, changed };

    const fields: string[] = [];
    const values: Array<string | number | null> = [];

    if (normalizedUpdates.text !== undefined) { fields.push("text = ?"); values.push(normalizedUpdates.text); }
    if (normalizedUpdates.done !== undefined) {
      fields.push("done = ?");
      values.push(normalizedUpdates.done ? 1 : 0);
      if (normalizedUpdates.done && !checklistItem.done) {
        fields.push("completedAt = ?");
        values.push(new Date().toISOString());
      } else if (!normalizedUpdates.done) {
        fields.push("completedAt = ?");
        values.push(null);
      }
    }
    if ("deadline" in normalizedUpdates) {
      fields.push("deadline = ?");
      values.push(normalizedUpdates.deadline ?? null);
    }

    if (fields.length > 0) {
      values.push(id);
      db.prepare(`UPDATE checklist_items SET ${fields.join(", ")} WHERE id = ?`).run(...values);
    }

    const updated = getChecklistItem(id)!;
    return { item: updated, changed };
  }
  function updateChecklistItem(id: string, updates: ChecklistItemUpdate, actor: TaskEditActor = { source: "system" }): ChecklistItem {
    const { item, changed } = runImmediateTransaction(db, () => updateChecklistItemInTransaction(id, updates));
    if (changed.length) {
      recordEdit?.(actor, { operation: "action.update", taskId: item.taskId, itemId: id, fields: changed });
      emitChange(item.taskId);
    }
    return item;
  }

  function deleteChecklistItem(id: string, actor: TaskEditActor = { source: "system" }): void {
    const checklistItem = getChecklistItem(id);
    if (!checklistItem) throw new ChecklistNotFoundError(`Checklist item ${id} not found`);
    runTransaction(db, () => {
      db.prepare("DELETE FROM checklist_items WHERE id = ?").run(id);
    });
    recordEdit?.(actor, { operation: "action.remove", taskId: checklistItem.taskId, itemId: id });
    emitChange(checklistItem.taskId);
  }

  function reorderChecklistItems(taskId: string, checklistItemIds: string[], actor: TaskEditActor = { source: "system" }): ChecklistItem[] {
    const changed = runTransaction(db, () => {
      const stmt = db.prepare('UPDATE checklist_items SET "order" = ? WHERE id = ? AND taskId = ? AND "order" != ?');
      let moved = false;
      for (const [id, i] of new Map(checklistItemIds.map((id, i) => [id, i]))) {
        if (stmt.run(i, id, taskId, i).changes) moved = true;
      }
      return moved;
    });
    if (changed) recordEdit?.(actor, { operation: "action.reorder", taskId });
    emitChange(taskId);
    return listChecklistItems(taskId);
  }

  /** All unchecked items across active tasks and the global list. */
  function listAllOpenChecklistItems(): ChecklistItem[] {
    return (db.prepare(`
      SELECT checklist_items.* FROM checklist_items
      LEFT JOIN tasks ON checklist_items.taskId = tasks.id
      LEFT JOIN checklist_item_details details ON details.itemId = checklist_items.id
      WHERE checklist_items.done = 0 AND (
        (checklist_items.taskId IS NULL AND details.orphanedAt IS NULL)
        OR (tasks.status = 'active' AND tasks.muted = 0))
      ORDER BY checklist_items.createdAt DESC, checklist_items.ROWID DESC
    `).all() as ChecklistItemRow[]).map(hydrate);
  }

  /** Items completed in the last 7 days across active tasks and the global list. */
  function listRecentlyCompletedChecklistItems(): ChecklistItem[] {
    const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
    return (db.prepare(`
      SELECT checklist_items.* FROM checklist_items
      LEFT JOIN tasks ON checklist_items.taskId = tasks.id
      WHERE checklist_items.done = 1 AND (checklist_items.taskId IS NULL OR tasks.status = 'active') AND checklist_items.completedAt >= ?
      ORDER BY checklist_items.completedAt DESC, checklist_items.ROWID DESC
    `).all(weekAgo) as ChecklistItemRow[]).map(hydrate);
  }

  /** Items, open or done, due from..to inclusive on active tasks or global, with task title. */
  function listChecklistItemsByDeadline(from: string, to: string, taskId?: string): Array<ChecklistItem & { taskTitle?: string }> {
    const rows = db.prepare(`
      SELECT checklist_items.*, tasks.title AS taskTitle FROM checklist_items
      LEFT JOIN tasks ON checklist_items.taskId = tasks.id
      LEFT JOIN checklist_item_details details ON details.itemId = checklist_items.id
      WHERE checklist_items.deadline >= ? AND checklist_items.deadline <= ?
        AND (? IS NULL OR checklist_items.taskId = ?)
        AND ((checklist_items.taskId IS NULL AND details.orphanedAt IS NULL) OR tasks.status = 'active')
      ORDER BY checklist_items.deadline, checklist_items."order"
    `).all(from, to, taskId ?? null, taskId ?? null) as ChecklistItemWithTaskRow[];
    return rows.map((row) => ({ ...hydrate(row), ...(row.taskTitle ? { taskTitle: String(row.taskTitle) } : {}) }));
  }

  /** Open items due before `before`, oldest first, plus how many open items have no deadline. */
  function listDeadlineSummary(before: string, limit: number, taskId?: string): {
    overdue: Array<ChecklistItem & { taskTitle?: string }>; overdueTotal: number; undated: number;
  } {
    const scope = `LEFT JOIN tasks ON checklist_items.taskId = tasks.id
      LEFT JOIN checklist_item_details details ON details.itemId = checklist_items.id
      WHERE checklist_items.done = 0 AND (? IS NULL OR checklist_items.taskId = ?)
        AND ((checklist_items.taskId IS NULL AND details.orphanedAt IS NULL) OR tasks.status = 'active')`;
    const t = taskId ?? null;
    const overdue = (db.prepare(`SELECT checklist_items.*, tasks.title AS taskTitle FROM checklist_items ${scope}
      AND checklist_items.deadline IS NOT NULL AND checklist_items.deadline < ? ORDER BY checklist_items.deadline LIMIT ?`)
      .all(t, t, before, limit) as ChecklistItemWithTaskRow[]).map((row) => ({ ...hydrate(row), ...(row.taskTitle ? { taskTitle: String(row.taskTitle) } : {}) }));
    const overdueTotal = Number((db.prepare(`SELECT COUNT(*) AS n FROM checklist_items ${scope}
      AND checklist_items.deadline IS NOT NULL AND checklist_items.deadline < ?`).get(t, t, before) as { n: number } | undefined)?.n ?? 0);
    const undated = Number((db.prepare(`SELECT COUNT(*) AS n FROM checklist_items ${scope}
      AND checklist_items.deadline IS NULL`).get(t, t) as { n: number } | undefined)?.n ?? 0);
    return { overdue, overdueTotal, undated };
  }

  return {
    listChecklistItems,
    getChecklistItem,
    createChecklistItem,
    updateChecklistItem,
    deleteChecklistItem,
    reorderChecklistItems,
    listAllOpenChecklistItems,
    listRecentlyCompletedChecklistItems,
    listChecklistItemsByDeadline,
    listDeadlineSummary,
  };
}

export type ChecklistStore = ReturnType<typeof createChecklistStore>;
