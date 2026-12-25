import type { Task } from "./api";

/** Deferred and muted tasks leave the main list for a collapsed Set aside section. */
export function isSetAsideTask(task: Pick<Task, "deferred" | "muted" | "status">): boolean {
  return task.status === "active" && (task.deferred || task.muted);
}
