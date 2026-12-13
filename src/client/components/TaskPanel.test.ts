import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import type { Task, Session } from "../api";
import type { TaskOverviewRow } from "../../shared/task-overview";
import { createTaskActivity } from "../../test-support/task-attention";
import { advanceTimersByTimeAct, createReactDomHarness, findAllByTag, getReactProps } from "../test-react-harness";

const useTaskWorkspaceMock = vi.hoisted(() => vi.fn());
const useSessionWorkspaceQueryMock = vi.hoisted(() => vi.fn());
const sessionListMock = vi.hoisted(() => vi.fn((_props: unknown) => null));
const pullToRefreshMock = vi.hoisted(() => vi.fn(({ children }: { children: unknown }) => children));
const taskPanelSummaryRowMock = vi.hoisted(() => vi.fn((_props: unknown) => null));
const taskNotesSectionMock = vi.hoisted(() => vi.fn((_props: unknown) => null));
const fetchTaskGitStatusMock = vi.hoisted(() => vi.fn());
const patchTaskMock = vi.hoisted(() => vi.fn());
const unlinkResourceMock = vi.hoisted(() => vi.fn());
const setSessionContextMock = vi.hoisted(() => vi.fn());
const taskOverviewMock = vi.hoisted(() => vi.fn(() => ({
  data: undefined as { tasks: TaskOverviewRow[] } | undefined,
  isError: false,
})));
vi.mock("../hooks/queries/useTaskOverview", () => ({
  useTaskOverviewQuery: () => taskOverviewMock(),
}));
const queryClientMock = vi.hoisted(() => ({
  fetchQuery: vi.fn(),
  invalidateQueries: vi.fn(),
  resetQueries: vi.fn(),
}));

vi.mock("@tanstack/react-query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-query")>();
  return {
    ...actual,
    useQueryClient: () => queryClientMock,
  };
});

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    fetchTaskGitStatus: fetchTaskGitStatusMock,
    patchTask: patchTaskMock,
    unlinkResource: unlinkResourceMock,
    setSessionContext: setSessionContextMock,
  };
});

vi.mock("./TaskMomentumHistory", () => ({ default: () => null, LatestMomentumChange: () => null }));
const datesSettledMock = vi.hoisted(() => ({ value: true }));
vi.mock("../calendar/TaskDatesSection", () => ({
  default: () => null,
  useTaskDatesQuery: () => ({ settled: datesSettledMock.value }),
}));
vi.mock("./TaskPageSection", () => ({
  default: () => null,
  RemoveTaskPageItem: () => null,
  TaskPageSlot: () => null,
  useTaskPageQuery: () => ({ isPending: false, data: null }),
}));

vi.mock("../hooks/queries/useTaskStarters", () => ({
  useTaskStartersQuery: () => ({ isPending: false }),
  useTaskStartersActions: () => ({}),
}));
const taskHistoryMock = vi.hoisted(() => vi.fn((_taskId: string, _limit?: number, _enabled?: boolean) => ({
  data: undefined as undefined | { entries: Array<{ id: number; taskId: string; at: string; source: "agent" | "user" | "system"; text: string }>; total: number },
})));
vi.mock("./TaskHistorySheet", () => ({
  default: () => null,
  describeHistoryActor: (entry: { source: string }) => (entry.source === "user" ? "You" : "Agent"),
  useTaskHistory: (taskId: string, limit?: number, enabled?: boolean) => taskHistoryMock(taskId, limit, enabled),
}));

const taskArchivedSessionsQueryMock = vi.hoisted(() => vi.fn((_taskId: string | undefined, _enabled: boolean) => ({
  data: undefined as { pages: Array<{ sessions: Session[]; total: number; offset: number }> } | undefined,
  isSuccess: false,
  isPending: true,
  isError: false,
  isFetchNextPageError: false,
  isFetchingNextPage: false,
  hasNextPage: false,
  fetchNextPage: vi.fn(),
  refetch: vi.fn(),
})));

