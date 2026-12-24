import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Task,
  TaskPatch,
} from "./api";
import { useTaskSessionStorageQuery } from "./hooks/queries/useTaskSessionStorage";
import { useTagsQuery } from "./hooks/queries/useTags";
import { useTaskWorkspace } from "./hooks/useTaskWorkspace";
import TaskDashboard from "./components/TaskDashboard";
import TaskContextMenu from "./components/task-list/TaskContextMenu";
import { createReactDomHarness, findAllByTag, getReactProps } from "./test-react-harness";

const pullToRefreshMock = vi.hoisted(() => vi.fn(({ children }: { children: unknown }) => children));

vi.mock("./components/TaskMomentumHistory", () => ({ default: () => null, LatestMomentumChange: () => null }));

vi.mock("./hooks/queries/useTags", () => ({
  useTagsQuery: vi.fn(),
}));

vi.mock("./hooks/queries/useTaskSessionStorage", () => ({
  useTaskSessionStorageQuery: vi.fn(),
}));

vi.mock("./hooks/useTaskWorkspace", () => ({
  useTaskWorkspace: vi.fn(),
}));

vi.mock("./components/PullToRefresh", () => ({
  default: (props: { children: unknown }) => pullToRefreshMock(props),
}));

vi.mock("./components/SessionList", () => ({
  default: () => null,
}));

vi.mock("./components/shared/EmptyState", () => ({
  default: () => null,
}));

vi.mock("./components/NotesSheet", () => ({
  default: () => null,
}));

vi.mock("./components/TriggerDetailSheet", () => ({
  default: () => null,
}));

vi.mock("./components/TagPill", () => ({
  TagPillList: () => null,
}));

vi.mock("./components/TagPicker", () => ({
  default: () => null,
}));

vi.mock("./components/task-sections", () => ({
  WorkItemList: () => null,
  PullRequestList: () => null,
  TaskChecklistSection: () => null,
  TaskNotesSection: () => null,
  RelatedDocsSection: () => null,
  TriggerSection: () => null,
}));

const NOW = "2026-05-01T12:00:00.000Z";

function createTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    title: "Kind test",
    kind: "task",
    muted: false,
    deferred: false,
    status: "active",
    notes: "",
    priority: 0,
    order: 0,
    createdAt: NOW,
    updatedAt: NOW,
    activeSessionIds: [], sessionCount: 0, archivedSessionCount: 0, sessionLinksRevision: "rev-0",
    workItems: [],
    pullRequests: [],
    ...overrides,
  };
}

function createWorkspace(overrides: Record<string, unknown> = {}) {
  return {
    enrichedWIs: [],
    enrichedPRs: [],
    triggers: {
      triggers: [],
      reload: vi.fn(),
      saved: vi.fn(),
      act: vi.fn(),
    },
    triggerDetail: {
      openForCreate: vi.fn(),
      openSheet: vi.fn(),
      showSaved: vi.fn(),
      close: vi.fn(),
      switchToEdit: vi.fn(),
      switchToView: vi.fn(),
      isOpen: false,
      triggerId: null,
      mode: "view",
    },
    notes: {
      openToEdit: vi.fn(),
      openToView: vi.fn(),
      close: vi.fn(),
      notesSheetOpen: false,
      notesStartEdit: false,
    },
    checklistItems: [],
    createChecklistItemMutation: {
      mutateAsync: vi.fn(),
    },
    onChecklistItemUpdate: vi.fn(),
    onChecklistItemDelete: vi.fn(),
    newChecklistItemText: "",
    setNewChecklistItemText: vi.fn(),
    linkedSessions: [],
    taskOwnTags: [],
    taskGroup: undefined,
    inheritedTagIds: [],
    effectiveTags: [],
    relatedDocs: [],
    refresh: vi.fn(),
    ...overrides,
  };
}

function renderTaskDashboard(task: Task, workspaceOverrides: Record<string, unknown> = {}): string {
  vi.mocked(useTaskWorkspace).mockReturnValue(createWorkspace(workspaceOverrides) as any);
  return renderToStaticMarkup(createElement(MemoryRouter, null,
    createElement(TaskDashboard, {
      task,
      taskGroups: [],
      sessions: [],
      onNewSession: vi.fn(),
      onUpdateTask: vi.fn(),
    }),
  ));
}

function renderTaskContextMenu(task: Task): string {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: queryClient },
    createElement(TaskContextMenu, {
      task,
      position: { x: 32, y: 48 },
      taskGroups: [],
      sessionMap: new Map(),
      actions: { onUpdateTask: vi.fn() },
      onClose: vi.fn(),
    }),
  ));
}

