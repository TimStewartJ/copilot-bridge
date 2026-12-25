import { InvalidTaskUpdateError, normalizeOptionalText, normalizeOptionalTimestamp } from "../task-store.js";
import { bridgeToolResult, toolFailure } from "../tool-results.js";
import {
  resolvePullRequestLink,
  resolvePullRequestUnlink,
  resolveWorkItemLink,
  resolveWorkItemUnlink,
} from "../task-link-identity.js";
import type { AppContext } from "../app-context.js";
import type { Task, TaskStore } from "../task-store.js";
import { toolEditActor, type TaskEditActor } from "../task-edit-telemetry.js";
import type { ProvidersConfig } from "../providers/types.js";
import type { TagStore } from "../tag-store.js";
import { describeMomentumStamp, type MomentumFieldStamp } from "../../shared/momentum-age.js";
import { applyNotesEdit, notesContinuationRefusal, notesLengthLabel, notesLengthRefusal, notesWriteRefusal, notesWriteTokenField, readTaskNotesPage, TASK_NOTES_MAX_LENGTH } from "../task-note-pages.js";
import { inheritedTaskConfigChanged, invalidateTaskSubtreeConfig } from "../task-tree-config.js";
import { ensureTagStore, ensureTask, resolveParentId } from "./helpers.js";
import {
  InvalidTaskHistoryEntryError,
  MAX_TASK_HISTORY_LIST_LIMIT,
  MAX_TASK_HISTORY_TEXT_LENGTH,
} from "../task-history-store.js";
import {
  defineBridgeTool,
  registerBridgeToolDefinitions,
  type BridgeToolDefinition,
  type BridgeToolInvocation,
  type BridgeToolsMcpServer,
} from "../agent-tools-mcp/index.js";

function providersConfig(ctx: AppContext): ProvidersConfig | undefined {
  return ctx.settingsStore.getSettings().providers;
}

function hasOwn(args: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(args, key);
}

function normalizeFollowUpMode(value: unknown): "set" | "keep" | "clear" | undefined {
  return value === "set" || value === "keep" || value === "clear" ? value : undefined;
}

function isTaskMomentumAlreadyCurrent(
  task: Task,
  target: { nextAction?: string; waitingOn?: string; nextTouchAt?: string; deferred: boolean },
): boolean {
  return (task.nextAction ?? undefined) === target.nextAction
    && (task.waitingOn ?? undefined) === target.waitingOn
    && (task.nextTouchAt ?? undefined) === target.nextTouchAt
    && task.deferred === target.deferred;
}

type TaskUpdate = Parameters<TaskStore["updateTask"]>[1];

const TASK_INFO_SESSION_ID_PREVIEW_LIMIT = 10;

function agentTaskChangeActor(ctx: AppContext, invocation: BridgeToolInvocation): TaskEditActor {
  const meta = invocation.sessionId ? ctx.sessionMetaStore?.getMeta(invocation.sessionId) : undefined;
  return {
    ...toolEditActor(invocation),
    ...(meta?.scheduleId ? { scheduleId: meta.scheduleId } : {}),
    ...(meta?.scheduleName ? { scheduleName: meta.scheduleName } : {}),
  };
}

function compactTaskInfoSessionIds(sessionIds: readonly string[]): {
  sessionIds: string[];
  sessionCount: number;
  omittedSessionCount: number;
} {
  const preview = sessionIds.slice(-TASK_INFO_SESSION_ID_PREVIEW_LIMIT);
  return {
    sessionIds: preview,
    sessionCount: sessionIds.length,
    omittedSessionCount: Math.max(0, sessionIds.length - preview.length),
  };
}

export interface RegisterTaskToolsOptions {
  hiddenTools?: ReadonlySet<string>;
}