const agentSetupExpandedMock = vi.hoisted(() => ({ value: true }));
vi.mock("../task-panel-disclosure-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../task-panel-disclosure-state")>();
  return {
    ...actual,
    getTaskPanelAgentSetupExpanded: () => agentSetupExpandedMock.value,
    setTaskPanelAgentSetupExpanded: (expanded: boolean) => { agentSetupExpandedMock.value = expanded; },
  };
});

vi.mock("../hooks/queries/useTaskArchivedSessions", () => ({
  useTaskArchivedSessionsQuery: (taskId: string | undefined, enabled: boolean) => taskArchivedSessionsQueryMock(taskId, enabled),
}));

vi.mock("../hooks/queries/useTags", () => ({
  useTagsQuery: () => ({ data: [] }),
}));

vi.mock("../hooks/useTaskWorkspace", () => ({
  useTaskWorkspace: (...args: unknown[]) => useTaskWorkspaceMock(...args),
}));

vi.mock("../hooks/queries/useSessionWorkspace", () => ({
  useSessionWorkspaceQuery: (...args: unknown[]) => useSessionWorkspaceQueryMock(...args),
}));

vi.mock("./SessionList", () => ({
  default: (props: unknown) => sessionListMock(props),
}));

vi.mock("./PullToRefresh", () => ({
  default: (props: { children: unknown }) => pullToRefreshMock(props),
}));

vi.mock("./TaskPanelSummaryRow", () => ({
  default: (props: unknown) => taskPanelSummaryRowMock(props),
}));

vi.mock("./TriggerDetailSheet", () => ({
  default: () => null,
}));

vi.mock("./TaskPlaybookRow", () => ({
  default: () => null,
}));

vi.mock("./NotesSheet", () => ({
  default: () => null,
}));

vi.mock("./TaskGitStatusSummary", () => ({
  default: () => null,
}));

vi.mock("./WorkspaceDetailsSheet", () => ({
  default: () => null,
}));

vi.mock("./TagPicker", () => ({
  default: () => null,
}));

vi.mock("./DocPreviewSheet", () => ({
  default: () => null,
}));

vi.mock("./task-sections", () => ({
  WorkItemList: () => null,
  PullRequestList: () => null,
  TaskChecklistSection: () => null,
  TaskNotesSection: (props: unknown) => taskNotesSectionMock(props),
  RelatedDocsSection: () => null,
  TriggerSection: () => null,
}));

function createTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    title: "Workspace task",
    kind: "task",
    muted: false,
    deferred: false,
    status: "active",
    notes: "",
    priority: 0,
    order: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    activeSessionIds: [], sessionCount: 0, archivedSessionCount: 0, sessionLinksRevision: "rev-0",
    workItems: [],
    pullRequests: [],
    tags: [],
    ...overrides,
  };
}

function createSession(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: "session-1",
    modifiedTime: "2026-01-01T00:00:00.000Z",
    lastVisibleActivityAt: "2026-01-01T00:00:00.000Z",
    archived: false,
    runState: "idle",
    triggerSummary: { count: 0, runningCount: 0, nextRunAt: null },
    ...overrides,
  };
}

