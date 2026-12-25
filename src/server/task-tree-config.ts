import type { AppContext } from "./app-context.js";
import type { Task } from "./task-store.js";

type TreeConfigContext = {
  taskStore: Pick<AppContext["taskStore"], "listSubtreeIds">;
  sessionManager: Pick<AppContext["sessionManager"], "invalidateTaskSessionConfig">;
};

/** Whether an edit changed what the task's chats, and those under it, are told. */
export function inheritedTaskConfigChanged(before: Task, after: Task): boolean {
  return before.parentId !== after.parentId || (before.instructions ?? "") !== (after.instructions ?? "");
}

/** Refreshes the chats of these tasks, whose tags or instructions may be inherited. */
function invalidateTasks(ctx: TreeConfigContext, taskIds: readonly string[], reason: string): void {
  for (const taskId of taskIds) ctx.sessionManager.invalidateTaskSessionConfig(taskId, reason);
}

/** Refreshes the chats of a task and of everything under it. */
export function invalidateTaskSubtreeConfig(ctx: TreeConfigContext, taskId: string, reason: string): void {
  invalidateTasks(ctx, ctx.taskStore.listSubtreeIds(taskId), reason);
}

/** Call before deleting a task; the returned function refreshes what was under it. */
export function captureSubtasksForDeletion(ctx: TreeConfigContext, taskId: string): () => void {
  const subtaskIds = ctx.taskStore.listSubtreeIds(taskId).filter((id) => id !== taskId);
  return () => invalidateTasks(ctx, subtaskIds, "parent task deleted");
}
