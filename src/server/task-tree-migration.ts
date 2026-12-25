import type { DatabaseSync } from "./db.js";
import { runImmediateTransaction } from "./db-transaction.js";

const MARKER = "migration:task-groups-to-tree";

type GroupRow = { id: string; name: string; notes: string | null; createdAt: string; updatedAt: string };
type OrderedTaskRow = { id: string; parentId: string | null };

function hasTaskGroups(db: DatabaseSync): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_groups'").get()
    && db.prepare("PRAGMA table_info(tasks)").all().some((column) => column.name === "groupId");
}

/** One-time: each group becomes an ongoing task with the group's id, holding the group's tasks. */
export function migrateTaskGroupsToTree(db: DatabaseSync): void {
  if (!hasTaskGroups(db) || db.prepare("SELECT 1 FROM settings WHERE key = ?").get(MARKER)) return;
  runImmediateTransaction(db, () => {
    // Another process may have claimed it since the check above.
    const claimed = db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)")
      .run(MARKER, new Date().toISOString());
    if (Number(claimed.changes) === 0) return;

    // Read before the group tasks exist, in the order the old list showed.
    const tasks = db.prepare(`
      SELECT id, (SELECT g.id FROM task_groups g WHERE g.id = tasks.groupId) AS parentId FROM tasks
      ORDER BY status = 'archived', status = 'active' AND kind = 'ongoing' DESC, "order", id
    `).all() as OrderedTaskRow[];
    const groups = db.prepare('SELECT id, name, notes, createdAt, updatedAt FROM task_groups ORDER BY "order", id')
      .all() as GroupRow[];

    const insert = db.prepare(`
      INSERT OR IGNORE INTO tasks (id, title, kind, status, instructions, createdAt, updatedAt)
      VALUES (?, ?, 'ongoing', 'active', ?, ?, ?)
    `);
    for (const group of groups) insert.run(group.id, group.name, group.notes ?? "", group.createdAt, group.updatedAt);

    const place = db.prepare('UPDATE tasks SET parentId = ?, "order" = ? WHERE id = ?');
    const nextOrder = new Map<string | null, number>();
    const topLevelFirst: OrderedTaskRow[] = [...groups.map(({ id }) => ({ id, parentId: null })), ...tasks];
    for (const { id, parentId } of topLevelFirst) {
      const order = nextOrder.get(parentId) ?? 0;
      place.run(parentId, order, id);
      nextOrder.set(parentId, order + 1);
    }

    db.prepare(`
      INSERT OR IGNORE INTO entity_tags (entityType, entityId, tagId)
      SELECT 'task', entityId, tagId FROM entity_tags WHERE entityType = 'task_group'
        AND entityId IN (SELECT id FROM task_groups)
    `).run();
  });
}