function createWorkspace(overrides: Record<string, unknown> = {}) {
  return {
    enrichedWIs: [],
    enrichedPRs: [],
    reloadEnriched: async () => {},
    triggers: {
      triggers: [],
      settled: true,
      reload: async () => {},
      saved: () => {},
      act: async () => {},
    },
    triggerDetail: {
      isOpen: false,
      triggerId: null,
      mode: "view",
      openForCreate: () => {},
      openSheet: () => {},
      showSaved: () => {},
      close: () => {},
      switchToEdit: () => {},
      switchToView: () => {},
    },
    notes: {
      openToView: () => {},
      openToEdit: () => {},
      notesSheetOpen: false,
      notesStartEdit: false,
      close: () => {},
    },
    instructionsSheet: {
      openToView: () => {},
      openToEdit: () => {},
      notesSheetOpen: false,
      notesStartEdit: false,
      close: () => {},
    },
    historySheet: {
      openToView: () => {},
      openToEdit: () => {},
      notesSheetOpen: false,
      notesStartEdit: false,
      close: () => {},
    },
    taskGitStatus: null,
    checklistItems: [],
    checklistItemsReady: true,
    checklistLoaded: true,
    createChecklistItemMutation: {
      mutateAsync: async () => {},
    },
    onChecklistItemUpdate: () => {},
    onChecklistItemDelete: () => {},
    newChecklistItemText: "",
    setNewChecklistItemText: () => {},
    linkedSessions: [],
    taskOwnTags: [],
    inheritedTagIds: new Set(),
    effectiveTags: [],
    relatedDocs: [],
    relatedDocsSettled: true,
    refresh: async () => {},
    ...overrides,
  };
}

beforeEach(() => {
  taskPanelSummaryRowMock.mockClear();
  taskNotesSectionMock.mockClear();
  queryClientMock.fetchQuery.mockReset();
  queryClientMock.fetchQuery.mockResolvedValue(null);
  queryClientMock.invalidateQueries.mockReset();
  queryClientMock.invalidateQueries.mockResolvedValue(undefined);
  fetchTaskGitStatusMock.mockReset();
  fetchTaskGitStatusMock.mockResolvedValue(null);
  patchTaskMock.mockReset();
  patchTaskMock.mockResolvedValue(null);
  taskOverviewMock.mockReturnValue({ isError: false, data: { tasks: [{
    id: "task-1", title: "Workspace task", kind: "task", muted: false, deferred: false, order: 0,
    state: "no_next_step", reasons: [], staleWait: false, idleDays: 0, busyCount: 0, stalledCount: 0,
    inputCount: 0, automationCount: 0, activity: createTaskActivity(),
  }] } });
});

async function renderTaskPanelHtml(task: Task, workspaceOverrides: Record<string, unknown> = {}) {
  useTaskWorkspaceMock.mockReturnValue(createWorkspace(workspaceOverrides));
  useSessionWorkspaceQueryMock.mockReturnValue({ data: undefined });
  const { default: TaskPanel } = await import("./TaskPanel");
  return renderToStaticMarkup(createElement(
    MemoryRouter,
    null,
    createElement(TaskPanel, {
      task,
      taskGroups: [],
      sessions: [],
      activeSessionId: null,
      onSelectSession: () => {},
      onNewSession: () => {},
      onUpdateTask: async () => null,
    }),
  ));
}

