import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResetSessionResponse, SetSessionContextResponse, Task, TaskGroup } from "../api";
import { queryKeys } from "../queryClient";
import { createDialogTestHarness, clickDialogButton, dialogButton } from "../test-dialog-harness";
import { findAllByTag, getReactProps, waitTick } from "../test-react-harness";

const apiMocks = vi.hoisted(() => ({
  setSessionContext: vi.fn(),
  resetSession: vi.fn(),
  forkSession: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    fetchTaskGroups: async () => [],
    setSessionContext: (...args: unknown[]) => apiMocks.setSessionContext(...args),
    resetSession: (...args: unknown[]) => apiMocks.resetSession(...args),
    forkSession: (...args: unknown[]) => apiMocks.forkSession(...args),
  };
});

const { default: ContextLensControl } = await import("./ContextLensControl");

function makeTask(id: string, title: string, status: Task["status"] = "active"): Task {
  return {
    id,
    title,
    kind: "task",
    muted: false,
    deferred: false,
    status,
    notes: "",
    priority: 0,
    order: 0,
    createdAt: "2026-09-20T08:00:00.000Z",
    updatedAt: "2026-09-20T08:00:00.000Z",
    activeSessionIds: [],
    sessionCount: 0,
    archivedSessionCount: 0,
    sessionLinksRevision: "1",
    workItems: [],
    pullRequests: [],
  };
}

const SAMPLE_TASKS: Task[] = [
  makeTask("task-1", "Budget review"),
  makeTask("task-2", "Release checklist"),
  makeTask("task-3", "Archived sprint", "archived"),
];

function findSheet(root: any): any {
  const stack: any[] = [root];
  while (stack.length > 0) {
    const node = stack.shift();
    if (node?.getAttribute?.("role") === "dialog") return node;
    for (const child of node?.childNodes ?? []) stack.push(child);
  }
  throw new Error("Context sheet dialog not found");
}

function isDisabled(button: any): boolean {
  return Boolean(getReactProps(button)?.disabled || button.getAttribute?.("disabled") !== null);
}

