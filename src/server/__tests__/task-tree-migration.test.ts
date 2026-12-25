import { beforeEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "../db.js";
import { createTagStore } from "../tag-store.js";
import { createTaskStore } from "../task-store.js";
import { migrateTaskGroupsToTree } from "../task-tree-migration.js";
import { createTestBus, setupTestDb } from "./helpers.js";

let db: DatabaseSync;

beforeEach(() => {
  db = setupTestDb();
  // What an older release left behind.
  db.exec(`
    ALTER TABLE tasks ADD COLUMN groupId TEXT;
    CREATE TABLE task_groups (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL DEFAULT 'blue', notes TEXT NOT NULL DEFAULT '',
      "order" INTEGER NOT NULL DEFAULT 0, collapsed INTEGER NOT NULL DEFAULT 0, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
    );
    INSERT INTO task_groups (id, name, notes, "order", createdAt, updatedAt) VALUES
      ('home', 'Home', '', 1, '2026-01-01', '2026-01-02'),
      ('trips', 'Trips', 'Book refundable fares.', 0, '2026-02-01', '2026-02-02');
    INSERT INTO tasks (id, title, kind, status, groupId, "order", createdAt, updatedAt) VALUES
      ('loose', 'Loose', 'task', 'active', NULL, 0, '2026-03-01', '2026-03-02'),
      ('lost', 'Lost', 'task', 'active', 'deleted-group', 3, '2026-03-01', '2026-03-02'),
      ('old', 'Old', 'ongoing', 'archived', 'trips', 0, '2026-03-01', '2026-03-02'),
      ('second', 'Second', 'task', 'active', 'trips', 2, '2026-03-01', '2026-03-02'),
      ('first', 'First', 'task', 'active', 'trips', 1, '2026-03-01', '2026-03-02'),
      ('standing', 'Standing', 'ongoing', 'active', 'trips', 9, '2026-03-01', '2026-03-02');
  `);
});

describe("migrateTaskGroupsToTree", () => {
  it("turns groups into ongoing parents that show what the old list showed", () => {
    const tags = createTagStore(db);
    const travel = tags.createTag("travel");
    db.prepare("INSERT INTO entity_tags (entityType, entityId, tagId) VALUES ('task_group', 'trips', ?)").run(travel.id);

    migrateTaskGroupsToTree(db);

    const store = createTaskStore(db, createTestBus());
    const tree = (id: string | null) => store.listChildren(id).map((task) => [task.id, task.order]);
    expect(tree(null)).toEqual([["trips", 0], ["home", 1], ["loose", 2], ["lost", 3]]);
    expect(tree("trips")).toEqual([["standing", 0], ["first", 1], ["second", 2], ["old", 3]]);
    expect(store.getTask("trips")).toMatchObject({
      title: "Trips", kind: "ongoing", status: "active", instructions: "Book refundable fares.", notes: "",
      createdAt: "2026-02-01", updatedAt: "2026-02-02",
    });
    expect(store.getTask("lost")?.parentId).toBeUndefined();
    expect(store.getTask("first")?.updatedAt).toBe("2026-03-02");
    expect(tags.getEffectiveTaskTags("first").map((tag) => tag.name)).toEqual(["travel"]);

    // The old release can still be started on this database.
    expect(db.prepare("SELECT COUNT(*) AS n FROM task_groups").get()).toEqual({ n: 2 });
    expect(db.prepare("SELECT groupId FROM tasks WHERE id = 'first'").get()).toEqual({ groupId: "trips" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM entity_tags WHERE entityType = 'task_group'").get()).toEqual({ n: 1 });
  });

  it("runs once, so later moves and deletes stay", () => {
    migrateTaskGroupsToTree(db);
    const store = createTaskStore(db, createTestBus());
    store.moveTask("first", { parentId: null });
    store.deleteTask("home");
    migrateTaskGroupsToTree(db);
    expect(store.getTask("first")?.parentId).toBeUndefined();
    expect(store.getTask("home")).toBeUndefined();
  });

  it("does nothing on a database that never had groups", () => {
    const fresh = setupTestDb();
    const store = createTaskStore(fresh, createTestBus());
    store.createTask("Only");
    migrateTaskGroupsToTree(fresh);
    expect(store.listTasks().map((task) => task.title)).toEqual(["Only"]);
  });
});