describe("TaskPanel", () => {
  it("marks review and explicit input in the header but keeps routine continuation as plain context", async () => {
    const data = taskOverviewMock().data!;
    const undated = await renderTaskPanelHtml(createTask());
    expect(undated).toContain("Needs a look");
    expect(undated).not.toContain("Time to revisit");
    taskOverviewMock.mockReturnValue({ isError: false, data: { tasks: [{
      ...data.tasks[0], activity: createTaskActivity({ taskTriggerCount: 1 }),
    }] } });
    const scheduled = await renderTaskPanelHtml(createTask());
    expect(scheduled).toContain("Automation scheduled");
    expect(scheduled).not.toContain("Needs a look");
    expect(scheduled).not.toContain('data-status="working"');
    taskOverviewMock.mockReturnValue({ isError: false, data: { tasks: [{ ...data.tasks[0], inputCount: 1 }] } });
    const input = await renderTaskPanelHtml(createTask());
    expect(input).toContain("Needs you");
    expect(input).toContain('data-status="needs-input"');
  });

  it("changes a read reply into Needs a look when no continuation remains", async () => {
    useTaskWorkspaceMock.mockReturnValue(createWorkspace());
    useSessionWorkspaceQueryMock.mockReturnValue({ data: undefined });
    const { default: TaskPanel } = await import("./TaskPanel");
    const harness = await createReactDomHarness();
    const sessions = [createSession()];
    const task = createTask({ activeSessionIds: ["session-1"], sessionCount: 1 });
    let unread = true;
    const panel = () => createElement(MemoryRouter, null, createElement(TaskPanel, {
      task, taskGroups: [], sessions, activeSessionId: null,
      isUnread: () => unread, readStateReady: true,
      onSelectSession: vi.fn(), onNewSession: vi.fn(), onUpdateTask: async () => null,
    }));
    try {
      await harness.render(panel());
      expect(harness.dom.container.textContent).toContain("New replies");
      unread = false;
      await harness.render(panel());
      expect(harness.dom.container.textContent).toContain("Needs a look");
      expect(harness.dom.container.textContent).not.toContain("New replies");
    } finally {
      await harness.cleanup();
    }
  });

  it("shows no notice or unknown badge for a shared source gap", async () => {
    const data = taskOverviewMock().data!;
    taskOverviewMock.mockReturnValue({ isError: false, data: { tasks: [{
      ...data.tasks[0], activity: createTaskActivity({
        known: false, sessionIndexKnown: false,
        unavailable: { scope: "source", reason: "Preview conversations are isolated." },
      }),
    }] } });
    const html = await renderTaskPanelHtml(createTask());
    expect(html).not.toContain("Activity data");
    expect(html).not.toContain("Preview conversations are isolated.");
    expect(html).not.toContain('data-status="unknown"');
    expect(html).not.toContain("Needs a look</span>");
  });

  it("opens Overview from the title and keeps task-kind and rename controls out of the panel", async () => {
    useTaskWorkspaceMock.mockReturnValue(createWorkspace());
    useSessionWorkspaceQueryMock.mockReturnValue({ data: undefined });

    const harness = await createReactDomHarness();
    const onViewDashboard = vi.fn();

    try {
      const { default: TaskPanel } = await import("./TaskPanel");
      await harness.render(
        createElement(
          MemoryRouter,
          null,
          createElement(TaskPanel, {
            task: createTask(),
            taskGroups: [],
            sessions: [],
            activeSessionId: null,
            onSelectSession: () => {},
            onNewSession: () => {},
            onUpdateTask: async () => null,
            onViewDashboard,
          }),
        ),
      );

      const titleButton = findAllByTag(harness.dom.container, "BUTTON")
        .find((button) => getReactProps(button)?.["aria-label"] === "Open overview for Workspace task");
      if (!titleButton) throw new Error("Overview title button was not rendered");
      expect(getReactProps(titleButton)?.title).toBe("Open task overview");

      // Overview is also a named item in the always-visible task menu, not a hover-only icon.
      expect(findAllByTag(titleButton, "SVG")).toHaveLength(0);
      const menuButton = findAllByTag(harness.dom.container, "BUTTON")
        .find((button) => getReactProps(button)?.["aria-label"] === "Task actions");
      expect(getReactProps(menuButton)?.["aria-haspopup"]).toBe("menu");

      const buttons = findAllByTag(harness.dom.container, "BUTTON");
      expect(buttons.some((button) => button.textContent?.trim() === "Overview")).toBe(false);
      expect(buttons.some((button) => (
        ["Task", "Ongoing"].includes(button.textContent?.trim() ?? "")
        && getReactProps(button)?.["aria-pressed"] !== undefined
      ))).toBe(false);
      expect(harness.dom.container.textContent).not.toContain("Click to edit title");

      await harness.act(async () => {
        getReactProps(titleButton)?.onClick?.({ preventDefault: vi.fn(), stopPropagation: vi.fn() });
      });
      expect(onViewDashboard).toHaveBeenCalledExactlyOnceWith("task-1");
    } finally {
      await harness.cleanup();
    }
  });

  it("supports transitioning from no task to a selected task without a hook-order error", async () => {
    useTaskWorkspaceMock.mockReturnValue(createWorkspace());
    useSessionWorkspaceQueryMock.mockReturnValue({ data: undefined });

    const harness = await createReactDomHarness();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const { default: TaskPanel } = await import("./TaskPanel");
      const baseProps = {
        taskGroups: [],
        sessions: [],
        activeSessionId: null,
        onSelectSession: () => {},
        onNewSession: () => {},
        onUpdateTask: async () => null,
      };

      await harness.render(
        createElement(
          MemoryRouter,
          null,
          createElement(TaskPanel, {
            ...baseProps,
            task: null,
          }),
        ),
      );

      expect(harness.dom.container.textContent).toContain("Select a task");

      await harness.render(
        createElement(
          MemoryRouter,
          null,
          createElement(TaskPanel, {
            ...baseProps,
            task: createTask(),
          }),
        ),
      );

      expect(consoleError.mock.calls.flat().join(" ")).not.toContain("Rendered more hooks than during the previous render");
      expect(harness.dom.container.textContent).toContain("Workspace task");
    } finally {
      consoleError.mockRestore();
      await harness.cleanup();
    }
  });

  it("shows Instructions and History rows in Agent setup, prompting when they are empty", async () => {
    taskHistoryMock.mockReturnValueOnce({ data: undefined }).mockReturnValue({ data: undefined });
    await renderTaskPanelHtml(createTask());
    const rows = taskPanelSummaryRowMock.mock.calls.map(([props]) => props as { label: string; title: string; placeholder?: boolean; chips?: Array<{ label: string }> });
    expect(taskNotesSectionMock).toHaveBeenCalledWith(expect.objectContaining({
      label: "Instructions",
      notes: undefined,
      emptyTitle: "Add standing rules for agents",
      variant: "summary",
    }));
    expect(rows.find((row) => row.label === "History")).toMatchObject({ title: "Nothing recorded yet", placeholder: true, chips: [] });

    taskPanelSummaryRowMock.mockClear();
    taskNotesSectionMock.mockClear();
    taskHistoryMock.mockReturnValue({
      data: {
        entries: [{ id: 7, taskId: "task-1", at: "2026-09-26T10:00:00.000Z", source: "user", text: "Signed the lease" }],
        total: 4,
      },
    });
    try {
      const html = await renderTaskPanelHtml(createTask({ instructions: "Never email the landlord." }));
      const filled = taskPanelSummaryRowMock.mock.calls.map(([props]) => props as { label: string; title: string; placeholder?: boolean; chips?: Array<{ label: string }> });
      expect(taskNotesSectionMock).toHaveBeenCalledWith(expect.objectContaining({ label: "Instructions", notes: "Never email the landlord." }));
      expect(filled.find((row) => row.label === "History")).toMatchObject({ title: "Signed the lease", placeholder: false, chips: [{ label: "4" }] });
      expect(taskHistoryMock).toHaveBeenCalledWith("task-1", 1, true);
      expect(html).not.toContain("Nothing recorded yet");
    } finally {
      taskHistoryMock.mockReturnValue({ data: undefined });
    }
  });

  it("shows all loaded active sessions, counts only those and pages the task’s archive on demand", async () => {
    sessionListMock.mockClear();
    taskArchivedSessionsQueryMock.mockClear();
    const loadedSessions = [
      createSession({ sessionId: "session-1", lastVisibleActivityAt: "2026-01-01T10:00:00.000Z" }),
      createSession({ sessionId: "session-2", lastVisibleActivityAt: "2026-01-01T14:00:00.000Z" }),
      createSession({ sessionId: "session-3", lastVisibleActivityAt: "2026-01-01T12:00:00.000Z" }),
      createSession({ sessionId: "session-4", lastVisibleActivityAt: "2026-01-01T13:00:00.000Z" }),
      createSession({ sessionId: "session-5", archived: true, lastVisibleActivityAt: "2026-01-01T11:00:00.000Z" }),
    ];
    const archivedSession = createSession({ sessionId: "archived-session", archived: true });
    useTaskWorkspaceMock.mockReturnValue(createWorkspace({ linkedSessions: loadedSessions }));
    useSessionWorkspaceQueryMock.mockReturnValue({ data: undefined });

    const harness = await createReactDomHarness();
    const fetchNextPage = vi.fn();

    try {
      const { default: TaskPanel } = await import("./TaskPanel");
      const element = (sessionLinksRevision = "links-a") => createElement(
        MemoryRouter,
        null,
        createElement(TaskPanel, {
          task: createTask({ activeSessionIds: [...loadedSessions.map((session) => session.sessionId), "missing"], sessionCount: 6, archivedSessionCount: 2, sessionLinksRevision }),
          taskGroups: [],
          sessions: loadedSessions,
          activeSessionId: null,
          onSelectSession: () => {},
          onNewSession: () => {},
          onUpdateTask: async () => null,
        }),
      );
      await harness.render(element());

      type ListProps = {
        sessions: Session[];
        onRequestArchived?: () => void;
        archivedLoaded?: boolean;
        archivedLoading?: boolean;
        archivedTotal?: number;
        onLoadMoreArchived?: () => void;
      };
      const lastProps = () => sessionListMock.mock.calls[sessionListMock.mock.calls.length - 1]?.[0] as ListProps;
      const active = ["session-2", "session-4", "session-3", "session-1"];
      expect(lastProps().sessions.map((session) => session.sessionId)).toEqual(active);
      expect(findAllByTag(harness.dom.container, "H3").map((heading) => heading.textContent)).toContain("Chats4");
      expect(taskArchivedSessionsQueryMock).toHaveBeenLastCalledWith("task-1", false);
      expect(lastProps().archivedLoaded).toBe(false);
      expect(lastProps().archivedLoading).toBe(false);

      await harness.act(async () => { lastProps().onRequestArchived?.(); });
      expect(taskArchivedSessionsQueryMock).toHaveBeenLastCalledWith("task-1", true);
      expect(lastProps().archivedLoading).toBe(true);

      taskArchivedSessionsQueryMock.mockReturnValue({
        data: { pages: [{ sessions: [archivedSession], total: 2, offset: 0 }] },
        isSuccess: true,
        isPending: false,
        isError: false,
        isFetchNextPageError: false,
        isFetchingNextPage: false,
        hasNextPage: true,
        fetchNextPage,
        refetch: vi.fn(),
      });
      await harness.render(element());

      expect(lastProps().sessions.map((session) => session.sessionId)).toEqual([...active, "archived-session"]);
      expect(lastProps().archivedLoaded).toBe(true);
      expect(lastProps().archivedTotal).toBe(2);
      lastProps().onLoadMoreArchived?.();
      expect(fetchNextPage).toHaveBeenCalledOnce();

      // An unlink plus a link elsewhere keeps the count but changes the revision: reload the pages.
      queryClientMock.resetQueries.mockClear();
      await harness.render(element("links-a"));
      expect(queryClientMock.resetQueries).not.toHaveBeenCalled();
      await harness.render(element("links-b"));
      expect(queryClientMock.resetQueries).toHaveBeenCalledWith({ queryKey: ["task-archived-sessions", "task-1"] });
    } finally {
      taskArchivedSessionsQueryMock.mockReset();
      await harness.cleanup();
    }
  });

  it("asks about a reached revisit date above the task's sections, and only while the task is active", async () => {
    const due = await renderTaskPanelHtml(createTask({ deferred: true, nextTouchAt: "2000-01-01T00:00:00.000Z" }));
    expect(due).toContain("Time to revisit");
    expect(due).toContain("Resume task");
    expect(due.indexOf("Time to revisit")).toBeLessThan(due.indexOf(">Status<"));
    // The prompt replaces the header chip, so the date is said once.
    expect(due).not.toContain("Ready to revisit");
    await expect(renderTaskPanelHtml(createTask({ nextTouchAt: "9999-01-01T00:00:00.000Z" }))).resolves.not.toContain("Time to revisit");
    await expect(renderTaskPanelHtml(createTask({ status: "archived", nextTouchAt: "2000-01-01T00:00:00.000Z" }))).resolves.not.toContain("Time to revisit");
  });

  it("force-refreshes git status when opening workspace details", async () => {
    agentSetupExpandedMock.value = false;
    const linkedSession = createSession();
    useTaskWorkspaceMock.mockReturnValue(createWorkspace({ linkedSessions: [linkedSession] }));
    useSessionWorkspaceQueryMock.mockReturnValue({ data: undefined });

    const harness = await createReactDomHarness();

    try {
      const { default: TaskPanel } = await import("./TaskPanel");
      await harness.render(
        createElement(
          MemoryRouter,
          null,
          createElement(TaskPanel, {
            task: createTask({ cwd: "/workspace/copilot-bridge", activeSessionIds: [linkedSession.sessionId] }),
            taskGroups: [],
            sessions: [linkedSession],
            activeSessionId: linkedSession.sessionId,
            onSelectSession: () => {},
            onNewSession: () => {},
            onUpdateTask: async () => null,
          }),
        ),
      );

      const details = findAllByTag(harness.dom.container, "SECTION")
        .find((section) => findAllByTag(section, "H3")[0]?.textContent === "Agent setup");
      const toggle = findAllByTag(details, "BUTTON")[0];
      expect(getReactProps(toggle)?.["aria-expanded"]).toBe(false);
      expect(taskPanelSummaryRowMock).not.toHaveBeenCalled();
      await harness.act(async () => getReactProps(toggle)!.onClick());
      const workspaceRowCall = taskPanelSummaryRowMock.mock.calls.find(([props]) =>
        (props as { label?: string }).label === "Workspace");
      if (!workspaceRowCall) throw new Error("Workspace row was not rendered");

      await harness.act(async () => {
        (workspaceRowCall[0] as { onClick: () => void }).onClick();
      });

      expect(queryClientMock.fetchQuery).toHaveBeenCalledWith(expect.objectContaining({
        queryKey: ["task", "task-1", "git-status"],
        staleTime: 0,
      }));
      expect(queryClientMock.invalidateQueries).toHaveBeenCalledWith({
        queryKey: ["session-workspace", linkedSession.sessionId, "task-1"],
      });

      const fetchOptions = queryClientMock.fetchQuery.mock.calls[0]?.[0] as {
        queryFn: (context: { signal: AbortSignal }) => Promise<unknown>;
      };
      const controller = new AbortController();
      await fetchOptions.queryFn({ signal: controller.signal });
      expect(fetchTaskGitStatusMock).toHaveBeenCalledWith("task-1", {
        signal: controller.signal,
        refresh: true,
      });

    } finally {
      agentSetupExpandedMock.value = true;
      await harness.cleanup();
    }
  });

  it("shows the TaskPanel completion button only when completion or reopen is actionable", async () => {
    const cases: Array<[Partial<Task>, Record<string, unknown>, string | null]> = [
      [{}, {}, "Complete task"],
      [{ status: "archived", completedAt: "2026-04-27T20:00:00.000Z" }, {}, "Reopen task"],
      [{}, { checklistItems: [{ id: "item-1", taskId: "task-1", text: "Open item", done: false }] }, null],
      [{ kind: "ongoing" }, {}, null],
      [{ status: "archived", doneWhen: "QA signs off" }, {}, null],
    ];
    const rendered: string[] = [];
    for (const [overrides, workspace, label] of cases) {
      const html = await renderTaskPanelHtml(createTask(overrides), workspace);
      rendered.push(html);
      for (const candidate of ["Complete task", "Reopen task"]) {
        expect(html.includes(candidate), `${JSON.stringify(overrides)}: ${candidate}`).toBe(candidate === label);
      }
    }

    // A manually archived task shows no completion note or finish line either.
    const archived = rendered[cases.length - 1];
    expect(archived).not.toContain("Archived tasks cannot be completed");
    expect(archived).not.toContain("Done when");
    expect(archived).not.toContain("QA signs off");
  });

  describe("while the lower sections load", () => {
    afterEach(() => {
      datesSettledMock.value = true;
      vi.useRealTimers();
    });

    it("keeps the chats visible and shows the rest in one step once it has loaded or waited long enough", async () => {
      vi.useFakeTimers();
      useTaskWorkspaceMock.mockReturnValue(createWorkspace());
      useSessionWorkspaceQueryMock.mockReturnValue({ data: undefined });
      const { default: TaskPanel } = await import("./TaskPanel");
      const harness = await createReactDomHarness();
      const panel = (taskId: string) => createElement(MemoryRouter, null, createElement(TaskPanel, {
        task: createTask({ id: taskId }), taskGroups: [], sessions: [], activeSessionId: null,
        onSelectSession: vi.fn(), onNewSession: vi.fn(), onUpdateTask: async () => null,
      }));
      const lowerElement = () => findAllByTag(harness.dom.container, "DIV")
        .find((div) => getReactProps(div)?.["data-testid"] === "task-panel-lower");
      const lower = () => ({
        className: String(getReactProps(lowerElement())?.className),
        busy: getReactProps(lowerElement())?.["aria-busy"],
      });
      const headings = (root: unknown) => findAllByTag(root, "H3").map((heading) => heading.textContent ?? "");
      try {
        datesSettledMock.value = false;
        await harness.render(panel("task-1"));
        expect(lower().className).toContain("invisible");
        expect(lower().busy).toBe(true);
        expect(headings(harness.dom.container).some((heading) => heading.startsWith("Chats"))).toBe(true);
        expect(headings(lowerElement()).some((heading) => heading.startsWith("Chats"))).toBe(false);

        datesSettledMock.value = true;
        await harness.render(panel("task-1"));
        expect(lower().className).not.toContain("invisible");

        // A refresh of a task already shown never hides it again; a new task waits at most the cap.
        datesSettledMock.value = false;
        await harness.render(panel("task-1"));
        expect(lower().className).not.toContain("invisible");
        await harness.render(panel("task-2"));
        expect(lower().className).toContain("invisible");
        await advanceTimersByTimeAct(harness.act, 600);
        expect(lower().className).not.toContain("invisible");
      } finally {
        await harness.cleanup();
      }
    });
  });

  it("unlinks only the current task from TaskSessionList instead of wiping all task links", async () => {
    unlinkResourceMock.mockReset().mockResolvedValue({});
    setSessionContextMock.mockReset();
    sessionListMock.mockClear();
    const linkedSession = createSession({ sessionId: "multi-task-chat" });
    useTaskWorkspaceMock.mockReturnValue(createWorkspace({ linkedSessions: [linkedSession] }));
    useSessionWorkspaceQueryMock.mockReturnValue({ data: undefined });
    const harness = await createReactDomHarness();
    try {
      const { default: TaskSessionList } = await import("./TaskSessionList");
      await harness.render(
        createElement(TaskSessionList, {
          task: createTask({ id: "task-1", activeSessionIds: ["multi-task-chat"] }),
          linkedSessions: [linkedSession],
          activeSessionId: null,
          onSelectSession: () => {},
          onNewSession: () => {},
        }),
      );
      const props = sessionListMock.mock.calls.at(-1)?.[0] as {
        onUnlinkFromTask?: (sessionId: string, taskId: string) => Promise<void>;
      };
      await props.onUnlinkFromTask?.("multi-task-chat", "task-1");
      expect(unlinkResourceMock).toHaveBeenCalledWith("task-1", {
        type: "session",
        sessionId: "multi-task-chat",
      });
      expect(setSessionContextMock).not.toHaveBeenCalled();
    } finally {
      await harness.cleanup();
    }
  });
});