describe("ContextLensControl", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("attaches an unlinked session to a task and switches or detaches a linked session", async () => {
    const contextResp: SetSessionContextResponse = {
      sessionId: "sess-1",
      taskId: "task-2",
      taskTitle: "Release checklist",
      promotedFromHelm: true,
      deferredReload: false,
    };
    const detachResp: SetSessionContextResponse = {
      sessionId: "sess-1",
      taskId: null,
      taskTitle: null,
      promotedFromHelm: false,
      deferredReload: false,
    };
    apiMocks.setSessionContext
      .mockResolvedValueOnce(contextResp)
      .mockResolvedValueOnce(detachResp);
    const onContextChanged = vi.fn();
    const harness = await createDialogTestHarness();

    try {
      await harness.render(createElement(ContextLensControl, {
        sessionId: "sess-1",
        currentTaskId: null,
        tasks: SAMPLE_TASKS,
        unlinkedLabel: "Overview",
        onContextChanged,
      }));

      expect(harness.dom.container.textContent).toContain("Overview");
      await clickDialogButton(harness, "Context: Overview");
      expect(harness.dom.container.textContent).not.toContain("Archived sprint");
      expect(harness.dom.container.textContent).not.toContain("Detach to Overview");

      await clickDialogButton(harness, "Release checklist");
      expect(apiMocks.setSessionContext).toHaveBeenCalledWith("sess-1", { taskId: "task-2" });
      expect(onContextChanged).toHaveBeenCalledWith(contextResp);

      await harness.render(createElement(ContextLensControl, {
        sessionId: "sess-1",
        currentTaskId: "task-2",
        currentTaskTitle: "Release checklist",
        tasks: SAMPLE_TASKS,
        unlinkedLabel: "Overview",
        onContextChanged,
      }));

      await clickDialogButton(harness, "Context: Release checklist");
      expect(isDisabled(dialogButton(findSheet(harness.dom.container), "Release checklist"))).toBe(true);
      await clickDialogButton(harness, "Detach to Overview");
      expect(apiMocks.setSessionContext).toHaveBeenLastCalledWith("sess-1", { taskId: null });
      expect(onContextChanged).toHaveBeenLastCalledWith(detachResp);
    } finally {
      await harness.cleanup();
    }
  });

  it("keeps task-list order and selection when filtering by group or title, even after a switch fails", async () => {
    const tasks: Task[] = [
      { ...makeTask("t-1", "Estimate"), groupId: "Work", order: 2 },
      { ...makeTask("t-2", "Paint"), groupId: "Home" },
      { ...makeTask("t-3", "Planning"), groupId: "Work", kind: "ongoing", order: 5 },
      makeTask("t-4", "Reading"),
      { ...makeTask("t-5", "Draft"), groupId: "Work", muted: true },
      { ...makeTask("t-6", "Renew"), groupId: "Work", deferred: true, nextTouchAt: "2000-01-01T00:00:00Z" },
    ];
    apiMocks.setSessionContext.mockRejectedValueOnce(new Error("Context switch failed"));
    const harness = await createDialogTestHarness();
    harness.queryClient.setQueryData<TaskGroup[]>(queryKeys.taskGroups, ["Work", "Home", "Empty"].map((name, i) => ({
      id: name, name, order: 2 - i, color: "blue", collapsed: true, notes: "", createdAt: "", updatedAt: "",
    })));

    try {
      await harness.render(createElement(ContextLensControl, { sessionId: "sess-1", currentTaskId: "t-1", tasks }));
      await clickDialogButton(harness, "Context: Estimate");
      const sheet = findSheet(harness.dom.container);
      const list = findAllByTag(sheet, "DIV").find((node) => node.getAttribute("aria-label") === "Tasks");
      const sections = () => findAllByTag(list, "SECTION").map((section) => [
        findAllByTag(section, "H3")[0].textContent,
        ...findAllByTag(section, "BUTTON").map((button) => button.textContent),
      ]);
      const filterInput = findAllByTag(sheet, "INPUT")
        .find((node) => getReactProps(node)?.["aria-label"] === "Filter tasks");
      const filter = (value: string) => harness.act(async () => {
        getReactProps(filterInput)!.onChange({ target: { value } });
        await waitTick();
      });
      const work = ["Work", "Planning", "Renew", "Estimate"];
      const aside = ["Set aside", "Draft"];
      expect(sections()).toEqual([work, ["Home", "Paint"], ["Ungrouped", "Reading"], aside]);
      await filter("work");
      expect(sections()).toEqual([work, aside]);
      expect(dialogButton(sheet, "Estimate").getAttribute("aria-current")).toBe("true");
      await filter("Renew");
      await clickDialogButton(harness, "Renew");
      expect(apiMocks.setSessionContext).toHaveBeenCalledWith("sess-1", { taskId: "t-6" });
      expect(sheet.textContent).toContain("Context switch failed");
      expect(sections()).toEqual([["Work", "Renew"]]);
    } finally {
      await harness.cleanup();
    }
  });

  it("forks into a chosen task and propagates pinInMultiview", async () => {
    apiMocks.forkSession.mockResolvedValueOnce("sess-forked");
    const onForked = vi.fn();
    const harness = await createDialogTestHarness();

    try {
      await harness.render(createElement(ContextLensControl, {
        sessionId: "sess-1",
        currentTaskId: "task-1",
        currentTaskTitle: "Budget review",
        tasks: SAMPLE_TASKS,
        unlinkedLabel: "Overview",
        pinForkInMultiview: true,
        onForked,
      }));

      await clickDialogButton(harness, "Context: Budget review");
      await clickDialogButton(harness, "Fork into task…");
      expect(isDisabled(dialogButton(findSheet(harness.dom.container), "Budget review"))).toBe(false);
      await clickDialogButton(harness, "Release checklist");

      expect(apiMocks.forkSession).toHaveBeenCalledWith("sess-1", {
        targetTaskId: "task-2",
        pinInMultiview: true,
      });
      expect(onForked).toHaveBeenCalledWith("sess-forked", "task-2");
    } finally {
      await harness.cleanup();
    }
  });

  it("runs compact reset and fresh reset with carryForward default true and toggled false", async () => {
    const compactResp: ResetSessionResponse = {
      mode: "compact",
      sessionId: "sess-1",
      messagesRemoved: 5,
    };
    const freshCarryResp: ResetSessionResponse = {
      mode: "fresh",
      previousSessionId: "sess-1",
      sessionId: "sess-fresh-1",
      taskId: "task-1",
      triggersRemainOnPrevious: true,
    };
    const freshCleanResp: ResetSessionResponse = {
      mode: "fresh",
      previousSessionId: "sess-1",
      sessionId: "sess-fresh-2",
      taskId: "task-1",
      triggersRemainOnPrevious: false,
    };
    apiMocks.resetSession
      .mockResolvedValueOnce(compactResp)
      .mockResolvedValueOnce(freshCarryResp)
      .mockResolvedValueOnce(freshCleanResp);
    const onReset = vi.fn();
    const harness = await createDialogTestHarness();

    try {
      await harness.render(createElement(ContextLensControl, {
        sessionId: "sess-1",
        currentTaskId: "task-1",
        currentTaskTitle: "Budget review",
        tasks: SAMPLE_TASKS,
        onReset,
      }));

      await clickDialogButton(harness, "Context: Budget review");
      await clickDialogButton(harness, "Compact in place");
      expect(apiMocks.resetSession).toHaveBeenNthCalledWith(1, "sess-1", { mode: "compact" });
      expect(onReset).toHaveBeenNthCalledWith(1, compactResp);

      await clickDialogButton(harness, "Context: Budget review");
      await clickDialogButton(harness, "Fresh window");
      expect(apiMocks.resetSession).toHaveBeenNthCalledWith(2, "sess-1", { mode: "fresh", carryForward: true });
      expect(onReset).toHaveBeenNthCalledWith(2, freshCarryResp);

      await clickDialogButton(harness, "Context: Budget review");
      const checkbox = findAllByTag(harness.dom.container, "INPUT")
        .find((node) => getReactProps(node)?.type === "checkbox");
      expect(getReactProps(checkbox)?.checked).toBe(true);
      await harness.act(async () => {
        getReactProps(checkbox)!.onChange({ target: { checked: false } });
        await waitTick();
      });
      await clickDialogButton(harness, "Fresh window");
      expect(apiMocks.resetSession).toHaveBeenNthCalledWith(3, "sess-1", { mode: "fresh", carryForward: false });
      expect(onReset).toHaveBeenNthCalledWith(3, freshCleanResp);
    } finally {
      await harness.cleanup();
    }
  });

  it("disables reset and fork actions while busy while keeping task switching available", async () => {
    const harness = await createDialogTestHarness();

    try {
      await harness.render(createElement(ContextLensControl, {
        sessionId: "sess-1",
        currentTaskId: "task-1",
        currentTaskTitle: "Budget review",
        tasks: SAMPLE_TASKS,
        busy: true,
      }));

      await clickDialogButton(harness, "Context: Budget review");
      const sheet = findSheet(harness.dom.container);
      expect(sheet.textContent).toContain("Wait for reply to finish");
      expect(isDisabled(dialogButton(sheet, "Compact in place"))).toBe(true);
      expect(isDisabled(dialogButton(sheet, "Fresh window"))).toBe(true);
      expect(isDisabled(dialogButton(sheet, "Fork into task…"))).toBe(true);
      expect(isDisabled(dialogButton(sheet, "Release checklist"))).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });
});
