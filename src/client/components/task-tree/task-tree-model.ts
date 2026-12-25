import type { Task } from "../../api";
import type { DsStatusKind } from "../../design/tokens";
import { buildTaskForest, compareSiblings, flattenTaskForest, taskSubtreeIds, type TaskTreeNode } from "../../../shared/task-tree";
import { matchesTaskSearch } from "../task-picker-nav";

/** A visible line of the tree. */
export interface TaskTreeRow {
  task: Task;
  depth: number;
  /** Shown only because something under it is; drawn dimmed. */
  context: boolean;
  hasChildren: boolean;
  expanded: boolean;
  /** Every task folded away under a collapsed row, so none of their marks is lost. */
  hidden: Task[];
}

interface TaskTreeRowOptions {
  isShown: (task: Task) => boolean;
  collapsed: ReadonlySet<string>;
  /** A filtered tree ignores what is folded, without changing it. */
  expandAll?: boolean;
}

export function buildTaskTreeRows(tasks: readonly Task[], { isShown, collapsed, expandAll = false }: TaskTreeRowOptions): TaskTreeRow[] {
  const prune = (nodes: readonly TaskTreeNode<Task>[]): TaskTreeNode<Task>[] => nodes.flatMap((node) => {
    const children = prune(node.children);
    return children.length > 0 || isShown(node.task) ? [{ ...node, children }] : [];
  });
  const rows = (nodes: readonly TaskTreeNode<Task>[]): TaskTreeRow[] => nodes.flatMap((node) => {
    const hasChildren = node.children.length > 0;
    const expanded = hasChildren && (expandAll || !collapsed.has(node.task.id));
    return [{
      task: node.task, depth: node.depth, context: !isShown(node.task), hasChildren, expanded,
      hidden: hasChildren && !expanded ? flattenTaskForest(node.children).map((child) => child.task) : [],
    }, ...(expanded ? rows(node.children) : [])];
  });
  return rows(prune(buildTaskForest(tasks)));
}

const NOTHING_FOLDED: ReadonlySet<string> = new Set();

/** Tasks with no place in the tree. One that holds listed tasks has a place, listed or not. */
export function tasksOutsideTree(tasks: readonly Task[], isListed: (task: Task) => boolean): Task[] {
  const placed = new Set(buildTaskTreeRows(tasks, { isShown: isListed, collapsed: NOTHING_FOLDED }).map((row) => row.task.id));
  return tasks.filter((task) => !placed.has(task.id));
}

/** When anything in each task's branch last happened, given when each task itself did. */
export function latestInBranch(tasks: readonly Task[], activityOf: (task: Task) => string): Map<string, string> {
  const latest = new Map<string, string>();
  const visit = (node: TaskTreeNode<Task>): string => {
    const time = node.children.map(visit).reduce((a, b) => (b > a ? b : a), activityOf(node.task));
    latest.set(node.task.id, time);
    return time;
  };
  buildTaskForest(tasks).forEach(visit);
  return latest;
}

/** A title match in any state, or an open task under a matching parent. */
export function matchesTaskTreeFilter(terms: readonly string[], task: Task, ancestorTitles: readonly string[]): boolean {
  return matchesTaskSearch(terms, [task.title])
    || (task.status === "active" && matchesTaskSearch(terms, [...ancestorTitles, task.title]));
}

/** Most pressing first. A task that only needs a look is not something going on. */
const GOING_ON: readonly DsStatusKind[] = ["needs-input", "danger", "warning", "unread-working", "unread", "working", "open", "paused"];

export function isGoingOn(glyph: DsStatusKind | null | undefined): glyph is DsStatusKind {
  return !!glyph && GOING_ON.includes(glyph);
}

/** What a collapsed row shows for the tasks folded under it, its own mark included. */
export function rollUpGlyph(own: DsStatusKind | null | undefined, hidden: ReadonlyArray<DsStatusKind | null | undefined>): DsStatusKind | null {
  const live = [own, ...hidden].filter(isGoingOn).sort((a, b) => GOING_ON.indexOf(a) - GOING_ON.indexOf(b));
  // Unread in one place and work in another make the one glyph that says both.
  if (live[0] === "unread" && live.includes("working")) return "unread-working";
  return live[0] ?? own ?? null;
}

