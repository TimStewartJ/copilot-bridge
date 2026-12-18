import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SetSessionContextResponse, StartSessionResetResponse, Task, TaskGroup } from "../api";
import { queryKeys } from "../queryClient";
import { createDialogTestHarness, clickDialogButton, dialogButton } from "../test-dialog-harness";
import { findAllByTag, getReactProps, waitTick } from "../test-react-harness";

const apiMocks = vi.hoisted(() => ({
  setSessionContext: vi.fn(),
  startSessionReset: vi.fn(),
  forkSession: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    fetchTaskGroups: async () => [],
    setSessionContext: (...args: unknown[]) => apiMocks.setSessionContext(...args),
    startSessionReset: (...args: unknown[]) => apiMocks.startSessionReset(...args),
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

  it("queues compact or fresh summary resets asynchronously and closes the sheet", async () => {
    const compactResp: StartSessionResetResponse = {
      reused: false,
      job: {
        id: "reset-1",
        sourceSessionId: "sess-1",
        mode: "compact",
        carryForward: false,
        status: "queued",
        createdAt: "2026-10-15T12:00:00.000Z",
        updatedAt: "2026-10-15T12:00:00.000Z",
      },
    };
    const freshCarryResp: StartSessionResetResponse = {
      reused: false,
      job: {
        id: "reset-2",
        sourceSessionId: "sess-1",
        mode: "fresh",
        carryForward: true,
        status: "queued",
        createdAt: "2026-10-15T12:00:05.000Z",
        updatedAt: "2026-10-15T12:00:05.000Z",
      },
    };
    apiMocks.startSessionReset
      .mockResolvedValueOnce(compactResp)
      .mockResolvedValueOnce(freshCarryResp);
    const onResetStarted = vi.fn();
    const harness = await createDialogTestHarness();

    try {
      await harness.render(createElement(ContextLensControl, {
        sessionId: "sess-1",
        currentTaskId: "task-1",
        currentTaskTitle: "Budget review",
        tasks: SAMPLE_TASKS,
        onResetStarted,
      }));

      await clickDialogButton(harness, "Context: Budget review");
      await clickDialogButton(harness, "Compact in place");
      expect(apiMocks.startSessionReset).toHaveBeenNthCalledWith(1, "sess-1", { mode: "compact" });
      expect(onResetStarted).toHaveBeenNthCalledWith(1, compactResp);
      expect(() => findSheet(harness.dom.container)).toThrow();

      await clickDialogButton(harness, "Context: Budget review");
      await clickDialogButton(harness, "New chat with summary");
      expect(apiMocks.startSessionReset).toHaveBeenNthCalledWith(2, "sess-1", { mode: "fresh", carryForward: true });
      expect(onResetStarted).toHaveBeenNthCalledWith(2, freshCarryResp);
      expect(() => findSheet(harness.dom.container)).toThrow();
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
      expect(isDisabled(dialogButton(sheet, "New chat with summary"))).toBe(true);
      expect(isDisabled(dialogButton(sheet, "Fork into task…"))).toBe(true);
      expect(isDisabled(dialogButton(sheet, "Release checklist"))).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  it("supports keyboard auto-select, arrow navigation, Enter confirm, and IME guards in Context and Fork", async () => {
    const tasks: Task[] = [
      makeTask("t-1", "Budget review"),
      makeTask("t-2", "Bridge local deployment"),
      makeTask("t-3", "Release checklist"),
    ];
    apiMocks.setSessionContext.mockResolvedValue({
      sessionId: "sess-1",
      taskId: "t-2",
      taskTitle: "Bridge local deployment",
      promotedFromHelm: true,
      deferredReload: false,
    });
    apiMocks.forkSession.mockResolvedValue("sess-forked");
    const harness = await createDialogTestHarness();

    const press = async (input: unknown, key: string, extra: Record<string, unknown> = {}) => {
      const preventDefault = vi.fn();
      await harness.act(async () => {
        getReactProps(input)!.onKeyDown({ key, preventDefault, nativeEvent: { isComposing: false }, ...extra });
        await waitTick();
      });
      return preventDefault;
    };

    try {
      await harness.render(createElement(ContextLensControl, {
        sessionId: "sess-1",
        currentTaskId: null,
        tasks,
        unlinkedLabel: "Overview",
      }));

      await clickDialogButton(harness, "Context: Overview");
      const sheet = findSheet(harness.dom.container);
      const getInput = () => findAllByTag(sheet, "INPUT").find((node) => getReactProps(node)?.["aria-label"] === "Filter tasks");
      const filter = (value: string) => harness.act(async () => {
        getReactProps(getInput())!.onChange({ target: { value } });
        await waitTick();
      });

      // Empty Enter on the mixed Context sheet does not accidentally attach to the first task.
      await press(getInput(), "Enter");
      expect(apiMocks.setSessionContext).not.toHaveBeenCalled();

      // Multi-term search arms the top match; IME Enter is ignored, normal Enter attaches.
      await filter("bridge deploy");
      expect(dialogButton(sheet, "Bridge local deployment").getAttribute("aria-selected")).toBe("true");
      await press(getInput(), "Enter", { nativeEvent: { isComposing: true } });
      expect(apiMocks.setSessionContext).not.toHaveBeenCalled();
      const enterPrevented = await press(getInput(), "Enter");
      expect(enterPrevented).toHaveBeenCalledOnce();
      expect(apiMocks.setSessionContext).toHaveBeenCalledWith("sess-1", { taskId: "t-2" });

      // ArrowDown skips the disabled current task and Enter switches to the next selectable task.
      apiMocks.setSessionContext.mockClear();
      await harness.render(createElement(ContextLensControl, {
        sessionId: "sess-1",
        currentTaskId: "t-1",
        currentTaskTitle: "Budget review",
        tasks,
        unlinkedLabel: "Overview",
      }));
      await clickDialogButton(harness, "Context: Budget review");
      const sheet2 = findSheet(harness.dom.container);
      const input2 = () => findAllByTag(sheet2, "INPUT").find((node) => getReactProps(node)?.["aria-label"] === "Filter tasks");
      await press(input2(), "ArrowDown");
      expect(dialogButton(sheet2, "Bridge local deployment").getAttribute("aria-selected")).toBe("true");
      await press(input2(), "ArrowDown");
      expect(dialogButton(sheet2, "Release checklist").getAttribute("aria-selected")).toBe("true");
      await press(input2(), "Enter");
      expect(apiMocks.setSessionContext).toHaveBeenCalledWith("sess-1", { taskId: "t-3" });

      // Dedicated Fork picker arms the first task right away so Enter confirms immediately.
      await clickDialogButton(harness, "Context: Budget review");
      await clickDialogButton(harness, "Fork into task…");
      const forkSheet = findSheet(harness.dom.container);
      const forkInput = findAllByTag(forkSheet, "INPUT").find((node) => getReactProps(node)?.["aria-label"] === "Filter tasks");
      expect(dialogButton(forkSheet, "Budget review").getAttribute("aria-selected")).toBe("true");
      await press(forkInput, "Enter");
      expect(apiMocks.forkSession).toHaveBeenCalledWith("sess-1", { targetTaskId: "t-1" });
    } finally {
      await harness.cleanup();
    }
  });
});