type LinkProviderName = "ado" | "github" | "linear";
type TaskWorkItemArgs = { taskId: string; workItemId: string | number; provider?: LinkProviderName };
type TaskPullRequestArgs = { taskId: string; repoName?: string; repoId?: string; prId: number; provider?: LinkProviderName };
type TaskUpdateArgs = {
  taskId: string;
  title?: string;
  kind?: "task" | "ongoing";
  muted?: boolean;
  priority?: number;
  instructions?: string;
  notes?: string;
  notesEdit?: { old_str: string; new_str: string };
  notesWriteToken?: string;
  cwd?: string;
  parentId?: string | null;
  doneWhen?: string | null;
  playbook?: string | null;
  tags?: string[];
  // Not in the schema, which still lets them through; the handler refuses them.
  status?: unknown;
  completionAction?: unknown;
};
type TaskUpdateMomentumArgs = {
  taskId: string;
  nextAction?: string | null;
  waitingOn?: string | null;
  deferred?: boolean;
  followUp: { mode: "set" | "keep" | "clear"; nextTouchAt?: string };
};
type TaskGetInfoArgs = { taskId: string; notesSource?: "task"; offset?: number; revision?: string };
type TaskHistoryAddArgs = { taskId: string; text: string };
type TaskHistoryListArgs = { taskId: string; limit?: number; before?: number; query?: string };
type TaskCreateArgs = { title: string; kind?: "task" | "ongoing"; tags?: string[]; parentId?: string | null };

