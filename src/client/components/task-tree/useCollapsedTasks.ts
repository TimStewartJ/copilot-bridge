import { useSyncExternalStore } from "react";

const STORAGE_KEY = "bridge-task-tree-collapsed";
const listeners = new Set<() => void>();
let current: ReadonlySet<string> | null = null;

function read(): ReadonlySet<string> {
  if (current) return current;
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    current = new Set(Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : []);
  } catch {
    current = new Set();
  }
  return current;
}

function write(next: ReadonlySet<string>): void {
  current = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...next]));
  } catch {
    // It still applies for this visit.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Folds or opens tasks in every tree on this device. */
export function setTasksCollapsed(ids: Iterable<string>, collapsed: boolean): void {
  const next = new Set(read());
  for (const id of ids) {
    if (collapsed) next.add(id);
    else next.delete(id);
  }
  if (next.size !== read().size) write(next);
}

/** Tasks folded on this device. */
export function useCollapsedTasks(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, read, read);
}
