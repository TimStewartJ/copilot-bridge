import { describe, expect, it, vi } from "vitest";
import type { AppContext } from "../app-context.js";
import { getBridgeToolDefinitions } from "../agent-tools-mcp/register.js";
import { toolFailure } from "../tool-results.js";
import { buildBridgeContextSections } from "../session-context-block.js";
import { createDocsToolDefinitions } from "../tools/docs-tools.js";
import { createTagToolDefinitions } from "../tools/tag-tools.js";
import { createTaskGroupToolDefinitions } from "../tools/task-group-tools.js";
import { createTaskToolDefinitions } from "../tools/task-tools.js";
import { createTestApp } from "./test-app.js";

const TAGGED_DOC_DESCRIPTION_ERROR = "Tagged docs must include a non-empty frontmatter description";

function getTool(ctx: AppContext, name: string) {
  const tool = [
    ...getBridgeToolDefinitions(ctx),
    ...createTaskToolDefinitions(ctx),
    ...createTaskGroupToolDefinitions(ctx),
    ...createTagToolDefinitions(ctx),
    ...createDocsToolDefinitions(ctx),
  ].find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`${name} tool not found`);
  return tool as any;
}

function actionCaller(ctx: AppContext) {
  const tools = new Map(getBridgeToolDefinitions(ctx).map(({ name, handler }) => [name, handler]));
  return (name: string, args: Record<string, unknown> = {}) => tools.get(name)!(args, {});
}

function createInvocation(toolName: string) {
  return {
    sessionId: "session-1",
    toolCallId: `tool-${toolName}`,
    toolName,
    arguments: {},
  };
}