/** Where a task goes: `beforeId` undefined puts it first, null puts it last. */
export interface TaskMove {
  parentId: string | null;
  beforeId?: string | null;
}

export type TaskDropZone = "before" | "inside" | "after";

/** The edges reorder and the middle nests, by the pointer's height within the row. */
export function dropZoneAt(offset: number, height: number): TaskDropZone {
  // A finger is less exact, and on a phone Move under… nests too, so tall rows favour ordering.
  const edge = height * (height > 36 ? 0.38 : 0.3);
  if (offset < edge) return "before";
  return offset > height - edge ? "after" : "inside";
}

const parentIn = (tasks: readonly Task[], task: Task): string | null =>
  task.parentId && tasks.some((candidate) => candidate.id === task.parentId) ? task.parentId : null;

function siblingsUnder(tasks: readonly Task[], parentId: string | null, exceptId: string): Task[] {
  return tasks.filter((task) => task.id !== exceptId && parentIn(tasks, task) === parentId).sort(compareSiblings);
}

/** The move a drop asks for, or null when it changes nothing or would make a loop. */
export function resolveTaskDrop(tasks: readonly Task[], dragId: string, over: Pick<TaskTreeRow, "task" | "expanded">, zone: TaskDropZone): TaskMove | null {
  if (taskSubtreeIds(tasks, dragId).has(over.task.id)) return null;
  // Just below an open parent is where its first subtask goes.
  if (zone === "inside" || (zone === "after" && over.expanded)) return dropUnlessSame(tasks, dragId, { parentId: over.task.id });
  const parentId = parentIn(tasks, over.task);
  if (zone === "before") return dropUnlessSame(tasks, dragId, { parentId, beforeId: over.task.id });
  const siblings = siblingsUnder(tasks, parentId, dragId);
  const next = siblings[siblings.findIndex((task) => task.id === over.task.id) + 1];
  return dropUnlessSame(tasks, dragId, { parentId, beforeId: next?.id ?? null });
}

function dropUnlessSame(tasks: readonly Task[], dragId: string, move: TaskMove): TaskMove | null {
  const task = tasks.find((candidate) => candidate.id === dragId);
  if (!task) return null;
  if (parentIn(tasks, task) !== move.parentId) return move;
  const order = siblingsUnder(tasks, move.parentId, "").map((sibling) => sibling.id);
  const nextId = order[order.indexOf(dragId) + 1] ?? null;
  const targetNext = move.beforeId === undefined ? order.find((id) => id !== dragId) ?? null : move.beforeId;
  return nextId === targetNext ? null : move;
}

/** One place up or down among the siblings on screen, so hidden ones are stepped over. */
export function stepTaskMove(tasks: readonly Task[], rows: readonly TaskTreeRow[], taskId: string, direction: -1 | 1): TaskMove | null {
  const row = rows.find((candidate) => candidate.task.id === taskId);
  if (!row) return null;
  const parentId = parentIn(tasks, row.task);
  const peers = rows.filter((candidate) => parentIn(tasks, candidate.task) === parentId);
  const target = peers[peers.indexOf(row) + direction];
  if (!target) return null;
  return resolveTaskDrop(tasks, taskId, { task: target.task, expanded: false }, direction < 0 ? "before" : "after");
}

/** The same change the server makes, applied at once so a dropped row does not jump back. */
export function applyTaskMove(tasks: readonly Task[], taskId: string, move: TaskMove): Task[] {
  const siblings = siblingsUnder(tasks, move.parentId, taskId).map((task) => task.id);
  const index = move.beforeId === undefined ? 0 : move.beforeId === null ? siblings.length : siblings.indexOf(move.beforeId);
  siblings.splice(index < 0 ? siblings.length : index, 0, taskId);
  const order = new Map(siblings.map((id, position) => [id, position]));
  return tasks.map((task) => {
    if (!order.has(task.id)) return task;
    return { ...task, order: order.get(task.id)!, ...(task.id === taskId ? { parentId: move.parentId ?? undefined } : {}) };
  });
}
