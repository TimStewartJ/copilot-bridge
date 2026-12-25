/** What the task tree needs to know about a task; both server and client tasks fit. */
export interface TaskTreeItem {
  id: string;
  parentId?: string | null;
  order: number;
  status: "active" | "archived";
}

export interface TaskTreeNode<T extends TaskTreeItem> {
  task: T;
  depth: number;
  children: TaskTreeNode<T>[];
}

/** Sibling order: the user's order, then active first, then id so ties never flicker. */
export function compareSiblings(a: TaskTreeItem, b: TaskTreeItem): number {
  return a.order - b.order
    || Number(a.status === "archived") - Number(b.status === "archived")
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Builds the forest. A missing parent or a cycle surfaces its tasks at the top level. */
export function buildTaskForest<T extends TaskTreeItem>(tasks: readonly T[]): TaskTreeNode<T>[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const childrenOf = new Map<string | null, T[]>();
  for (const task of tasks) {
    const parentId = task.parentId && byId.has(task.parentId) ? task.parentId : null;
    const siblings = childrenOf.get(parentId);
    if (siblings) siblings.push(task);
    else childrenOf.set(parentId, [task]);
  }
  for (const siblings of childrenOf.values()) siblings.sort(compareSiblings);
  const placed = new Set<string>();
  const place = (task: T, depth: number): TaskTreeNode<T> => {
    placed.add(task.id);
    const children = (childrenOf.get(task.id) ?? []).filter((child) => !placed.has(child.id));
    return { task, depth, children: children.map((child) => place(child, depth + 1)) };
  };
  const roots = (childrenOf.get(null) ?? []).map((task) => place(task, 0));
  for (const task of [...tasks].sort(compareSiblings)) if (!placed.has(task.id)) roots.push(place(task, 0));
  return roots;
}

/** Every node, parents before their children. */
export function flattenTaskForest<T extends TaskTreeItem>(forest: readonly TaskTreeNode<T>[]): TaskTreeNode<T>[] {
  return forest.flatMap((node) => [node, ...flattenTaskForest(node.children)]);
}

/** The task's ancestors, outermost first; stops at a missing parent or a cycle. */
export function taskAncestors<T extends TaskTreeItem>(byId: ReadonlyMap<string, T>, taskId: string): T[] {
  const path: T[] = [];
  const seen = new Set([taskId]);
  let parentId = byId.get(taskId)?.parentId;
  while (parentId && !seen.has(parentId)) {
    const parent = byId.get(parentId);
    if (!parent) break;
    seen.add(parentId);
    path.unshift(parent);
    parentId = parent.parentId;
  }
  return path;
}

/** The task and everything under it. */
export function taskSubtreeIds(tasks: readonly TaskTreeItem[], taskId: string): Set<string> {
  const childrenOf = new Map<string, string[]>();
  for (const task of tasks) {
    if (task.parentId) childrenOf.set(task.parentId, [...(childrenOf.get(task.parentId) ?? []), task.id]);
  }
  const ids = new Set([taskId]);
  // A Set visits members added while it is being iterated.
  for (const id of ids) for (const child of childrenOf.get(id) ?? []) ids.add(child);
  return ids;
}

export const TASK_PATH_SEPARATOR = " › ";

/** Where a task sits, for a line of text: "Trips › Chicago". Empty at the top level. */
export function formatTaskPath(ancestors: readonly { title: string }[]): string {
  return ancestors.map((task) => task.title).join(TASK_PATH_SEPARATOR);
}