beforeEach(() => {
  vi.mocked(useTagsQuery).mockReturnValue({ data: [] } as any);
  vi.mocked(useTaskSessionStorageQuery).mockReturnValue({ data: { taskId: "task-1", totalDiskSizeBytes: 0, sessions: [] } } as any);
  vi.mocked(useTaskWorkspace).mockReturnValue(createWorkspace() as any);
  pullToRefreshMock.mockClear();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("kind-aware task UI", () => {
  it("renames a task from Overview only after an explicit save", async () => {
    const task = createTask();
    const onUpdateTask = vi.fn(async (_taskId: string, updates: TaskPatch): Promise<Task> => ({
      ...task,
      title: updates.title ?? task.title,
    }));
    const harness = await createReactDomHarness();
    try {
      await harness.render(createElement(MemoryRouter, null, createElement(TaskDashboard, {
        task,
        taskGroups: [],
        sessions: [],
        onNewSession: vi.fn(),
        onUpdateTask,
      })));

      const editButton = findAllByTag(harness.dom.container, "BUTTON")
        .find((button) => getReactProps(button)?.["aria-label"] === "Edit title");
      if (!editButton) throw new Error("Edit title button was not rendered");

      await harness.act(async () => {
        getReactProps(editButton)?.onClick?.({ preventDefault: vi.fn(), stopPropagation: vi.fn() });
      });

      const input = findAllByTag(harness.dom.container, "INPUT")[0];
      if (!input) throw new Error("Task title input was not rendered");
      const label = findAllByTag(harness.dom.container, "LABEL").find((node) => node.textContent === "Task title");
      expect(getReactProps(label)?.htmlFor).toBe(input.getAttribute("id"));
      expect(getReactProps(label)?.className).not.toContain("sr-only");
      await harness.act(async () => {
        getReactProps(input)?.onChange?.({ target: { value: "Renamed task" } });
      });
      expect(onUpdateTask).not.toHaveBeenCalled();

      const form = findAllByTag(harness.dom.container, "FORM")[0];
      if (!form) throw new Error("Task title form was not rendered");
      await harness.act(async () => {
        getReactProps(form)?.onSubmit?.({ preventDefault: vi.fn() });
      });

      expect(onUpdateTask).toHaveBeenCalledExactlyOnceWith("task-1", { title: "Renamed task" });
      expect(findAllByTag(harness.dom.container, "FORM")).toHaveLength(0);
      expect(findAllByTag(harness.dom.container, "BUTTON").some(
        (button) => getReactProps(button)?.["aria-label"] === "Edit title",
      )).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  it("keeps a failed title draft available and lets the user cancel", async () => {
    const task = createTask();
    const onUpdateTask = vi.fn(async () => null);
    const harness = await createReactDomHarness();
    try {
      await harness.render(createElement(MemoryRouter, null, createElement(TaskDashboard, {
        task,
        taskGroups: [],
        sessions: [],
        onNewSession: vi.fn(),
        onUpdateTask,
      })));

      const editButton = findAllByTag(harness.dom.container, "BUTTON")
        .find((button) => getReactProps(button)?.["aria-label"] === "Edit title");
      if (!editButton) throw new Error("Edit title button was not rendered");
      await harness.act(async () => {
        getReactProps(editButton)?.onClick?.({ preventDefault: vi.fn(), stopPropagation: vi.fn() });
      });

      const input = findAllByTag(harness.dom.container, "INPUT")[0];
      if (!input) throw new Error("Task title input was not rendered");
      await harness.act(async () => {
        getReactProps(input)?.onChange?.({ target: { value: "Unsaved task" } });
      });
      const form = findAllByTag(harness.dom.container, "FORM")[0];
      if (!form) throw new Error("Task title form was not rendered");
      await harness.act(async () => {
        getReactProps(form)?.onSubmit?.({ preventDefault: vi.fn() });
      });

      expect(harness.dom.container.textContent).toContain("The title was not saved. Try again.");
      expect(getReactProps(findAllByTag(harness.dom.container, "INPUT")[0])?.value).toBe("Unsaved task");
      const cancel = findAllByTag(harness.dom.container, "BUTTON")
        .find((button) => button.textContent?.trim() === "Cancel");
      if (!cancel) throw new Error("Cancel button was not rendered");
      await harness.act(async () => {
        getReactProps(cancel)?.onClick?.({ preventDefault: vi.fn(), stopPropagation: vi.fn() });
      });

      expect(findAllByTag(harness.dom.container, "FORM")).toHaveLength(0);
      expect(onUpdateTask).toHaveBeenCalledExactlyOnceWith("task-1", { title: "Unsaved task" });
    } finally {
      await harness.cleanup();
    }
  });

  it("TaskContextMenu suppresses Mark done for ongoing items", () => {
    const html = renderTaskContextMenu(createTask({ kind: "ongoing" }));

    expect(html).not.toContain("Mark done");
    expect(html).not.toContain("Complete task");
    expect(html).toContain("Revisit tomorrow");
  });

  it("TaskDashboard explains ongoing items instead of showing close-candidate copy", () => {
    const html = renderTaskDashboard(createTask({ kind: "ongoing" }));

    expect(html).toContain("Ongoing work");
    expect(html).toContain("No fixed finish line.");
    expect(html).not.toContain("Candidate to close");
  });
});

describe("TaskDashboard unique overview", () => {
  it("uses the brief for read-only context instead of edit surfaces", () => {
    vi.mocked(useTaskSessionStorageQuery).mockReturnValue({
      data: { taskId: "task-1", totalDiskSizeBytes: 1_536, sessions: [] },
    } as any);
    const html = renderTaskDashboard(createTask({
      notes: "## Context\nShip the mobile cockpit split.",
      doneWhen: "Preview approved",
      nextAction: "Review dashboard",
      waitingOn: "Design feedback",
      cwd: "/repo",
      activeSessionIds: ["session-1"],
      workItems: [{ provider: "github", id: "123" }],
      pullRequests: [{ provider: "github", repoId: "repo", repoName: "bridge", prId: 42 }],
    }), {
      checklistLoaded: true,
      checklistItems: [
        { id: "c1", taskId: "task-1", text: "Open", done: false, order: 0, createdAt: NOW },
      ],
      triggers: {
        triggers: [
          { id: "trigger-1", taskId: "task-1", name: "Daily check", prompt: "Check", then: "new_chat", when: { kind: "cron", cron: "0 8 * * *", timezone: "UTC" }, whenLabel: "cron 0 8 * * * (UTC)", status: "active", runNow: false, runCount: 0, fireCount: 0, attempts: 0, createdAt: NOW, updatedAt: NOW, canRun: true, canPause: true, canResume: false, canCancel: true, canReactivate: false },
        ],
        reload: vi.fn(),
        saved: vi.fn(),
        act: vi.fn(),
      },
      relatedDocs: [{ path: "docs/task", title: "Task doc" }],
    });

    expect(html).toContain("Ship the mobile cockpit split.");
    expect(html).toContain("Preview approved");
    expect(html).toContain("Review dashboard");
    expect(html).toContain("Design feedback");
    expect(html).toContain("/repo");
    expect(html).toContain("Sessions");
    expect(html).toContain("Work items");
    expect(html).toContain("Triggers");
    expect(html).toContain("Storage");
    expect(html).toContain("1.5 KB");
    expect(html).not.toContain("Set revisit date");
    expect(html).not.toContain("Add a wait");
    expect(html).not.toContain("Add notes");
  });

  it("shows readiness blockers without rendering a completion action", () => {
    const html = renderTaskDashboard(createTask(), {
      checklistLoaded: true,
      checklistItems: [
        { id: "c1", taskId: "task-1", text: "Open", done: false, order: 0, createdAt: NOW },
        { id: "c2", taskId: "task-1", text: "Done", done: true, order: 1, createdAt: NOW, completedAt: NOW },
      ],
    });

    expect(html).toContain("Not ready");
    expect(html).toContain("Open checklist");
    expect(html).toContain("1 checklist item remains");
    expect(html).toContain("Blocking");
    expect(html).not.toContain("Complete task");
  });

  it("shows waiting as context, not an inferred blocker or completion gate", () => {
    const html = renderTaskDashboard(createTask({
      doneWhen: "Preview approved",
      waitingOn: "Design feedback",
    }), {
      checklistLoaded: true,
    });

    expect(html).not.toContain("Not ready");
    expect(html).not.toContain("Explicit blocker");
    expect(html).toContain("Waiting for");
    expect(html).toContain("Design feedback");
    expect(html).toContain("Completion checks clear");
    expect(html).toContain("No open checklist, session or PR checks.");
    expect(html).toMatch(/Waiting for<\/div><span[^>]*>Context<\/span>/);
  });

  it("refreshes the workspace, session storage and parent when the overview is refreshed", async () => {
    const workspaceRefresh = vi.fn(async () => {});
    const storageRefetch = vi.fn(async () => {});
    const parentRefresh = vi.fn(async () => {});
    vi.mocked(useTaskWorkspace).mockReturnValue(createWorkspace({
      refresh: workspaceRefresh,
    }) as any);
    vi.mocked(useTaskSessionStorageQuery).mockReturnValue({
      data: undefined,
      isLoading: true,
      refetch: storageRefetch,
    } as any);

    renderToStaticMarkup(createElement(MemoryRouter, null,
      createElement(TaskDashboard, {
        task: createTask({ sessionCount: 1 }),
        taskGroups: [],
        sessions: [],
        onNewSession: vi.fn(),
        onUpdateTask: vi.fn(),
        onRefresh: parentRefresh,
      }),
    ));

    const pullToRefreshProps = pullToRefreshMock.mock.calls.at(-1)?.[0] as { onRefresh?: () => Promise<void> } | undefined;
    await pullToRefreshProps?.onRefresh?.();

    expect(workspaceRefresh).toHaveBeenCalledOnce();
    expect(storageRefetch).toHaveBeenCalledOnce();
    expect(parentRefresh).toHaveBeenCalledOnce();
  });
});