export function createTaskToolDefinitions(ctx: AppContext): BridgeToolDefinition[] {
  return [
  defineBridgeTool("task_link_work_item", {
    description: "Link a work item to a task by its ID",
    parameters: { type: "object", properties: { taskId: { type: "string", description: "The task ID" }, workItemId: { type: ["string", "number"], description: "The work item ID. GitHub accepts \"owner/repo#123\" or an issue/PR URL." }, provider: { type: "string", enum: ["ado", "github", "linear"], description: "The provider (ado, github, or linear for Linear). Inferred from the reference or the configured provider when omitted." } }, required: ["taskId", "workItemId"] },
    handler: async (args: TaskWorkItemArgs) => {
      const task = ensureTask(ctx, args.taskId);
      if (!task.ok) return toolFailure(task.error);
      const link = resolveWorkItemLink({ ...args, providers: providersConfig(ctx) });
      if (!link.ok) return toolFailure(link.error);
      ctx.taskStore.linkWorkItem(task.value.id, link.value.workItemId, link.value.provider);
      return { success: true, message: `Work item ${link.value.workItemId} (${link.value.provider}) linked to task` };
    },
  }),
  defineBridgeTool("task_unlink_work_item", {
    description: "Remove a work item from a task",
    parameters: { type: "object", properties: { taskId: { type: "string", description: "The task ID" }, workItemId: { type: ["string", "number"], description: "The work item ID. GitHub accepts \"owner/repo#123\" or an issue/PR URL." }, provider: { type: "string", enum: ["ado", "github", "linear"], description: "The provider (ado, github, or linear for Linear). Omit to unlink the work item from every provider." } }, required: ["taskId", "workItemId"] },
    handler: async (args: TaskWorkItemArgs) => {
      const task = ensureTask(ctx, args.taskId);
      if (!task.ok) return toolFailure(task.error);
      const unlink = resolveWorkItemUnlink(args);
      if (!unlink.ok) return toolFailure(unlink.error);
      const result = ctx.taskStore.unlinkWorkItem(task.value.id, unlink.value.workItemId, unlink.value.provider);
      if (!result.removed) {
        return toolFailure(`Work item ${unlink.value.workItemId} is not linked to this task`);
      }
      return { success: true, message: `Work item ${unlink.value.workItemId} unlinked from task` };
    },
  }),
  defineBridgeTool("task_link_pr", {
    description: "Link a PR to a task.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        repoName: { type: "string", description: "Display name; GitHub: owner/repo, repo URL or repo." },
        repoId: { type: "string", description: "Azure DevOps requires the repository.id GUID; GitHub infers it from repoName." },
        prId: { type: "integer", minimum: 1 },
        provider: { type: "string", enum: ["ado", "github", "linear"], description: "Omit to infer from repo reference or settings." },
      },
      required: ["taskId", "prId"],
    },
    handler: async (args: TaskPullRequestArgs) => {
      const task = ensureTask(ctx, args.taskId);
      if (!task.ok) return toolFailure(task.error);
      const link = resolvePullRequestLink({ ...args, providers: providersConfig(ctx) });
      if (!link.ok) return toolFailure(link.error);
      ctx.taskStore.linkPR(task.value.id, link.value);
      return { success: true, message: `PR #${link.value.prId} from ${link.value.repoName ?? link.value.repoId} linked to task` };
    },
  }),
  defineBridgeTool("task_unlink_pr", {
    description: "Unlink a PR from a task.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        repoName: { type: "string", description: "Display name; GitHub: owner/repo, repo URL or repo." },
        repoId: { type: "string", description: "Azure DevOps requires the repository.id GUID; GitHub infers it from repoName." },
        prId: { type: "integer", minimum: 1 },
        provider: { type: "string", enum: ["ado", "github", "linear"], description: "Omit to unlink across providers." },
      },
      required: ["taskId", "prId"],
    },
    handler: async (args: TaskPullRequestArgs) => {
      const task = ensureTask(ctx, args.taskId);
      if (!task.ok) return toolFailure(task.error);
      const unlink = resolvePullRequestUnlink({ ...args, providers: providersConfig(ctx) });
      if (!unlink.ok) return toolFailure(unlink.error);
      ctx.taskStore.unlinkPR(task.value.id, unlink.value.repoIds, unlink.value.prId, unlink.value.provider);
      return { success: true, message: `PR #${unlink.value.prId} from ${args.repoName ?? args.repoId} unlinked from task` };
    },
  }),
  defineBridgeTool("task_update", {
    description:
      "Change only supplied fields. Completion and archival are UI-only. Keep current constraints, decisions and open questions in notes, " +
      "standing rules in instructions, and the next step in task_update_momentum. Record consequential events once in task_history_add; routine checks stay in chat.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        title: { type: "string", description: "Rename only if the title no longer fits the whole-task goal. Keep it short. Never rename per turn, for a step/status/outcome, just to reword, or as a delegated sub-agent. Renames go in history." },
        kind: { type: "string", enum: ["task", "ongoing"] },
        muted: { type: "boolean", description: "Mute in-app attention and unread indicators." },
        priority: { type: "integer" },
        instructions: { type: "string", description: "Replace standing rules for every task chat (short Markdown)." },
        notes: { type: "string", description: `Replace current state only when handoff facts change. Cap ${TASK_NOTES_MAX_LENGTH.toLocaleString("en-US")} characters, not a target. Drop stale/duplicate facts; don't archive them in Docs.` },
        notesEdit: {
          type: "object",
          description: "Instead of notes: replace one stale passage; empty new_str deletes it. Same cap. Never append or prepend progress logs.",
          properties: {
            old_str: { type: "string", description: "Exact text, occurring once." },
            new_str: { type: "string" },
          },
          required: ["old_str", "new_str"],
        },
        notesWriteToken: { type: "string", description: "Required to replace long notes; take from task_get_info's last page or your last task_update." },
        cwd: { type: "string", description: "Task working directory." },
        parentId: { anyOf: [{ type: "string" }, { type: "null" }], description: "Parent task ID; null or empty for the top level." },
        doneWhen: { anyOf: [{ type: "string" }, { type: "null" }], description: "Definition of done; null clears." },
        playbook: { anyOf: [{ type: "string" }, { type: "null" }], description: "Default skill for task chats unless overridden. Pin on request or if the work clearly fits one playbook. Null clears." },
        tags: { type: "array", items: { type: "string" }, description: "Replace tag names; creates missing tags." },
      },
      required: ["taskId"],
    },
    handler: async (args: TaskUpdateArgs, invocation) => {
      if (args.status !== undefined || args.completionAction !== undefined) {
        return toolFailure("Task completion and archival are controlled by the UI.");
      }
      const updates: TaskUpdate = {};
      if (args.title !== undefined) updates.title = args.title;
      if (args.kind !== undefined) updates.kind = args.kind;
      if (args.muted !== undefined) {
        if (typeof args.muted !== "boolean") return toolFailure("muted must be a boolean");
        updates.muted = args.muted;
      }
      if (args.priority !== undefined) updates.priority = args.priority;
      if (args.notes !== undefined) updates.notes = args.notes;
      if (args.instructions !== undefined) updates.instructions = args.instructions;
      if (args.cwd !== undefined) updates.cwd = args.cwd;
      if (args.parentId !== undefined) {
        const parent = resolveParentId(ctx, args.parentId);
        if (!parent.ok) return toolFailure(parent.error);
        updates.parentId = parent.value;
      }
      if (args.doneWhen !== undefined) updates.doneWhen = args.doneWhen;
      if (args.playbook !== undefined) {
        if (args.playbook !== null && args.playbook !== "" && !ctx.skillCatalog?.findPlaybook(args.playbook)) {
          return toolFailure(`"${args.playbook}" is not an installed playbook`);
        }
        updates.playbook = args.playbook;
      }
      const hasTags = Array.isArray(args.tags);
      if (args.notes !== undefined && args.notesEdit !== undefined) return toolFailure("Pass notes or notesEdit, not both.");
      if (Object.keys(updates).length === 0 && !hasTags && args.notesEdit === undefined) return toolFailure("No fields to update. Provide at least one of: title, kind, muted, priority, instructions, notes, notesEdit, cwd, parentId, doneWhen, playbook, tags");
      const task = ensureTask(ctx, args.taskId);
      if (!task.ok) return toolFailure(task.error);
      const refusal = args.notes === undefined ? undefined : notesWriteRefusal(task.value.notes, args.notesWriteToken);
      if (refusal) return toolFailure(refusal);
      if (args.notesEdit !== undefined) {
        const edited = applyNotesEdit(task.value.notes, args.notesEdit.old_str, args.notesEdit.new_str);
        if ("error" in edited) return toolFailure(edited.error);
        updates.notes = edited.notes;
      }
      if (typeof updates.notes === "string") {
        const tooLong = notesLengthRefusal(task.value.notes, updates.notes);
        if (tooLong) return toolFailure(tooLong);
      }
      let tagStore: TagStore | undefined;
      if (hasTags) {
        const tagStoreResult = ensureTagStore(ctx);
        if (!tagStoreResult.ok) return toolFailure(tagStoreResult.error);
        tagStore = tagStoreResult.value;
      }
      let updatedTask = task.value;
      if (Object.keys(updates).length > 0) {
        try {
          updatedTask = ctx.taskStore.updateTask(task.value.id, updates, agentTaskChangeActor(ctx, invocation));
        } catch (error) {
          if (error instanceof InvalidTaskUpdateError) return toolFailure(error.message);
          throw error;
        }
      }
      // Instructions are part of the system prompt, which cached chats only rebuild on resume.
      if (inheritedTaskConfigChanged(task.value, updatedTask)) {
        invalidateTaskSubtreeConfig(ctx, task.value.id, "task instructions or parent changed");
      }
      if (Array.isArray(args.tags) && tagStore) {
        const tagIds = args.tags.map((name: string) => {
          const existing = tagStore.getTagByName(name);
          if (existing) return existing.id;
          return tagStore.createTag(name).id;
        });
        const previousTagIds = new Set(tagStore.getEntityTags("task", task.value.id).map((tag) => tag.id));
        tagStore.setEntityTags("task", task.value.id, tagIds, toolEditActor(invocation));
        if (previousTagIds.size !== tagIds.length || tagIds.some((id) => !previousTagIds.has(id))) {
          invalidateTaskSubtreeConfig(ctx, task.value.id, "task tags changed");
        }
      }
      const fields = [...Object.keys(updates), ...(hasTags ? ["tags"] : [])].join(", ");
      const notesSize = updates.notes === undefined ? "" : `. Notes are now ${notesLengthLabel(updatedTask.notes)}${updatedTask.notes.length > TASK_NOTES_MAX_LENGTH ? "; edits may only shorten them until they fit" : ""}.`;
      return { success: true, message: `Task updated (${fields})${notesSize}`, kind: updatedTask.kind, ...notesWriteTokenField(updatedTask.notes) };
    },
  }),
  defineBridgeTool("task_update_momentum", {
    description:
      "Optional handoff state. Call when stopping or changing direction, not after each step. Leave run details in the reply. " +
      "Changes record their session and schedule for the user. Always choose followUp. Only change deferred at the user's explicit request; other edits do not resume it.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        nextAction: { anyOf: [{ type: "string" }, { type: "null" }], description: "One sentence for the user naming the next action, not a queue, plan, results, log or saved state. Leave empty if none; null clears." },
        waitingOn: { anyOf: [{ type: "string" }, { type: "null" }], description: "Only a pending outside person/system, never your own next check or past action/result. Null clears if none; other work can continue." },
        deferred: { type: "boolean", description: "True moves it from Home/task working lists to Set aside without archiving or muting; false resumes. Schedules, sessions and defer jobs keep running. Due revisits, questions or stalls still show in Needs you; replies and checklist deadlines stay visible." },
        followUp: {
          type: "object",
          description: "Set, keep or clear the revisit, not a deadline, alert, run or auto-resume. Deferred tasks may have no revisit.",
          properties: {
            mode: { type: "string", enum: ["set", "keep", "clear"], description: "keep requires nextAction, waitingOn or deferred." },
            nextTouchAt: { type: "string", description: "ISO timestamp with timezone; required for set, forbidden otherwise." },
          },
          required: ["mode"],
        },
      },
      required: ["taskId", "followUp"],
      allOf: [
        {
          if: {
            properties: {
              followUp: { properties: { mode: { const: "set" } }, required: ["mode"] },
            },
            required: ["followUp"],
          },
          then: { properties: { followUp: { required: ["nextTouchAt"] } } },
        },
        {
          if: {
            properties: {
              followUp: { properties: { mode: { const: "keep" } }, required: ["mode"] },
            },
            required: ["followUp"],
          },
          then: {
            properties: { followUp: { not: { required: ["nextTouchAt"] } } },
            anyOf: [{ required: ["nextAction"] }, { required: ["waitingOn"] }, { required: ["deferred"] }],
          },
        },
        {
          if: {
            properties: {
              followUp: { properties: { mode: { const: "clear" } }, required: ["mode"] },
            },
            required: ["followUp"],
          },
          then: { properties: { followUp: { not: { required: ["nextTouchAt"] } } } },
        },
      ],
    },
    handler: async (args: TaskUpdateMomentumArgs, invocation) => {
      const followUp = args.followUp;
      if (!followUp || typeof followUp !== "object" || Array.isArray(followUp)) {
        return toolFailure("followUp is required and must include mode: set, keep, or clear");
      }

      const mode = normalizeFollowUpMode(followUp.mode);
      if (!mode) return toolFailure("followUp.mode must be one of: set, keep, clear");

      const hasNextActionUpdate = hasOwn(args, "nextAction");
      const hasWaitingOnUpdate = hasOwn(args, "waitingOn");
      const hasDeferredUpdate = hasOwn(args, "deferred");
      const hasNextTouchAtInput = hasOwn(followUp, "nextTouchAt");
      if (mode === "keep" && !hasNextActionUpdate && !hasWaitingOnUpdate && !hasDeferredUpdate) {
        return toolFailure("followUp.mode 'keep' must be paired with nextAction, waitingOn or deferred. Use mode 'set' or 'clear' to update only the revisit date.");
      }
      if (hasDeferredUpdate && typeof args.deferred !== "boolean") return toolFailure("deferred must be a boolean");
      if (mode === "set" && !hasNextTouchAtInput) {
        return toolFailure("followUp.nextTouchAt is required when followUp.mode is 'set'");
      }
      if (mode !== "set" && hasNextTouchAtInput) {
        return toolFailure("followUp.nextTouchAt is only allowed when followUp.mode is 'set'");
      }

      const task = ensureTask(ctx, args.taskId);
      if (!task.ok) return toolFailure(task.error);
      if (task.value.status !== "active") {
        return toolFailure("task_update_momentum can only be used on active tasks");
      }

      let targetNextAction = task.value.nextAction ?? undefined;
      let targetWaitingOn = task.value.waitingOn ?? undefined;
      let targetNextTouchAt = task.value.nextTouchAt ?? undefined;
      try {
        if (hasNextActionUpdate) targetNextAction = normalizeOptionalText(args.nextAction);
        if (hasWaitingOnUpdate) targetWaitingOn = normalizeOptionalText(args.waitingOn);
        if (mode === "set") targetNextTouchAt = normalizeOptionalTimestamp(followUp.nextTouchAt, { strict: true });
        if (mode === "clear") targetNextTouchAt = undefined;
      } catch (error) {
        if (error instanceof InvalidTaskUpdateError) return toolFailure(error.message);
        throw error;
      }

      if (isTaskMomentumAlreadyCurrent(task.value, {
        nextAction: targetNextAction,
        waitingOn: targetWaitingOn,
        nextTouchAt: targetNextTouchAt,
        deferred: hasDeferredUpdate && typeof args.deferred === "boolean" ? args.deferred : task.value.deferred,
      })) {
        return bridgeToolResult({
          success: true,
          changed: false,
          terminal: true,
          toolNextAction: "respond",
          retryable: false,
          summary: "Task momentum is already current; no changes were applied. No further task momentum call is needed.",
          message: "Task momentum is already current; no changes were applied.",
          nextAction: task.value.nextAction ?? null,
          waitingOn: task.value.waitingOn ?? null,
          nextTouchAt: task.value.nextTouchAt ?? null,
          deferred: task.value.deferred,
          kind: task.value.kind,
        });
      }

      const updates: TaskUpdate = {};
      if (hasNextActionUpdate) updates.nextAction = args.nextAction;
      if (hasWaitingOnUpdate) updates.waitingOn = args.waitingOn;
      if (hasDeferredUpdate) updates.deferred = args.deferred;
      if (mode === "set") updates.nextTouchAt = followUp.nextTouchAt;
      if (mode === "clear") updates.nextTouchAt = null;

      let updatedTask = task.value;
      try {
        updatedTask = ctx.taskStore.updateTask(task.value.id, updates, agentTaskChangeActor(ctx, invocation));
      } catch (error) {
        if (error instanceof InvalidTaskUpdateError) return toolFailure(error.message);
        throw error;
      }

      const fields = [
        ...(hasNextActionUpdate ? ["nextAction"] : []),
        ...(hasWaitingOnUpdate ? ["waitingOn"] : []),
        ...(hasDeferredUpdate ? ["deferred"] : []),
        ...(mode === "set" || mode === "clear" ? ["nextTouchAt"] : ["nextTouchAt kept"]),
      ].join(", ");
      return {
        success: true,
        changed: true,
        message: `Task momentum updated (${fields})`,
        nextAction: updatedTask.nextAction ?? null,
        waitingOn: updatedTask.waitingOn ?? null,
        nextTouchAt: updatedTask.nextTouchAt ?? null,
        deferred: updatedTask.deferred,
        kind: updatedTask.kind,
      };
    },
  }),
  defineBridgeTool("task_get_info", {
    description: "Read task details, path, subtasks, instructions, notes, links, checklist, nextAction/waitingOn stamps (who/when) and history count. Entries: task_history_list.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Exact ID from task_list or chat context; never guess." },
        notesSource: { type: "string", enum: ["task"], description: "Page only the notes." },
        offset: { type: "integer", minimum: 0, description: "nextOffset from excerpt or page." },
        revision: { type: "string", description: "Required with offset: revision from that nextOffset. If notes changed, restart without offset." },
      },
      required: ["taskId"],
      if: { required: ["offset"] },
      then: { required: ["notesSource", "revision"] },
    },
    handler: async (args: TaskGetInfoArgs) => {
      const task = ensureTask(ctx, args.taskId);
      if (!task.ok) return toolFailure(task.error);
      if (args.notesSource) {
        const notes = task.value.notes;
        const refusal = notesContinuationRefusal(notes, args.offset ?? 0, args.revision);
        if (refusal) return toolFailure(refusal);
        return {
          taskId: task.value.id, notesSource: args.notesSource,
          ...readTaskNotesPage(notes, args.offset ?? 0),
        };
      }
      const tags = (ctx.tagStore?.getEntityTags("task", task.value.id) ?? [])
        .map(({ id, name, color }) => ({ id, name, color }));
      const checklistItems = ctx.checklistStore.listChecklistItems(task.value.id);
      const stamps = ctx.taskStore.getMomentumFieldStamps(task.value.id);
      const now = Date.now();
      const stampView = (stamp: MomentumFieldStamp | null) => stamp ? {
        at: stamp.at, summary: describeMomentumStamp(stamp, now), source: stamp.source,
        ...(stamp.sessionId ? { sessionId: stamp.sessionId } : {}), ...(stamp.scheduleName ? { scheduleName: stamp.scheduleName } : {}),
      } : { at: null, summary: describeMomentumStamp(null, now) };
      return {
        ...task.value,
        ...(task.value.nextAction ? { nextActionSet: stampView(stamps.nextAction) } : {}),
        ...(task.value.waitingOn ? { waitingOnSet: stampView(stamps.waitingOn) } : {}),
        ...notesWriteTokenField(task.value.notes),
        ...compactTaskInfoSessionIds(task.value.sessionIds),
        path: ctx.taskStore.listAncestors(task.value.id).map(({ id, title }) => ({ id, title })),
        subtasks: ctx.taskStore.listChildren(task.value.id).map(({ id, title, status }) => ({ id, title, status })),
        tags,
        checklistItems: checklistItems.map((t) => ({ id: t.id, text: t.text, done: t.done, deadline: t.deadline ?? null })),
        historyCount: ctx.taskHistoryStore?.countEntries(task.value.id) ?? 0,
      };
    },
  }),
  defineBridgeTool("task_history_add", {
    description: "Log one self-contained entry per event (work, decision, check, lesson) with commit/link/date as applicable. Chats see a few latest one-liners; task_history_list reads the rest in order.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        text: { type: "string", description: `Plain words, max ${MAX_TASK_HISTORY_TEXT_LENGTH} characters.` },
      },
      required: ["taskId", "text"],
    },
    handler: async (args: TaskHistoryAddArgs, invocation) => {
      const task = ensureTask(ctx, args.taskId);
      if (!task.ok) return toolFailure(task.error);
      if (!ctx.taskHistoryStore) return toolFailure("Task history is not available");
      try {
        const entry = ctx.taskHistoryStore.addEntry(task.value.id, args.text, agentTaskChangeActor(ctx, invocation));
        ctx.globalBus.emit({ type: "task:changed", taskId: task.value.id });
        return { success: true, id: entry.id, at: entry.at };
      } catch (error) {
        if (error instanceof InvalidTaskHistoryEntryError) return toolFailure(error.message);
        throw error;
      }
    },
  }),
  defineBridgeTool("task_history_list", {
    description: "Read past work, decisions and checks, newest first.",
    parameters: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: MAX_TASK_HISTORY_LIST_LIMIT, description: "Default 20." },
        before: { type: "integer", minimum: 1, description: "Page back from this entry ID." },
        query: { type: "string", description: "Case-insensitive phrase match." },
      },
      required: ["taskId"],
    },
    handler: async (args: TaskHistoryListArgs) => {
      const task = ensureTask(ctx, args.taskId);
      if (!task.ok) return toolFailure(task.error);
      if (!ctx.taskHistoryStore) return toolFailure("Task history is not available");
      const limit = args.limit === undefined ? 20 : Number(args.limit);
      if (!Number.isInteger(limit) || limit < 1) return toolFailure("limit must be a positive integer");
      const before = args.before === undefined ? undefined : Number(args.before);
      if (before !== undefined && (!Number.isInteger(before) || before < 1)) return toolFailure("before must be a positive integer");
      const query = typeof args.query === "string" ? args.query : undefined;
      return {
        entries: ctx.taskHistoryStore.listEntries(task.value.id, { limit, ...(before ? { before } : {}), ...(query ? { query } : {}) })
          .map(({ id, at, source, sessionId, scheduleId, scheduleName, text }) => ({
            id, at, source,
            ...(sessionId ? { sessionId } : {}),
            ...(scheduleId ? { scheduleId } : {}),
            ...(scheduleName ? { scheduleName } : {}),
            text,
          })),
        total: ctx.taskHistoryStore.countEntries(task.value.id),
      };
    },
  }),
  defineBridgeTool("task_list", {
    description: "List all tasks with their IDs, titles, kinds, muted and deferred states, statuses, and parent IDs. Tasks can nest.",
    parameters: { type: "object", properties: {} },
    handler: async () => {
      return { tasks: ctx.taskStore.listTasks().map((t) => ({ id: t.id, title: t.title, kind: t.kind, muted: t.muted, deferred: t.deferred, status: t.status, parentId: t.parentId })) };
    },
  }),
  defineBridgeTool("task_create", {
    description: "Create a new task",
    parameters: { type: "object", properties: { title: { type: "string", description: "The task title" }, kind: { type: "string", enum: ["task", "ongoing"], description: "Task kind. Defaults to task." }, tags: { type: "array", items: { type: "string" }, description: "Tag names to set on this task. Creates tags if they don't exist." }, parentId: { anyOf: [{ type: "string" }, { type: "null" }], description: "Parent task ID; null or empty for the top level." } }, required: ["title"] },
    handler: async (args: TaskCreateArgs) => {
      let tagStore: TagStore | undefined;
      if (Array.isArray(args.tags) && args.tags.length > 0) {
        const tagStoreResult = ensureTagStore(ctx);
        if (!tagStoreResult.ok) return toolFailure(tagStoreResult.error);
        tagStore = tagStoreResult.value;
      }
      const parent = resolveParentId(ctx, args.parentId ?? null);
      if (!parent.ok) return toolFailure(parent.error);
      let task;
      try {
        task = ctx.taskStore.createTask(args.title, parent.value, args.kind);
      } catch (error) {
        if (error instanceof InvalidTaskUpdateError) return toolFailure(error.message);
        throw error;
      }
      if (Array.isArray(args.tags) && args.tags.length > 0 && tagStore) {
        const tagIds = args.tags.map((name: string) => {
          const existing = tagStore.getTagByName(name);
          if (existing) return existing.id;
          return tagStore.createTag(name).id;
        });
        tagStore.setEntityTags("task", task.id, tagIds);
      }
      return { success: true, message: `Task "${task.title}" created`, taskId: task.id, kind: task.kind };
    },
  }),
  ];
}

export function registerTaskTools(
  server: BridgeToolsMcpServer,
  ctx: AppContext,
  options: RegisterTaskToolsOptions = {},
): void {
  const definitions = createTaskToolDefinitions(ctx)
    .filter((tool) => !options.hiddenTools?.has(tool.name));
  registerBridgeToolDefinitions(server, definitions);
}