describe("session manager failure results", () => {
  it("normalizes task and checklist not-found failures", async () => {
    const { ctx } = createTestApp();

    const taskLinkTool = getTool(ctx, "task_link_work_item");
    await expect(taskLinkTool.handler({ taskId: "missing-task", workItemId: "123" }, createInvocation("task_link_work_item")))
      .resolves.toEqual(toolFailure("Task missing-task not found"));

    const call = actionCaller(ctx);
    expect(await call("action_add", { taskId: "missing-task", text: "Ship it", extra: true }))
      .toEqual(toolFailure("Task missing-task not found"));
    expect(await call("action_add", { taskId: ctx.taskStore.createTask("Host").id, text: "Ship it", b: true, a: true })).toEqual(toolFailure("Unknown field(s): b, a"));
    for (const args of [{ text: "Ship it" }, { taskId: null, text: "Ship it" }]) {
      expect(await call("action_add", args)).toMatchObject({ resultType: "failure" });
    }
    expect(await call("action_list")).toEqual({ actions: [] });
    expect(await call("action_update", { actionId: "missing" })).toEqual(toolFailure("Checklist item missing not found"));
    expect(await call("action_update", { actionId: "missing", extra: true }))
      .toEqual(toolFailure("Checklist item missing not found"));
    expect(await call("action_remove", { actionId: "missing" })).toEqual(toolFailure("Checklist item missing not found"));
  });

  it("adds Actions to a task, and still lists, updates and removes ones without a task", async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2030-01-02T00:15:00Z") });
    onTestFinished(() => { vi.useRealTimers(); });
    const { ctx } = createTestApp();
    const call = actionCaller(ctx);
    const task = ctx.taskStore.createTask("Checklist host");
    const local = ctx.checklistStore.createChecklistItem(task.id, "Task-specific");
    const { id } = ctx.checklistStore.createChecklistItem(null, "Global", "2030-01-01");
    const action = { id, taskId: null, text: "Global", done: false, order: 0, createdAt: "2030-01-02T00:15:00.000Z", deadline: "2030-01-01" };
    for (const args of [{}, { taskId: null }]) {
      expect(await call("action_list", args)).toEqual({ actions: [action] });
    }
    const added = await call("action_add", { taskId: task.id, text: "Added", deadline: "2030-01-01" }) as { success: true; action: { id: string } };
    expect(added).toMatchObject({ success: true, action: { taskId: task.id, text: "Added", deadline: "2030-01-01" } });
    expect(await call("action_list", { taskId: task.id })).toEqual({ actions: [local, added.action] });
    expect(await call("action_update", { actionId: id, done: true, extra: true })).toEqual({
      success: true, action: { ...action, done: true, completedAt: action.createdAt },
    });
    expect(await call("action_update", { actionId: id, deadline: null })).toEqual({
      success: true, action: { id, taskId: null, text: "Global", done: true, order: 0, createdAt: action.createdAt, completedAt: action.createdAt },
    });
    expect(await call("action_remove", { actionId: id })).toEqual({ success: true });
    expect(await call("action_list")).toEqual({ actions: [] });
  });

  it("returns the same sourced Action on a keyed retry without creating a duplicate", async () => {
    const { ctx } = createTestApp();
    const call = actionCaller(ctx);
    const taskId = ctx.taskStore.createTask("Reports").id;
    const args = { taskId, text: "Send report", key: "report", sourceUrl: "https://example.com/report" };
    const first = await call("action_add", args) as { action: { id: string } };
    expect(first).toMatchObject({ success: true, action: { taskId, stableKey: args.key, sourceUrl: args.sourceUrl } });
    expect(await call("action_add", { ...args, text: "Retry" })).toEqual(first);
    expect(await call("action_list", { taskId })).toEqual({ actions: [first.action] });
    expect(await call("action_add", { ...args, taskId: ctx.taskStore.createTask("Other").id }))
      .toEqual(toolFailure("key belongs to an Action in a different task"));
    const actionId = first.action.id;
    expect(await call("action_update", { actionId, done: true })).toMatchObject({ success: true, action: { id: actionId, done: true } });
    expect(await call("action_update", { actionId, deadline: null })).toMatchObject({ success: true, action: { id: actionId, done: true } });
    expect(await call("action_remove", { actionId })).toEqual({ success: true });
    expect(await call("action_remove", { actionId })).toEqual(toolFailure(`Checklist item ${actionId} not found`));
  });

  it("task_group_delete uses the atomic store operation and reports failures", async () => {
    const { ctx } = createTestApp();
    const group = ctx.taskGroupStore.createGroup("Delete me");
    const task = ctx.taskStore.createTask("Grouped", group.id);
    const tag = ctx.tagStore!.createTag("group-tag");
    ctx.tagStore!.setEntityTags("task_group", group.id, [tag.id]);
    const deleteTool = getTool(ctx, "task_group_delete");

    await expect(deleteTool.handler({
      groupId: group.id,
    }, createInvocation("task_group_delete"))).resolves.toEqual({
      success: true,
      message: "Group deleted, 1 task(s) ungrouped",
    });
    expect(ctx.taskStore.getTask(task.id)?.groupId).toBeUndefined();
    expect(ctx.taskGroupStore.getGroup(group.id)).toBeUndefined();
    expect(ctx.tagStore!.getEntityTags("task_group", group.id)).toEqual([]);
    await expect(deleteTool.handler({
      groupId: group.id,
    }, createInvocation("task_group_delete"))).resolves.toEqual({
      success: true,
      message: "Group already absent; no changes were needed",
    });

    const preserved = ctx.taskGroupStore.createGroup("Preserved");
    vi.spyOn(ctx.taskGroupStore, "deleteGroup").mockImplementationOnce(() => {
      throw new Error("injected delete failure");
    });
    await expect(deleteTool.handler({
      groupId: preserved.id,
    }, createInvocation("task_group_delete"))).resolves.toEqual(
      toolFailure("injected delete failure"),
    );
    expect(ctx.taskGroupStore.getGroup(preserved.id)?.id).toBe(preserved.id);
  });

  it("normalizes docs path validation failures", async () => {
    const { ctx } = createTestApp();
    const docsReadTool = getTool(ctx, "docs_read");
    const docsDbQueryTool = getTool(ctx, "docs_db_query");

    await expect(docsReadTool.handler({ path: "../escape" }, createInvocation("docs_read")))
      .resolves.toEqual(toolFailure('Invalid page path: directory traversal ("..") is not allowed'));
    await expect(docsReadTool.handler({ path: "C:foo" }, createInvocation("docs_read")))
      .resolves.toMatchObject({
        resultType: "failure",
        error: expect.stringContaining("Invalid page path"),
      });
    await expect(docsDbQueryTool.handler({ folder: "C:foo" }, createInvocation("docs_db_query")))
      .resolves.toMatchObject({
        resultType: "failure",
        error: expect.stringContaining("Invalid folder"),
      });
  });

  it("does not turn a task update into an unrequested archive, below or above the note limit", async () => {
    const { ctx } = createTestApp();
    const call = (name: string, args: Record<string, unknown>) => getTool(ctx, name).handler(args, createInvocation(name));
    const path = "workshop/old-state";
    for (const count of [2, 600]) {
      const task = ctx.taskStore.createTask(`Workshop ${count}`);
      const old = `Room pending.\nNo deposit until approved.\n${"Test booking expired.\n".repeat(count)}`;
      ctx.taskStore.updateTask(task.id, { notes: old });
      const new_str = count === 2 ? "Room B booked.\n\nRoom pending." : "Room pending.\r\n\r\nRoom B booked.";
      expect(await call("task_update", { taskId: task.id, notesEdit: { old_str: "Room pending.", new_str } }))
        .toMatchObject({ resultType: "failure" });
      expect(ctx.taskStore.getTask(task.id)!.notes).toBe(old);
      expect(await call("docs_write", { path, content: old })).toMatchObject({ resultType: "failure" });
      expect(ctx.docsStore!.readPage(path)).toBeNull();
      const read = await call("task_get_info", { taskId: task.id, notesSource: "task" });
      const current = "Room B booked. No deposit until approved.";
      expect(await call("task_history_add", { taskId: task.id, text: "Chose room B for the workshop." })).toMatchObject({ success: true });
      expect(await call("task_update", { taskId: task.id, notes: current, notesWriteToken: read.notesWriteToken }))
        .toMatchObject({ success: true });
      const saved = ctx.taskStore.getTask(task.id)!;
      expect(saved.notes).toBe(current);
      expect(ctx.taskHistoryStore!.countEntries(task.id)).toBe(1);
      const nextChat = buildBridgeContextSections(ctx, saved).find((section) => section.name === "task_notes");
      expect(nextChat?.content).toContain(current);
    }
    const page = { path: "workshop/access", content: "Collect the key at reception." };
    expect(await call("docs_write", { ...page, referenceQuestion: "  " })).toMatchObject({ resultType: "failure" });
    expect(await call("docs_write", { ...page, referenceQuestion: "Where do workshop hosts collect the key?" })).toMatchObject({ success: true });
    expect(await call("docs_write", { ...page, content: "Call reception before collecting the key." })).toMatchObject({ success: true });
    expect(await call("docs_write", { path, content: "The May booking record.", userRequested: true })).toMatchObject({ success: true });
  });

  it("enforces tagged docs_write/docs_edit description requirements", async () => {
    // rejects tagged docs_write pages without a description
    {
    const { ctx } = createTestApp();
    const docsWriteTool = getTool(ctx, "docs_write");

    await expect(docsWriteTool.handler({
      path: "notes/tagged-without-description",
      userRequested: true,
      content: `---
title: Tagged page
tags:
  - deploy
---

    # Tagged page
`,
    }, createInvocation("docs_write")))
      .resolves.toEqual(toolFailure(TAGGED_DOC_DESCRIPTION_ERROR));
    }

    // allows tagged docs_write pages when a description is present
    {
    const { ctx } = createTestApp();
    const docsWriteTool = getTool(ctx, "docs_write");

    await expect(docsWriteTool.handler({
      path: "notes/tagged-with-description",
      userRequested: true,
      content: `---
title: Tagged page
description: Helpful summary
tags:
  - deploy
---

# Tagged page
`,
    }, createInvocation("docs_write")))
      .resolves.toMatchObject({ path: "notes/tagged-with-description", success: true });
    }

    // rejects docs_edit changes that leave a tagged page without a description
    {
    const { ctx } = createTestApp();
    const docsEditTool = getTool(ctx, "docs_edit");
    ctx.docsStore!.writePage("notes/tagged-edit-without-description", `---
title: Tagged page
description: Helpful summary
tags:
  - deploy
---

# Tagged page
`);

    await expect(docsEditTool.handler({
      path: "notes/tagged-edit-without-description",
      old_str: "description: Helpful summary",
      new_str: "description:   ",
    }, createInvocation("docs_edit")))
      .resolves.toEqual(toolFailure(TAGGED_DOC_DESCRIPTION_ERROR));
    }

    // allows docs_edit changes that preserve a tagged page description
    {
    const { ctx } = createTestApp();
    const docsEditTool = getTool(ctx, "docs_edit");
    ctx.docsStore!.writePage("notes/tagged-edit-with-description", `---
title: Tagged page
description: Helpful summary
tags:
  - deploy
---

Original body
`);

    await expect(docsEditTool.handler({
      path: "notes/tagged-edit-with-description",
      old_str: "Original body",
      new_str: "Updated body",
    }, createInvocation("docs_edit")))
      .resolves.toMatchObject({ path: "notes/tagged-edit-with-description", success: true });
    expect(ctx.docsStore!.readPage("notes/tagged-edit-with-description")?.body).toBe("Updated body");
    }
  });
  it("rejects docs_delete for database entries", async () => {
    const { ctx } = createTestApp();
    const docsDeleteTool = getTool(ctx, "docs_delete");
    ctx.docsStore!.writeSchema("incidents", { name: "Incidents", fields: [] });
    const entry = ctx.docsStore!.addDbEntry("incidents", { title: "Database entry" });

    await expect(docsDeleteTool.handler({ path: entry.path }, createInvocation("docs_delete")))
      .resolves.toEqual(toolFailure(`"${entry.path}" is a database entry. Use docs_db_delete with { folder, slug } to remove it.`));
  });

  it("supports docs snapshot tools and requires restore confirmation", async () => {
    const { ctx } = createTestApp();
    const createTool = getTool(ctx, "docs_snapshot_create");
    const listTool = getTool(ctx, "docs_snapshot_list");
    const restoreTool = getTool(ctx, "docs_snapshot_restore");
    ctx.docsStore!.writePage("notes/snapshotted", "# Snapshotted\n\nOriginal body");

    const created = await createTool.handler({ reason: "tool-test" }, createInvocation("docs_snapshot_create")) as any;
    expect(created).toMatchObject({
      success: true,
      created: true,
      snapshot: { reason: "tool-test" },
    });

    await expect(listTool.handler({}, createInvocation("docs_snapshot_list")))
      .resolves.toMatchObject({ snapshots: [expect.objectContaining({ id: created.snapshot.id })] });

    await expect(restoreTool.handler({ id: created.snapshot.id, confirm: false }, createInvocation("docs_snapshot_restore")))
      .resolves.toEqual(toolFailure("confirm: true is required to restore a docs snapshot"));

    ctx.docsStore!.writePage("notes/snapshotted", "# Snapshotted\n\nChanged body");
    const stalePage = ctx.docsStore!.writePage(
      "notes/stale-after-snapshot",
      "# Stale after snapshot\n\nstalesnapshotmarker",
    );
    ctx.docsIndex!.indexPage(stalePage);
    expect(ctx.docsIndex!.search("stalesnapshotmarker", 20, 0).results.map((result) => result.path))
      .toContain("notes/stale-after-snapshot");

    await expect(restoreTool.handler({ id: created.snapshot.id, confirm: true }, createInvocation("docs_snapshot_restore")))
      .resolves.toMatchObject({
        success: true,
        reindexed: true,
        restoredFrom: { id: created.snapshot.id },
        preRestoreSnapshotId: expect.any(String),
      });
    expect(ctx.docsStore!.readPage("notes/snapshotted")?.body).toContain("Original body");
    expect(ctx.docsIndex!.search("stalesnapshotmarker", 20, 0).results.map((result) => result.path))
      .not.toContain("notes/stale-after-snapshot");
  });

  it("surfaces unexpected docs tool errors as failure results", async () => {
    const { ctx } = createTestApp();
    const docsReadTool = getTool(ctx, "docs_read");
    vi.spyOn(ctx.docsStore!, "readPage").mockImplementationOnce(() => {
      throw new Error("disk failed");
    });

    await expect(docsReadTool.handler({ path: "notes/test" }, createInvocation("docs_read")))
      .resolves.toEqual(toolFailure("disk failed"));
  });
});
