import { toolFailure } from "../tool-results.js";
import type { AppContext } from "../app-context.js";
import { ensureTaskGroup } from "./helpers.js";
import { GROUP_COLORS, type GroupColor } from "../task-group-store.js";
import { notesLengthLabel, notesLengthRefusal, notesWriteRefusal, notesWriteTokenField, TASK_NOTES_MAX_LENGTH } from "../task-note-pages.js";
import {
  defineBridgeTool,
  registerBridgeToolDefinitions,
  type BridgeToolDefinition,
  type BridgeToolsMcpServer,
} from "../agent-tools-mcp/index.js";

type TaskGroupCreateArgs = { name: string; color?: string; notes?: string };
type TaskGroupDeleteArgs = { groupId: string };
type TaskGroupUpdateArgs = { groupId: string; name?: string; color?: string; notes?: string; notesWriteToken?: string };

function isGroupColor(value: string): value is GroupColor {
  return GROUP_COLORS.some((color) => color === value);
}

export interface RegisterTaskGroupToolsOptions {
  hiddenTools?: ReadonlySet<string>;
}

export function createTaskGroupToolDefinitions(ctx: AppContext): BridgeToolDefinition[] {
  return [
  defineBridgeTool("task_group_create", {
    description: "Create a new task group for organizing related tasks",
    parameters: { type: "object", properties: { name: { type: "string", description: "Group name (e.g., 'Frontend App', 'Backend API')" }, color: { type: "string", description: "Optional color: blue, purple, amber, rose, cyan, orange, slate" }, notes: { type: "string", description: `Optional markdown notes for the group, at most ${TASK_NOTES_MAX_LENGTH.toLocaleString("en-US")} characters` } }, required: ["name"] },
    handler: async (args: TaskGroupCreateArgs) => {
      const tooLong = args.notes === undefined ? undefined : notesLengthRefusal("", args.notes, "group");
      if (tooLong) return toolFailure(tooLong);
      // createGroup picks the next colour for an unknown one, as it does for none.
      const color = args.color !== undefined && isGroupColor(args.color) ? args.color : undefined;
      const group = ctx.taskGroupStore.createGroup(args.name, color);
      if (args.notes) ctx.taskGroupStore.updateGroup(group.id, { notes: args.notes });
      return { success: true, message: `Group "${group.name}" created`, groupId: group.id };
    },
  }),
  defineBridgeTool("task_group_list", {
    description: "List all task groups with their IDs, names, and notes",
    parameters: { type: "object", properties: {} },
    handler: async () => {
      return { groups: ctx.taskGroupStore.listGroups().map((g) => ({ id: g.id, name: g.name, color: g.color, notes: g.notes || undefined, ...notesWriteTokenField(g.notes) })) };
    },
  }),
  defineBridgeTool("task_group_delete", {
    description: "Delete a task group. Tasks in the group become ungrouped.",
    parameters: { type: "object", properties: { groupId: { type: "string", description: "The group ID to delete" } }, required: ["groupId"] },
    handler: async (args: TaskGroupDeleteArgs) => {
      try {
        const result = ctx.taskGroupStore.deleteGroup(args.groupId);
        if (!result.deleted && result.affectedTaskIds.length === 0) {
          return { success: true, message: "Group already absent; no changes were needed" };
        }
        if (!result.deleted) {
          return { success: true, message: `Group already absent, ${result.affectedTaskIds.length} stale task(s) ungrouped` };
        }
        return { success: true, message: `Group deleted, ${result.affectedTaskIds.length} task(s) ungrouped` };
      } catch (error) {
        return toolFailure(error instanceof Error ? error.message : String(error));
      }
    },
  }),
  defineBridgeTool("task_group_update", {
    description: "Update a task group's name, color, and/or notes. Only provided fields are changed.",
    parameters: { type: "object", properties: { groupId: { type: "string", description: "The group ID to update" }, name: { type: "string", description: "New group name" }, color: { type: "string", description: "New color: blue, purple, amber, rose, cyan, orange, slate" }, notes: { type: "string", description: `Replace current scope and constraints that apply across the group (markdown, at most ${TASK_NOTES_MAX_LENGTH.toLocaleString("en-US")} characters). Leave individual task status and run history out. Drop stale material without copying it to Docs.` }, notesWriteToken: { type: "string", description: "Required to replace long notes: the notesWriteToken from task_group_list or task_get_info." } }, required: ["groupId"] },
    handler: async (args: TaskGroupUpdateArgs) => {
      const group = ensureTaskGroup(ctx, args.groupId);
      if (!group.ok) return toolFailure(group.error);
      const refusal = args.notes === undefined ? undefined : notesWriteRefusal(group.value.notes, args.notesWriteToken);
      if (refusal) return toolFailure(refusal);
      const tooLong = args.notes === undefined ? undefined : notesLengthRefusal(group.value.notes, args.notes, "group");
      if (tooLong) return toolFailure(tooLong);
      const updates: { name?: string; color?: string; notes?: string } = {};
      if (args.name !== undefined) updates.name = args.name;
      if (args.color !== undefined) updates.color = args.color;
      if (args.notes !== undefined) updates.notes = args.notes;
      const updatedGroup = ctx.taskGroupStore.updateGroup(args.groupId, updates);
      const notesSize = args.notes === undefined ? "" : `. Notes are now ${notesLengthLabel(updatedGroup.notes)}${updatedGroup.notes.length > TASK_NOTES_MAX_LENGTH ? "; edits may only shorten them until they fit" : ""}`;
      return { success: true, message: `Group "${updatedGroup.name}" updated${notesSize}`, groupId: updatedGroup.id, ...notesWriteTokenField(updatedGroup.notes) };
    },
  }),
  ];
}

export function registerTaskGroupTools(
  server: BridgeToolsMcpServer,
  ctx: AppContext,
  options: RegisterTaskGroupToolsOptions = {},
): void {
  const definitions = createTaskGroupToolDefinitions(ctx)
    .filter((tool) => !options.hiddenTools?.has(tool.name));
  registerBridgeToolDefinitions(server, definitions);
}
