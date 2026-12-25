import { dirname, join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { ok, err, type Result } from "../tool-results.js";
import { resolveBridgeControlRoot } from "../control-root.js";
import type { AppContext } from "../app-context.js";
import type { Task } from "../task-store.js";
import type { ChecklistStore } from "../checklist-store.js";
import type { TagStore } from "../tag-store.js";

export const BRIDGE_TOOLS_REPO_ROOT = resolveBridgeControlRoot(
  join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."),
);

const SHORT_TASK_ID = /^([0-9a-f]{8})(?:-|$)/;

/** Finds a task by its ID or, when one task alone starts with them, the ID's first 8 characters. */
export function ensureTask(ctx: AppContext, taskId: string): Result<Task> {
  const task = ctx.taskStore.getTask(taskId);
  if (task) return ok(task);
  const shortId = SHORT_TASK_ID.exec(String(taskId).trim().toLowerCase())?.[1];
  const matches = shortId ? ctx.taskStore.findTaskIdsByShortId(shortId) : [];
  if (matches.length > 1) {
    const choices = matches.map((id) => `${id} (${ctx.taskStore.getTask(id)?.title ?? "untitled"})`).join(", ");
    return err(`Task ${taskId} is ambiguous: ${choices}. Pass the full task ID.`);
  }
  const match = matches.length === 1 ? ctx.taskStore.getTask(matches[0]) : undefined;
  return match ? ok(match) : err(`Task ${taskId} not found`);
}

/** The parent an agent named, by full or short ID; null or blank is the top level. */
export function resolveParentId(ctx: AppContext, parentId: unknown): Result<string | null> {
  if (parentId === null || (typeof parentId === "string" && !parentId.trim())) return ok(null);
  if (typeof parentId !== "string") return err("parentId must be a string or null");
  const parent = ensureTask(ctx, parentId.trim());
  return parent.ok ? ok(parent.value.id) : parent;
}

export function ensureTagStore(ctx: AppContext): Result<TagStore> {
  return ctx.tagStore ? ok(ctx.tagStore) : err("Tags not available");
}

export function ensureTag(ctx: AppContext, tagId: string): Result<NonNullable<ReturnType<TagStore["getTag"]>>> {
  const tagStore = ensureTagStore(ctx);
  if (!tagStore.ok) return tagStore;
  const tag = tagStore.value.getTag(tagId);
  return tag ? ok(tag) : err(`Tag ${tagId} not found`);
}

export function ensureChecklistItem(ctx: AppContext, checklistItemId: string): Result<NonNullable<ReturnType<ChecklistStore["getChecklistItem"]>>> {
  const checklistItem = ctx.checklistStore.getChecklistItem(checklistItemId);
  return checklistItem ? ok(checklistItem) : err(`Checklist item ${checklistItemId} not found`);
}

export function getAttachmentApiBasePath(ctx: AppContext): string {
  const explicitBasePath = ctx.apiBasePath?.trim();
  if (explicitBasePath) {
    return explicitBasePath;
  }
  if (ctx.isStaging) {
    const stagingRootName = ctx.runtimePaths?.dataDir
      ? basename(dirname(ctx.runtimePaths.dataDir))
      : basename(BRIDGE_TOOLS_REPO_ROOT);
    return `/staging/${stagingRootName}/api`;
  }
  return "/api";
}
