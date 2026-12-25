import { describe, expect, it } from "vitest";
import type { Task } from "../../api";
import {
  applyTaskMove, buildTaskTreeRows, latestInBranch, matchesTaskTreeFilter, resolveTaskDrop, rollUpGlyph, stepTaskMove, tasksOutsideTree, type TaskMove,
} from "./task-tree-model";

const task = (id: string, parentId?: string, order = 0, extra: Partial<Task> = {}): Task => ({
  id, title: id, kind: "task", muted: false, deferred: false, status: "active", parentId, notes: "", priority: 0, order,
  createdAt: "", updatedAt: "", activeSessionIds: [], sessionCount: 0, archivedSessionCount: 0, sessionLinksRevision: "",
  workItems: [], pullRequests: [], ...extra,
});

// trips > (chicago > (flights, hotel), denver); home
const TREE = [
  task("trips", undefined, 0), task("home", undefined, 1),
  task("chicago", "trips", 0), task("denver", "trips", 1),
  task("flights", "chicago", 0), task("hotel", "chicago", 1),
];
const active = (candidate: Task) => candidate.status === "active";
const outline = (tasks: readonly Task[], collapsed: string[] = [], isShown = active) =>
  buildTaskTreeRows(tasks, { isShown, collapsed: new Set(collapsed) }).map((row) => `${"-".repeat(row.depth)}${row.task.id}${row.context ? "?" : ""}`);

describe("task tree rows", () => {
  it("lists nested tasks under their parents and folds a collapsed one with what it hides", () => {
    expect(outline(TREE)).toEqual(["trips", "-chicago", "--flights", "--hotel", "-denver", "home"]);
    const rows = buildTaskTreeRows(TREE, { isShown: active, collapsed: new Set(["trips"]) });
    expect(rows.map((row) => row.task.id)).toEqual(["trips", "home"]);
    expect(rows[0].hidden.map((hidden) => hidden.id)).toEqual(["chicago", "flights", "hotel", "denver"]);
  });

  it("keeps an archived parent while it holds open tasks, and never loses a task to a missing parent or a loop", () => {
    const archived = TREE.map((candidate) => candidate.id === "chicago" || candidate.id === "hotel"
      ? { ...candidate, status: "archived" as const } : candidate);
    expect(outline(archived)).toEqual(["trips", "-chicago?", "--flights", "-denver", "home"]);
    expect(outline([task("orphan", "gone"), task("a", "b", 1), task("b", "a", 2)])).toEqual(["orphan", "a", "-b"]);
  });

  it("folds a set-aside parent with its branch, so its mark still rolls up", () => {
    const listed = (candidate: Task) => candidate.id !== "chicago";
    const [trips] = buildTaskTreeRows(TREE, { isShown: listed, collapsed: new Set(["trips"]) });
    expect(trips.hidden.map((hidden) => hidden.id)).toContain("chicago");
    expect(tasksOutsideTree(TREE, listed)).toEqual([]);
    expect(tasksOutsideTree(TREE, (candidate) => candidate.id !== "hotel").map((outside) => outside.id)).toEqual(["hotel"]);
  });

  it("dates a parent by the latest thing in its branch", () => {
    const times: Record<string, string> = { trips: "2026-01-01", hotel: "2026-03-01", home: "2026-02-01" };
    const latest = latestInBranch(TREE, (candidate) => times[candidate.id] ?? "2025-01-01");
    expect(["trips", "chicago", "denver", "home"].map((id) => latest.get(id))).toEqual(["2026-03-01", "2026-03-01", "2025-01-01", "2026-02-01"]);
  });

  it.each([
    ["hotel", "archived", true], ["trips", "archived", false], ["trips", "active", true], ["denver", "active", false],
  ] as const)("filter %s against an %s hotel under trips", (query, status, matches) => {
    expect(matchesTaskTreeFilter([query], task("hotel", "chicago", 0, { status }), ["trips", "chicago"])).toBe(matches);
  });
});

describe("rolled-up status", () => {
  it.each([
    [null, ["review", null], null],
    ["review", [null], "review"],
    [null, ["working", "needs-input"], "needs-input"],
    ["unread", ["working"], "unread-working"],
    ["review", ["working"], "working"],
  ] as const)("%s over %j shows %s", (own, hidden, expected) => {
    expect(rollUpGlyph(own, hidden)).toBe(expected);
  });
});

describe("moving tasks", () => {
  const drop = (dragId: string, overId: string, zone: "before" | "inside" | "after", expanded = false) =>
    resolveTaskDrop(TREE, dragId, { task: TREE.find((candidate) => candidate.id === overId)!, expanded }, zone);

  it.each<[string, string, "before" | "inside" | "after", boolean, TaskMove | null]>([
    ["home", "chicago", "before", false, { parentId: "trips", beforeId: "chicago" }],
    ["home", "chicago", "after", false, { parentId: "trips", beforeId: "denver" }],
    ["home", "chicago", "after", true, { parentId: "chicago" }],
    ["home", "denver", "inside", false, { parentId: "denver" }],
    ["hotel", "trips", "after", false, { parentId: null, beforeId: "home" }],
    ["trips", "flights", "inside", false, null],
    ["trips", "trips", "before", false, null],
    ["chicago", "denver", "before", false, null],
    ["flights", "chicago", "inside", false, null],
  ])("%s onto %s (%s, expanded %s)", (dragId, overId, zone, expanded, expected) => {
    expect(drop(dragId, overId, zone, expanded)).toEqual(expected);
  });

  it("applies a move so the tree shows it straight away", () => {
    expect(outline(applyTaskMove(TREE, "hotel", { parentId: null, beforeId: "home" })))
      .toEqual(["trips", "-chicago", "--flights", "-denver", "hotel", "home"]);
    expect(outline(applyTaskMove(TREE, "chicago", { parentId: "home" })))
      .toEqual(["trips", "-denver", "home", "-chicago", "--flights", "--hotel"]);
  });

  it("steps past hidden siblings and stops at the ends", () => {
    const tasks = [task("a", undefined, 0), task("hidden", undefined, 1, { status: "archived" }), task("b", undefined, 2)];
    const rows = buildTaskTreeRows(tasks, { isShown: active, collapsed: new Set() });
    expect(outline(applyTaskMove(tasks, "b", stepTaskMove(tasks, rows, "b", -1)!))).toEqual(["b", "a"]);
    expect(stepTaskMove(tasks, rows, "b", 1)).toBeNull();
  });
});
