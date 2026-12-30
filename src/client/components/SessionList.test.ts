import { createElement } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSettings, ModelInfo, Session, SessionModelState, Task } from "../api";
import {
  advanceTimersByTimeAct,
  createReactDomHarness,
  findAllByTag,
  getReactProps,
  waitUntilAct,
} from "../test-react-harness";
import { installSelectAwareDomShim } from "../test-dom-shim";
import { queryClient, queryKeys } from "../queryClient";
import { formatSessionModelLabel } from "../lib/session-model";
import { DS } from "../design/tokens";
import { TASK_PANEL_DISCLOSURE_STORAGE_KEY } from "../task-panel-disclosure-state";
import { canKeepCurrentReasoningEffortForModel } from "./SessionList";
import { helmPinsQueryKey, refreshHelmPins } from "../helm/helm-pins";
import { fetchHelmPins, putHelmPin } from "../helm/helm-api";

const apiMocks = vi.hoisted(() => ({
  fetchModels: vi.fn(),
  refreshModels: vi.fn(),
  fetchSessionModelState: vi.fn(),
  patchSessionModel: vi.fn(),
  fetchPlaybooks: vi.fn(),
  putSessionPlaybook: vi.fn(),
  setSessionHelm: vi.fn(),
  fetchSettings: vi.fn(),
  patchSettings: vi.fn(),
}));
const triggerSheetMock = vi.hoisted(() => vi.fn((_props: unknown) => null));
const navigate = vi.hoisted(() => vi.fn());
const listLocation = vi.hoisted(() => ({ key: "list", pathname: "/chats", state: {} as { selectChatId?: string } }));
vi.mock("react-router-dom", async (original) => ({
  ...await original<typeof import("react-router-dom")>(),
  useNavigate: () => navigate,
  useLocation: () => listLocation,
}));

vi.mock("../api", async () => {
  const actual = await vi.importActual<typeof import("../api")>("../api");
  return { ...actual, ...apiMocks };
});

vi.mock("../helm/helm-api", () => ({ helmStateQueryKey: ["helm"], fetchHelmPins: vi.fn(), putHelmPin: vi.fn(), refreshHelmState: vi.fn() }));

vi.mock("./TriggerSheet", () => ({
  default: (props: unknown) => triggerSheetMock(props),
}));

async function renderSessionList(sessions: Session[]) {
  const harness = await createReactDomHarness();
  const { default: SessionList } = await import("./SessionList");

  await harness.render(createElement(SessionList, {
    variant: "global",
    sessions,
    activeSessionId: null,
    onSelectSession: vi.fn(),
    onNewSession: vi.fn(),
    showNewButton: false,
  }));

  return { dom: harness.dom, act: harness.act, cleanup: harness.cleanup };
}

function createSession(overrides: Partial<Session> & { sessionId: string }): Session {
  return {
    summary: "Test session",
    triggerSummary: { count: 0, runningCount: 0, nextRunAt: null },
    ...overrides,
  };
}

function minutesFromNow(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

beforeEach(() => {
  queryClient.clear();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-04-27T12:00:00.000Z"));
  queryClient.setQueryData(helmPinsQueryKey, []);
  apiMocks.fetchModels.mockResolvedValue([]);
  apiMocks.refreshModels.mockResolvedValue([]);
  apiMocks.fetchSessionModelState.mockResolvedValue({ source: "unknown" });
  apiMocks.patchSessionModel.mockResolvedValue({ model: "gpt-5.6" });
  apiMocks.fetchPlaybooks.mockResolvedValue([
    { id: "feature", label: "Feature", family: "build", description: "Build a feature" },
    { id: "bug-fix", label: "Bug fix", family: "build", description: "Fix a bug" },
  ]);
  apiMocks.putSessionPlaybook.mockResolvedValue({ playbook: "feature", label: "Feature", source: "user" });
  apiMocks.fetchSettings.mockResolvedValue({ mcpServers: {} });
  apiMocks.patchSettings.mockImplementation(async (updates: Partial<AppSettings>) => ({
    mcpServers: {},
    ...updates,
  }));
});

afterEach(() => {
  queryClient.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("SessionList autopilot indicator", () => {
  it("marks a session whose run is on Autopilot, and lets stalled and waiting states win", async () => {
    const { dom, cleanup } = await renderSessionList([
      createSession({ sessionId: "session-ap", summary: "Autopilot session", runState: "busy", agentMode: "autopilot" }),
      createSession({ sessionId: "session-stalled", summary: "Stalled session", runState: "stalled", agentMode: "autopilot" }),
      createSession({ sessionId: "session-idle", summary: "Idle session", runState: "idle", agentMode: "autopilot" }),
    ]);

    try {
      const icons = findAllByTag(dom.container, "SPAN").filter((node) => node.getAttribute?.("data-status"));
      const statuses = icons.map((node) => node.getAttribute("data-status"));
      expect(statuses.filter((kind) => kind === "autopilot")).toHaveLength(1);
      expect(statuses).toContain("warning");
      expect(icons.find((node) => node.getAttribute("data-status") === "autopilot")?.getAttribute("aria-label")).toBe("Autopilot working");
    } finally {
      await cleanup();
    }
  });
});

describe("SessionList external-use indicator", () => {
  it("shows that a session is open in another Copilot client", async () => {
    const { dom, cleanup } = await renderSessionList([
      createSession({
        sessionId: "session-1",
        summary: "Shared session",
        externallyInUse: true,
      }),
    ]);

    try {
      expect(dom.container.textContent).toContain("Open elsewhere");
      const indicator = findAllByTag(dom.container, "SPAN")
        .find((candidate) => getReactProps(candidate)?.title === "This session is open in another Copilot client");
      expect(indicator).toBeDefined();
    } finally {
      await cleanup();
    }
  });
});

describe("SessionList log size", () => {
  const MB = 1024 * 1024;

  async function openRowMenu(harness: { act: any; dom: { container: any } }, summary: string) {
    const row = findAllByTag(harness.dom.container, "BUTTON").find((candidate) =>
      candidate.textContent?.includes(summary) && typeof getReactProps(candidate)?.onContextMenu === "function");
    if (!row) throw new Error(`Session row not found: ${summary}`);
    await harness.act(async () => {
      getReactProps(row)?.onContextMenu?.({ preventDefault: vi.fn(), clientX: 10, clientY: 10 });
    });
  }

  it("shows log size on the right rows and explains it in each row menu", async () => {
    const harness = await renderSessionList([
      createSession({ sessionId: "small", summary: "Small session", eventLogSizeBytes: 4 * MB }),
      createSession({ sessionId: "large", summary: "Large session", eventLogSizeBytes: 125 * MB }),
      createSession({ sessionId: "empty", summary: "Empty session", eventLogSizeBytes: 0 }),
      createSession({ sessionId: "huge", summary: "Huge session", eventLogSizeBytes: 1807 * MB }),
    ]);

    const { dom, cleanup } = harness;
    try {
      const rowFor = (summary: string) => findAllByTag(dom.container, "BUTTON")
        .find((button) => button.textContent?.includes(summary));
      expect(rowFor("Small session")?.textContent).not.toContain("MB");
      expect(getReactProps(rowFor("Small session"))?.title).toBe("Small session · 4.0 MB log");
      expect(rowFor("Large session")?.textContent).toContain("Large · 125 MB");
      expect(rowFor("Huge session")?.textContent).toContain("Very large · 1.8 GB");

      const flags = findAllByTag(dom.container, "SPAN")
        .filter((span) => typeof getReactProps(span)?.title === "string" && /large/i.test(span.textContent ?? ""));
      const classes = flags.map((span) => String(getReactProps(span)?.className));
      // Only the size that costs the reader time carries the warning colour.
      expect(classes.filter((className) => className.includes("text-warning"))).toHaveLength(1);
      expect(flags.find((span) => span.textContent?.includes("Very large") && getReactProps(span)?.title)
        ?.getAttribute("title")).toContain("Slow to open.");

      await openRowMenu(harness, "Small session");
      expect(harness.dom.container.textContent).toContain("Chat log size4.0 MB");
      expect(harness.dom.container.textContent).not.toContain("Larger than most chats");

      await openRowMenu(harness, "Large session");
      expect(harness.dom.container.textContent).toContain("Chat log size125 MB · Large");
      expect(harness.dom.container.textContent).toContain("Larger than most chats");

      await openRowMenu(harness, "Empty session");
      expect(harness.dom.container.textContent).not.toContain("Chat log size");
    } finally {
      await cleanup();
    }
  });
});

describe("SessionList archived paging", () => {
  async function renderArchived(props: Record<string, unknown>) {
    const harness = await createReactDomHarness();
    const { default: SessionList } = await import("./SessionList");
    const sessions = Array.from({ length: 60 }, (_, index) => createSession({
      sessionId: `archived-${index}`,
      summary: `Archived ${index}`,
      archived: true,
    }));
    await harness.render(createElement(SessionList, {
      variant: "compact",
      sessions,
      activeSessionId: null,
      onSelectSession: vi.fn(),
      onNewSession: vi.fn(),
      showNewButton: false,
      ...props,
    }));
    const button = (text: string) => findAllByTag(harness.dom.container, "BUTTON")
      .find((candidate) => candidate.textContent?.trim().startsWith(text));
    const click = async (text: string) => {
      const target = button(text);
      if (!target) throw new Error(`${text} button was not rendered`);
      await harness.act(async () => { getReactProps(target)?.onClick?.({}); });
    };
    const rowCount = () => findAllByTag(harness.dom.container, "BUTTON")
      .filter((candidate) => /^Archived \d/.test(candidate.textContent?.trim() ?? "")).length;
    return { harness, button, click, rowCount };
  }

  it("draws archived rows 25 at a time and asks for the next page when the drawn rows run out", async () => {
    const onLoadMoreArchived = vi.fn();
    const { harness, button, click, rowCount } = await renderArchived({
      archivedLoaded: true,
      archivedTotal: 200,
      onLoadMoreArchived,
    });
    try {
      expect(button("Archived")?.textContent).toContain("(200)");
      await click("Archived");
      expect(rowCount()).toBe(25);
      expect(button("Show 25 more")?.textContent).toContain("175 left");

      await click("Show 25 more");
      expect(rowCount()).toBe(50);
      expect(onLoadMoreArchived).not.toHaveBeenCalled();

      await click("Show 25 more");
      expect(rowCount()).toBe(60);
      expect(onLoadMoreArchived).toHaveBeenCalledOnce();
    } finally {
      await harness.cleanup();
    }
  });

  it("offers a retry when archived sessions fail to load", async () => {
    const onRetryArchived = vi.fn();
    const harness = await createReactDomHarness();
    const { default: SessionList } = await import("./SessionList");
    try {
      await harness.render(createElement(SessionList, {
        variant: "compact",
        sessions: [],
        activeSessionId: null,
        onSelectSession: vi.fn(),
        onNewSession: vi.fn(),
        showNewButton: false,
        onRequestArchived: vi.fn(),
        archivedLoaded: false,
        archivedError: true,
        onRetryArchived,
      }));
      const toggle = findAllByTag(harness.dom.container, "BUTTON").find((candidate) => candidate.textContent?.includes("Archived"));
      await harness.act(async () => { getReactProps(toggle)?.onClick?.({}); });
      expect(harness.dom.container.textContent).toContain("Archived sessions could not be loaded.");
      const retry = findAllByTag(harness.dom.container, "BUTTON").find((candidate) => candidate.textContent === "Retry");
      await harness.act(async () => { getReactProps(retry)?.onClick?.({}); });
      expect(onRetryArchived).toHaveBeenCalledOnce();
    } finally {
      await harness.cleanup();
    }
  });
});

describe("SessionList rows", () => {
  function stubLocalStorage(initial: Record<string, string> = {}) {
    const store = new Map(Object.entries(initial));
    const storage: Storage = {
      get length() {
        return store.size;
      },
      clear: vi.fn(() => store.clear()),
      getItem: vi.fn((key: string) => store.get(key) ?? null),
      key: vi.fn((index: number) => Array.from(store.keys())[index] ?? null),
      removeItem: vi.fn((key: string) => {
        store.delete(key);
      }),
      setItem: vi.fn((key: string, value: string) => {
        store.set(key, String(value));
      }),
    };
    vi.stubGlobal("localStorage", storage);
    return storage;
  }

  function createTask(id: string, sessionCount: number): Task {
    return {
      id,
      title: `Task ${id}`,
      status: "active",
      kind: "task",
      muted: false,
      deferred: false,
      notes: "",
      priority: 0,
      order: 0,
      workItems: [],
      pullRequests: [],
      tags: [],
      activeSessionIds: [],
      sessionCount,
      archivedSessionCount: 0,
      sessionLinksRevision: "rev-0",
      createdAt: "2026-04-27T12:00:00.000Z",
      updatedAt: "2026-04-27T12:00:00.000Z",
    };
  }

  it.each(["desktop", "phone"])("only a successful %s row pin opens Helm, without restoring the chat", async (device) => {
    const { default: SessionList } = await import("./SessionList");
    const { act, dom, render } = await createReactDomHarness();
    vi.mocked(putHelmPin).mockImplementation(async (id, pinned) => {
      vi.mocked(fetchHelmPins).mockResolvedValue(pinned ? [id] : []);
      return { ok: true };
    });
    const phone = device === "phone";
    const session = createSession({ sessionId: "aaaaaaaa-0000-4000-8000-000000000001", runState: "idle", archived: phone });
    const mutation = vi.fn();
    await render(createElement(SessionList, {
      variant: phone ? "compact" : "global", taskContext: phone ? createTask("sample", 1) : undefined,
      sessions: [session], activeSessionId: null, onSelectSession: mutation, onNewSession: mutation, onArchiveSession: mutation, onBulkAction: mutation,
    }));
    const buttons = () => findAllByTag(dom.container, "BUTTON");
    const click = (label: string) => act(() => getReactProps(buttons().find((b) => b.textContent?.includes(label)))!.onClick());
    if (phone) await click("Archived");
    const chooseHelmAction = async (action: string) => {
      const row = getReactProps(buttons().find((b) => getReactProps(b)?.onContextMenu))!;
      const point = { clientX: 30, clientY: 40 };
      if (phone) {
        await act(() => row.onTouchStart({ touches: [point] }));
        await advanceTimersByTimeAct(act, 500);
        const preventDefault = vi.fn();
        await act(() => row.onTouchEnd({ cancelable: true, preventDefault }));
        expect(preventDefault).toHaveBeenCalled();
      } else {
        await act(() => row.onContextMenu({ ...point, preventDefault: vi.fn() }));
      }
      const copy = buttons().find((b) => b.textContent === "Copy Session ID");
      const actions = findAllByTag(copy!.parentNode, "BUTTON");
      for (const button of actions) {
        expect(button.getAttribute("class"), button.textContent).toContain(DS.menu.item);
        expect(button.getAttribute("type"), button.textContent).toBe("button");
      }
      expect(actions.map((b) => b.textContent)).toEqual([
        ...session.archived ? [] : ["Select"], "Copy Session ID", action,
        "Change Model...", session.archived ? "Unarchive" : "Archive",
      ]);
      await click(action);
    };
    const marked = () => findAllByTag(dom.container, "SPAN").some((el) => getReactProps(el)?.title === "Pinned to Multiview");
    navigate.mockClear();
    vi.mocked(fetchHelmPins).mockResolvedValue([]);
    vi.mocked(putHelmPin).mockRejectedValueOnce(new Error("Pin failed"));
    await chooseHelmAction("Pin to Multiview");
    expect(dom.container.textContent).toContain("Pin failed");
    expect(navigate).not.toHaveBeenCalled();
    await click("Pin to Multiview");
    expect(marked()).toBe(true);
    expect(navigate).toHaveBeenCalledWith(`/helm?c=${session.sessionId}`);
    navigate.mockClear();
    await chooseHelmAction("Unpin from Multiview");
    expect(marked()).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
    expect(mutation).not.toHaveBeenCalled();
  });

  it("shows a remote pin even if its status event arrives during the first read", async () => {
    const sessionId = "aaaaaaaa-0000-4000-8000-000000000001";
    let resolveOld!: (ids: string[]) => void;
    const old = new Promise<string[]>((resolve) => { resolveOld = resolve; });
    vi.mocked(fetchHelmPins).mockReturnValueOnce(old).mockResolvedValue([sessionId]);
    queryClient.removeQueries({ queryKey: helmPinsQueryKey });
    const { act, dom } = await renderSessionList([createSession({ sessionId })]);
    await act(async () => {
      const refreshed = refreshHelmPins();
      resolveOld([]);
      await refreshed;
    });
    await advanceTimersByTimeAct(act, 0);
    expect(findAllByTag(dom.container, "SPAN").some((el) => getReactProps(el)?.title === "Pinned to Multiview")).toBe(true);
  });

  it("lists the first chats and the open one, then toggles between all and fewer", async () => {
    const harness = await createReactDomHarness();
    const { default: SessionList } = await import("./SessionList");
    try {
      await harness.render(createElement(SessionList, {
        variant: "compact",
        sessions: Array.from({ length: 8 }, (_, index) => createSession({ sessionId: `chat-${index}`, summary: `Chat ${index}` })),
        activeSessionId: "chat-6",
        onSelectSession: vi.fn(),
        onNewSession: vi.fn(),
        showNewButton: false,
        activeLimit: 3,
      }));
      const rows = () => findAllByTag(harness.dom.container, "BUTTON")
        .map((candidate) => candidate.textContent?.trim() ?? "")
        .filter((text) => /^Chat \d/.test(text))
        .map((text) => text.slice(0, 6));
      const button = (label: string) => findAllByTag(harness.dom.container, "BUTTON")
        .find((candidate) => candidate.textContent === label);

      expect(rows()).toEqual(["Chat 0", "Chat 1", "Chat 2", "Chat 6"]);
      const more = button("Show 4 more");
      expect(getReactProps(more)?.["aria-expanded"]).toBe(false);
      await harness.act(async () => { getReactProps(more)?.onClick?.({}); });
      expect(rows()).toHaveLength(8);

      const fewer = button("Show fewer");
      expect(getReactProps(fewer)?.["aria-expanded"]).toBe(true);
      await harness.act(async () => { getReactProps(fewer)?.onClick?.({}); });
      expect(rows()).toEqual(["Chat 0", "Chat 1", "Chat 2", "Chat 6"]);
      expect(button("Show 4 more")).toBeDefined();

      // When the open chat is the only row past the limit, collapsing hides nothing.
      await harness.render(createElement(SessionList, {
        variant: "compact",
        sessions: Array.from({ length: 4 }, (_, index) => createSession({ sessionId: `chat-${index}`, summary: `Chat ${index}` })),
        activeSessionId: "chat-3",
        onSelectSession: vi.fn(),
        onNewSession: vi.fn(),
        showNewButton: false,
        activeLimit: 3,
        showAllActive: true,
      }));
      expect(button("Show fewer")).toBeUndefined();
      expect(findAllByTag(harness.dom.container, "BUTTON").find((candidate) => /^Show \d+ more$/.test(candidate.textContent ?? ""))).toBeUndefined();
    } finally {
      await harness.cleanup();
    }
  });

  it("consumes Helm selection once even when the router has not yet replaced the location", async () => {
    const harness = await createReactDomHarness();
    const { default: SessionList } = await import("./SessionList");
    const render = () => harness.render(createElement(SessionList, {
      variant: "compact", sessions: [createSession({ sessionId: "picked" })], activeSessionId: null,
      onSelectSession: vi.fn(), onNewSession: vi.fn(), onBulkAction: vi.fn(), className: "chat-list",
    }));
    try {
      await render();
      const list = findAllByTag(harness.dom.container, "DIV").find(el => getReactProps(el)?.className === "chat-list")!;
      Object.assign(list, { getClientRects: () => [{}], scrollIntoView: vi.fn() });
      listLocation.state.selectChatId = "picked";
      await render();
      expect(list.textContent).toContain("1 selected");
      const done = findAllByTag(list, "BUTTON").find(el => el.textContent === "Done");
      await harness.act(() => getReactProps(done)!.onClick());
      expect(list.textContent).not.toContain("1 selected");
    } finally {
      delete listLocation.state.selectChatId;
      await harness.cleanup();
    }
  });

  it("remembers Show more chats per task across remounts and collapses cleanly", async () => {
    const storage = stubLocalStorage();
    const { default: TaskSessionList } = await import("./TaskSessionList");
    const sessions = Array.from({ length: 5 }, (_, index) => createSession({
      sessionId: `chat-${index}`,
      summary: `Chat ${index}`,
      modifiedTime: `2026-04-27T12:0${5 - index}:00.000Z`,
    }));
    const renderForTask = async (
      harness: Awaited<ReturnType<typeof createReactDomHarness>>,
      taskId: string,
    ) => {
      await harness.render(createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(TaskSessionList, {
          task: createTask(taskId, sessions.length),
          linkedSessions: sessions,
          activeSessionId: null,
          onSelectSession: vi.fn(),
          onNewSession: vi.fn(),
          showNewButton: false,
          activeLimit: 3,
        }),
      ));
    };
    const rowsIn = (container: { children: unknown[] }) => findAllByTag(container, "BUTTON")
      .map((candidate) => candidate.textContent?.trim() ?? "")
      .filter((text) => /^Chat \d/.test(text));
    const buttonIn = (container: { children: unknown[] }, label: string) => findAllByTag(container, "BUTTON")
      .find((candidate) => candidate.textContent === label);

    const first = await createReactDomHarness();
    try {
      await renderForTask(first, "task-1");
      expect(rowsIn(first.dom.container)).toHaveLength(3);
      await first.act(async () => {
        getReactProps(buttonIn(first.dom.container, "Show 2 more"))?.onClick?.({});
      });
      expect(rowsIn(first.dom.container)).toHaveLength(5);
      expect(buttonIn(first.dom.container, "Show fewer")).toBeDefined();
      expect(JSON.parse(storage.getItem(TASK_PANEL_DISCLOSURE_STORAGE_KEY) ?? "{}")).toEqual({
        "task-1": { chats: true },
      });
    } finally {
      await first.cleanup();
    }

    // Remounting (as when returning from a mobile chat) restores expanded state for task-1 only.
    const second = await createReactDomHarness();
    try {
      await renderForTask(second, "task-1");
      expect(rowsIn(second.dom.container)).toHaveLength(5);
      expect(buttonIn(second.dom.container, "Show fewer")).toBeDefined();

      await renderForTask(second, "task-2");
      expect(rowsIn(second.dom.container)).toHaveLength(3);
      expect(buttonIn(second.dom.container, "Show 2 more")).toBeDefined();

      await renderForTask(second, "task-1");
      await second.act(async () => {
        getReactProps(buttonIn(second.dom.container, "Show fewer"))?.onClick?.({});
      });
      expect(rowsIn(second.dom.container)).toHaveLength(3);
      expect(JSON.parse(storage.getItem(TASK_PANEL_DISCLOSURE_STORAGE_KEY) ?? "{}")).toEqual({});
    } finally {
      await second.cleanup();
    }
  });
});

describe("SessionList trigger summary indicator", () => {
  it("shows waiting, running and cleared triggers on their own session rows", async () => {
    const nextRunAt = minutesFromNow(5);
    const { dom, cleanup } = await renderSessionList([
      createSession({ sessionId: "scheduled", summary: "Later", triggerSummary: { count: 2, runningCount: 0, nextRunAt } }),
      createSession({ sessionId: "running", summary: "In flight", triggerSummary: { count: 2, runningCount: 1, nextRunAt } }),
      createSession({ sessionId: "cleared", summary: "Finished", triggerSummary: { count: 0, runningCount: 0, nextRunAt } }),
    ]);

    try {
      const rows = findAllByTag(dom.container, "BUTTON").filter((button) =>
        typeof getReactProps(button)?.onContextMenu === "function");
      expect(rows.map((button) => [button.textContent,
        findAllByTag(button.parentNode, "BUTTON").filter((other) => other !== button)
          .map((badge) => [badge.textContent, badge.getAttribute("title")]),
      ])).toEqual([
        ["Later", [["2 triggers · next in 5m", "2 triggers · next in 5m. Open triggers."]]],
        ["In flight", [["1 running · 1 waiting", "1 running · 1 waiting. Open triggers."]]],
        ["Finished", []],
      ]);
      expect(rows[2].parentNode.textContent).not.toMatch(/Trigger in|triggers|running|waiting/);
    } finally {
      await cleanup();
    }
  });

  it.each(["active", "paused"])("opens the chat's %s triggers from its badge without losing the needs-answer mark", async (state) => {
    const session = createSession({
      sessionId: "session-1",
      summary: "Waiting session",
      needsUserInput: true, pendingUserInputCount: 1,
      triggerSummary: { count: 1, runningCount: 0, nextRunAt: state === "active" ? minutesFromNow(5) : null },
    });
    const { dom, act, cleanup } = await renderSessionList([session]);

    try {
      expect(dom.container.textContent).toContain("Needs answer");
      const badge = findAllByTag(dom.container, "BUTTON").find(
        (button) => getReactProps(button)?.title?.includes("Open triggers"),
      );
      expect(badge?.textContent).toBe(state === "active" ? "Trigger in 5m" : "Trigger");
      await act(async () => {
        getReactProps(badge)?.onClick?.({ stopPropagation: vi.fn() });
      });
      expect(triggerSheetMock).toHaveBeenCalledWith(expect.objectContaining({
        session,
        onClose: expect.any(Function),
      }));
    } finally {
      await cleanup();
    }
  });

});

describe("session model menu labels", () => {
  it("shows long context from session state before model metadata loads", () => {
    expect(formatSessionModelLabel(
      { model: "gpt-5.5", reasoningEffort: "xhigh", contextTier: "long_context", source: "events" },
      null,
    )).toBe("gpt-5.5 · Xhigh · Long context");
  });

  it("keeps the current reasoning effort only when lookup confirms it is supported", () => {
    const cases = [
      [{ supportedReasoningEfforts: ["xhigh"], currentEffortLookupReady: false }, false],
      [{ supportedReasoningEfforts: ["xhigh"], currentEffortLookupReady: true }, true],
      [{ supportedReasoningEfforts: [], currentReasoningEffort: "high", currentEffortLookupReady: true }, true],
      [{ supportedReasoningEfforts: ["high"], currentReasoningEffort: "xhigh", currentEffortLookupReady: true }, false],
      [{ supportedReasoningEfforts: ["xhigh"], currentReasoningEffort: "xhigh", currentEffortLookupReady: true }, true],
    ] as const;

    for (const [input, expected] of cases) {
      expect(canKeepCurrentReasoningEffortForModel(input)).toBe(expected);
    }
  });
});

describe("SessionList copy session id", () => {
  async function renderSessionMenu() {
    const harness = await renderSessionList(["session-1", "session-2"].map(sessionId => createSession({ sessionId, summary: sessionId })));
    const open = (id: string) => harness.act(() => {
      getReactProps(findMenuButton(harness.dom.container, id))!.onContextMenu({ preventDefault: vi.fn(), clientX: 10, clientY: 10 });
    });
    await open("session-1");
    return { ...harness, open };
  }

  function findMenuButton(root: any, text: string): any {
    const button = findAllByTag(root, "BUTTON").find((candidate) => (candidate.textContent ?? "").includes(text));
    if (!button) throw new Error(`Button not found with text: ${text}`);
    return button;
  }

  function clickMenuButton(button: any) {
    getReactProps(button)?.onClick?.({
      currentTarget: button,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
  }

  function setClipboard(clipboard: unknown) {
    (globalThis.navigator as unknown as { clipboard?: unknown }).clipboard = clipboard;
  }

  it("isolates pending copies, dismissals and errors when the menu changes chats", async () => {
    const { act, dom, open } = await renderSessionMenu();
    let finish!: () => void;
    setClipboard({ writeText: vi.fn()
      .mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new Error("Denied")) });
    const copy = () => act(() => clickMenuButton(findMenuButton(dom.container, "Copy Session ID")));
    await copy();
    await open("session-2");
    await act(() => finish());
    await copy();
    expect(dom.container.textContent).toContain("Copied!");
    await open("session-1");
    await advanceTimersByTimeAct(act, 600);
    await copy();
    expect(dom.container.textContent).toContain("Copy failed: Denied");
    await open("session-2");
    expect(dom.container.textContent).not.toContain("Denied");
  });

  it("keeps Copy styled like an ordinary menu row through failure and retry", async () => {
    const harness = await renderSessionMenu();
    try {
      const root = harness.dom.container;
      const copy = findMenuButton(root, "Copy Session ID");
      expect(copy.getAttribute("aria-live")).toBe("polite");

      let finishFirst!: () => void;
      const writeText = vi.fn()
        .mockImplementationOnce(() => new Promise<void>((resolve) => { finishFirst = resolve; }))
        .mockRejectedValueOnce(new Error("Clipboard permission denied"))
        .mockResolvedValue(undefined);
      setClipboard({ writeText });
      const clickCopy = () => harness.act(() => clickMenuButton(copy));
      await clickCopy();
      await clickCopy();
      await waitUntilAct(harness.act, () => (root.textContent ?? "").includes("Copy failed"), {
        label: "session id copy failure",
      });
      await harness.act(() => finishFirst());
      expect(root.textContent).toContain("Clipboard permission denied");
      expect(root.textContent).not.toContain("Copied!");
      await advanceTimersByTimeAct(harness.act, 2_000);
      expect(findMenuButton(root, "Copy Session ID").getAttribute("class")).toBe(DS.menu.item);

      await clickCopy();
      expect(writeText).toHaveBeenLastCalledWith("session-1");
      expect(root.textContent).not.toContain("Copy failed");
      await advanceTimersByTimeAct(harness.act, 599);
      expect(findMenuButton(root, "Copied!").getAttribute("class")).toBe(DS.menu.item);
      await advanceTimersByTimeAct(harness.act, 1);
      expect(root.textContent).not.toContain("Change Model...");
    } finally {
      await harness.cleanup();
    }
  });
});

describe("SessionList change model dialog", () => {
  const TIERED_MODEL: ModelInfo = {
    id: "gpt-5.6",
    name: "GPT-5.6",
    supportedReasoningEfforts: ["low", "high"],
    defaultReasoningEffort: "low",
    capabilities: { limits: { max_context_window_tokens: 1_050_000 } },
    billing: { tokenPrices: { contextMax: 272_000, longContext: { contextMax: 922_000 } } },
  };

  async function openModelDialog(modelState: SessionModelState, models: ModelInfo[]) {
    apiMocks.fetchSessionModelState.mockResolvedValue(modelState);
    apiMocks.fetchModels.mockResolvedValue(models);

    const harness = await createReactDomHarness({ installDom: installSelectAwareDomShim });
    const { default: SessionList } = await import("./SessionList");
    await harness.render(createElement(SessionList, {
      variant: "global",
      sessions: [createSession({ sessionId: "session-1", summary: "Model session" })],
      activeSessionId: null,
      onSelectSession: vi.fn(),
      onNewSession: vi.fn(),
      showNewButton: false,
    }));

    const row = findAllByTag(harness.dom.container, "BUTTON")
      .find((candidate) => typeof getReactProps(candidate)?.onContextMenu === "function");
    if (!row) throw new Error("Session row button not found");
    await harness.act(async () => {
      getReactProps(row)?.onContextMenu?.({ preventDefault: vi.fn(), clientX: 10, clientY: 10 });
    });

    await harness.act(async () => {
      getReactProps(findButton(harness.dom.container, "Change Model..."))?.onClick?.({
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
    await waitUntilAct(
      harness.act,
      () => (harness.dom.container.textContent ?? "").includes("Change model"),
      { label: "change model dialog" },
    );

    return harness;
  }

  function findButton(root: any, text: string): any {
    const button = findAllByTag(root, "BUTTON").find((candidate) => (candidate.textContent ?? "") === text);
    if (!button) throw new Error(`Button not found with text: ${text}`);
    return button;
  }

  async function clickButton(harness: { act: any; dom: { container: any } }, text: string) {
    await harness.act(async () => {
      getReactProps(findButton(harness.dom.container, text))?.onClick?.({
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
    });
  }

  async function clickPresetTile(
    harness: { act: any; dom: { container: any } },
    preset: string,
  ) {
    const tile = findAllByTag(harness.dom.container, "BUTTON")
      .find((candidate) => String(getReactProps(candidate)?.["aria-label"] ?? "")
        .startsWith(`${preset}:`));
    if (!tile) throw new Error(`Preset tile not found: ${preset}`);
    await harness.act(async () => {
      getReactProps(tile)?.onClick?.();
    });
  }

  async function selectPresetModel(
    harness: { act: any; dom: { container: any } },
    preset: string,
    modelName: string,
  ) {
    const caret = findAllByTag(harness.dom.container, "BUTTON")
      .find((candidate) => getReactProps(candidate)?.["aria-label"] === `Choose ${preset} model`);
    if (!caret) throw new Error(`Preset caret not found: ${preset}`);
    await harness.act(async () => {
      getReactProps(caret)?.onClick?.();
    });
    await clickButton(harness, modelName);
  }

  it("submits the effort and context tier picked from the option rows", async () => {
    queryClient.setQueryData(queryKeys.sessionUsageMetrics("session-1"), {
      available: false, totalNanoAiu: null, aiCredits: null, costUsd: null,
      totalPremiumRequestCost: null, totalUserRequests: null,
    });
    const harness = await openModelDialog(
      { model: "gpt-5.6", reasoningEffort: "low", contextTier: "default", source: "live" },
      [TIERED_MODEL],
    );
    try {
      await waitUntilAct(
        harness.act,
        () => (harness.dom.container.textContent ?? "").includes("Long context (922K)"),
        { label: "model metadata" },
      );

      await clickButton(harness, "High");
      await clickButton(harness, "Long context (922K)");
      await clickButton(harness, "Save");
      await waitUntilAct(harness.act, () => apiMocks.patchSessionModel.mock.calls.length > 0, {
        label: "session model patch",
      });

      expect(apiMocks.patchSessionModel).toHaveBeenCalledWith("session-1", "gpt-5.6", "high", "long_context");
      expect(queryClient.getQueryData(queryKeys.sessionModel("session-1"))).toEqual({
        model: "gpt-5.6",
        reasoningEffort: "high",
        contextTier: "long_context",
        source: "live",
      });
      expect(queryClient.getQueryState(queryKeys.sessionUsageMetrics("session-1"))?.isInvalidated).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  it("drops a picked effort when switching to a model without effort metadata", async () => {
    const harness = await openModelDialog(
      { model: "gpt-5.6", reasoningEffort: "low", contextTier: "default", source: "live" },
      [TIERED_MODEL, { id: "plain-model", name: "Plain Model" }],
    );
    try {
      await waitUntilAct(
        harness.act,
        () => (harness.dom.container.textContent ?? "").includes("Long context (922K)"),
        { label: "model metadata" },
      );

      await clickButton(harness, "High");
      await clickPresetTile(harness, "Deep");

      await clickButton(harness, "Save");
      await waitUntilAct(harness.act, () => apiMocks.patchSessionModel.mock.calls.length > 0, {
        label: "session model patch",
      });

      expect(apiMocks.patchSessionModel).toHaveBeenCalledWith("session-1", "plain-model", undefined, undefined);
    } finally {
      await harness.cleanup();
    }
  });

  it("keeps the current effort when the selected model has no effort metadata", async () => {
    const harness = await openModelDialog(
      { model: "mystery-model", reasoningEffort: "high", source: "events" },
      [TIERED_MODEL],
    );
    try {
      await waitUntilAct(
        harness.act,
        () => (harness.dom.container.textContent ?? "").includes("Default context"),
        { label: "model metadata" },
      );

      // The save omits the effort, so the inert placeholder names what is kept.
      const effortRow = findButton(harness.dom.container, "High");
      expect(getReactProps(effortRow)?.disabled).toBe(true);

      await clickButton(harness, "Save");
      await waitUntilAct(harness.act, () => apiMocks.patchSessionModel.mock.calls.length > 0, {
        label: "session model patch",
      });

      expect(apiMocks.patchSessionModel).toHaveBeenCalledWith("session-1", "mystery-model", undefined, undefined);
    } finally {
      await harness.cleanup();
    }
  });

  it("refreshes untouched dialog drafts when a stale cached model is replaced", async () => {
    let resolveModelState!: (state: SessionModelState) => void;
    apiMocks.fetchSessionModelState.mockReturnValue(new Promise((resolve) => {
      resolveModelState = resolve;
    }));
    apiMocks.fetchModels.mockResolvedValue([
      TIERED_MODEL,
      { id: "claude-opus-5", name: "Claude Opus 5" },
    ]);
    queryClient.setQueryData(
      queryKeys.sessionModel("session-1"),
      { model: "gpt-5.6", source: "events" } satisfies SessionModelState,
      { updatedAt: 0 },
    );

    const harness = await createReactDomHarness({ installDom: installSelectAwareDomShim });
    const { default: SessionList } = await import("./SessionList");
    await harness.render(createElement(SessionList, {
      variant: "global",
      sessions: [createSession({ sessionId: "session-1", summary: "Model session" })],
      activeSessionId: null,
      onSelectSession: vi.fn(),
      onNewSession: vi.fn(),
      showNewButton: false,
    }));

    try {
      const row = findAllByTag(harness.dom.container, "BUTTON")
        .find((candidate) => typeof getReactProps(candidate)?.onContextMenu === "function");
      if (!row) throw new Error("Session row button not found");
      await harness.act(async () => {
        getReactProps(row)?.onContextMenu?.({ preventDefault: vi.fn(), clientX: 10, clientY: 10 });
      });
      await clickButton(harness, "Change Model...");
      await waitUntilAct(
        harness.act,
        () => (harness.dom.container.textContent ?? "").includes("Change model"),
        { label: "change model dialog" },
      );

      const findPreset = (preset: string) => findAllByTag(harness.dom.container, "BUTTON")
        .find((candidate) => String(getReactProps(candidate)?.["aria-label"] ?? "")
          .startsWith(`${preset}:`));
      expect(getReactProps(findPreset("Fast"))?.["aria-pressed"]).toBe(true);

      await harness.act(async () => {
        resolveModelState({
          model: "claude-opus-5",
          contextTier: "default",
          source: "live",
        });
      });
      await waitUntilAct(
        harness.act,
        () => getReactProps(findPreset("Standard"))?.["aria-pressed"] === true,
        { label: "fresh model dialog state" },
      );
      expect(getReactProps(findPreset("Fast"))?.["aria-pressed"]).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  describe("compaction confirmation", () => {
    const CONFIRMATION = { targetModelDisplayName: "GPT-5.6", currentTokens: 156_169, targetLimit: 128_000 };
    const PROMPT_TITLE = "Compact conversation before switching?";
    const CURRENT_STATE: SessionModelState = { model: "gpt-5.6", reasoningEffort: "low", contextTier: "default", source: "live" };
    const text = (harness: { dom: { container: any } }) => harness.dom.container.textContent ?? "";

    afterEach(() => {
      // Drop unconsumed once-responses so a failing test cannot leak them into later tests.
      apiMocks.patchSessionModel.mockReset();
    });

    async function saveHighLongContext(harness: Awaited<ReturnType<typeof openModelDialog>>) {
      await waitUntilAct(harness.act, () => text(harness).includes("Long context (922K)"), { label: "model metadata" });
      await clickButton(harness, "High");
      await clickButton(harness, "Long context (922K)");
      await clickButton(harness, "Save");
      await waitUntilAct(harness.act, () => text(harness).includes(PROMPT_TITLE), { label: "compaction prompt" });
    }

    it("asks like the CLI, shows progress, then compacts and switches with the same request", async () => {
      let resolveCompaction!: (value: unknown) => void;
      apiMocks.patchSessionModel
        .mockResolvedValueOnce({ status: "confirmation_required", model: "gpt-5.6", confirmation: CONFIRMATION })
        .mockImplementationOnce(() => new Promise((resolve) => { resolveCompaction = resolve; }));
      const harness = await openModelDialog(
        { model: "gpt-5.6", reasoningEffort: "low", contextTier: "default", source: "live" },
        [TIERED_MODEL],
      );
      try {
        await saveHighLongContext(harness);
        expect(text(harness)).toContain(
          `Your conversation is using ~${(156_169).toLocaleString()} tokens, which exceeds GPT-5.6's prompt limit of ${(128_000).toLocaleString()} tokens. Compact the conversation before switching?`,
        );
        expect(text(harness)).not.toContain("Change model");

        await clickButton(harness, "Compact and switch");
        expect(apiMocks.patchSessionModel).toHaveBeenNthCalledWith(
          2,
          "session-1",
          "gpt-5.6",
          "high",
          "long_context",
          { compactionDecision: "compact" },
        );
        expect(text(harness)).toContain("Compacting conversation history (0s)");
        expect(getReactProps(findButton(harness.dom.container, "Keep current model"))?.disabled).toBe(true);
        await advanceTimersByTimeAct(harness.act, 2_000);
        expect(text(harness)).toContain("Compacting conversation history (2s)");

        await harness.act(async () => {
          resolveCompaction({ status: "applied", model: "gpt-5.6", modelId: "gpt-5.6", reasoningEffort: "high", contextTier: "long_context" });
        });
        await waitUntilAct(harness.act, () => !text(harness).includes(PROMPT_TITLE), { label: "dialog closed" });
        expect(queryClient.getQueryData(queryKeys.sessionModel("session-1"))).toEqual({
          model: "gpt-5.6",
          reasoningEffort: "high",
          contextTier: "long_context",
          source: "live",
        });
      } finally {
        await harness.cleanup();
      }
    });

    it("keeps the current model without calling the runtime again", async () => {
      apiMocks.patchSessionModel
        .mockResolvedValueOnce({ status: "confirmation_required", model: "gpt-5.6", confirmation: CONFIRMATION });
      const harness = await openModelDialog(
        { model: "gpt-5.6", reasoningEffort: "low", contextTier: "default", source: "live" },
        [TIERED_MODEL],
      );
      try {
        await saveHighLongContext(harness);
        await clickButton(harness, "Keep current model");

        expect(text(harness)).not.toContain(PROMPT_TITLE);
        expect(text(harness)).not.toContain("Change model");
        expect(apiMocks.patchSessionModel).toHaveBeenCalledTimes(1);
        expect(queryClient.getQueryData(queryKeys.sessionModel("session-1"))).toEqual(CURRENT_STATE);
      } finally {
        await harness.cleanup();
      }
    });

    it("explains that the model did not change when compaction still does not fit", async () => {
      apiMocks.patchSessionModel
        .mockResolvedValueOnce({ status: "confirmation_required", model: "gpt-5.6", confirmation: CONFIRMATION })
        .mockResolvedValueOnce({ status: "cancelled", model: "gpt-5.6" });
      const harness = await openModelDialog(
        { model: "gpt-5.6", reasoningEffort: "low", contextTier: "default", source: "live" },
        [TIERED_MODEL],
      );
      try {
        await saveHighLongContext(harness);
        await clickButton(harness, "Compact and switch");
        await waitUntilAct(
          harness.act,
          () => text(harness).includes("The conversation still doesn't fit after compacting, so the model wasn't changed."),
          { label: "cancelled message" },
        );

        expect(text(harness)).toContain("Change model");
        expect(text(harness)).not.toContain(PROMPT_TITLE);
        expect(queryClient.getQueryData(queryKeys.sessionModel("session-1"))).toEqual(CURRENT_STATE);
      } finally {
        await harness.cleanup();
      }
    });
  });

  describe("shared model preset memory", () => {
    const CLAUDE_OPUS: ModelInfo = {
      id: "claude-opus-5",
      name: "Claude Opus 5",
      supportedReasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
      capabilities: { limits: { max_context_window_tokens: 1_000_000 } },
      billing: { tokenPrices: { contextMax: 200_000, longContext: { contextMax: 1_000_000 } } },
    };
    const CLAUDE_SONNET: ModelInfo = {
      id: "claude-sonnet-5",
      name: "Claude Sonnet 5",
      supportedReasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
    };

    function seedSettings(settings: Partial<AppSettings>) {
      queryClient.setQueryData<AppSettings>(queryKeys.settings, { mcpServers: {}, ...settings });
    }

    function findTile(harness: { dom: { container: any } }, preset: string): any {
      const tile = findAllByTag(harness.dom.container, "BUTTON")
        .find((candidate) => String(getReactProps(candidate)?.["aria-label"] ?? "")
          .startsWith(`${preset}:`));
      if (!tile) throw new Error(`Preset tile not found: ${preset}`);
      return tile;
    }

    it("applies and remembers the preset", async () => {
      seedSettings({
        model: "gpt-5.6",
        modelPresets: {
          preset2: { model: "claude-opus-5", reasoningEffort: "high", contextTier: "long_context" },
        },
        lastModelPreset: "preset1",
      });
      const harness = await openModelDialog(
        { model: "gpt-5.6", reasoningEffort: "low", contextTier: "default", source: "live" },
        [TIERED_MODEL, CLAUDE_SONNET, CLAUDE_OPUS],
      );
      try {
        await waitUntilAct(
          harness.act,
          () => (harness.dom.container.textContent ?? "").includes("Claude Opus 5"),
          { label: "model metadata" },
        );

        expect(findTile(harness, "Standard").textContent).toContain("Claude Opus 5");
        await clickPresetTile(harness, "Standard");
        await clickButton(harness, "Save");
        await waitUntilAct(harness.act, () => apiMocks.patchSessionModel.mock.calls.length > 0, {
          label: "session model patch",
        });

        expect(apiMocks.patchSessionModel).toHaveBeenCalledWith("session-1", "claude-opus-5", "high", "long_context");
        await waitUntilAct(harness.act, () => apiMocks.patchSettings.mock.calls.length > 0, {
          label: "settings patch",
        });

        // Only the tier picked last is remembered; the tiers are edited in Settings › Models.
        const expected = { lastModelPreset: "preset2" };
        expect(apiMocks.patchSettings).toHaveBeenCalledWith(expected);
        expect(queryClient.getQueryData<AppSettings>(queryKeys.settings)).toMatchObject(expected);
      } finally {
        await harness.cleanup();
      }
    });

    it("drops remembered effort and context the target model cannot honor", async () => {
      seedSettings({
        modelPresets: {
          preset2: { model: "claude-sonnet-5", reasoningEffort: "xhigh", contextTier: "long_context" },
        },
      });
      const harness = await openModelDialog(
        { model: "gpt-5.6", reasoningEffort: "low", contextTier: "default", source: "live" },
        [TIERED_MODEL, CLAUDE_SONNET],
      );
      try {
        await waitUntilAct(
          harness.act,
          () => (harness.dom.container.textContent ?? "").includes("Claude Sonnet 5"),
          { label: "model metadata" },
        );

        await clickPresetTile(harness, "Standard");
        await clickButton(harness, "Save");
        await waitUntilAct(harness.act, () => apiMocks.patchSessionModel.mock.calls.length > 0, {
          label: "session model patch",
        });

        // The unsupported remembered effort is dropped (save omits it); Sonnet has no long context.
        expect(apiMocks.patchSessionModel).toHaveBeenCalledWith(
          "session-1",
          "claude-sonnet-5",
          undefined,
          undefined,
        );
      } finally {
        await harness.cleanup();
      }
    });

    it("can run a chat on any model under a tier without rewriting the tier", async () => {
      seedSettings({
        modelPresets: {
          preset1: { model: "gpt-5.6", reasoningEffort: "low", contextTier: "default" },
          preset2: { model: "claude-opus-5", reasoningEffort: "medium" },
        },
        lastModelPreset: "preset1",
      });
      apiMocks.patchSessionModel.mockResolvedValue({
        model: "claude-opus-5",
        reasoningEffort: "medium",
      });
      const harness = await openModelDialog(
        { model: "gpt-5.6", reasoningEffort: "low", contextTier: "default", source: "live" },
        [TIERED_MODEL, CLAUDE_OPUS],
      );
      try {
        await waitUntilAct(
          harness.act,
          () => (harness.dom.container.textContent ?? "").includes("Claude Opus 5"),
          { label: "model metadata" },
        );

        await selectPresetModel(harness, "Fast", "Claude Opus 5");
        await clickButton(harness, "Medium");
        await clickButton(harness, "Save");
        await waitUntilAct(harness.act, () => apiMocks.patchSessionModel.mock.calls.length > 0, {
          label: "session model patch",
        });

        expect(apiMocks.patchSessionModel).toHaveBeenCalledWith(
          "session-1",
          "claude-opus-5",
          "medium",
          "default",
        );
        // Fast stays Fast for Helm, background work and sub-agents; this chat just runs on Claude.
        expect(apiMocks.patchSettings).not.toHaveBeenCalled();
      } finally {
        await harness.cleanup();
      }
    });

    it("opens with the stored long context and cancels a preset switch without changing session or tier memory", async () => {
      seedSettings({
        modelPresets: { preset1: { model: "gpt-5.6" } },
        lastModelPreset: "preset1",
      });
      const original: SessionModelState = { model: "gpt-5.6", reasoningEffort: "high", contextTier: "long_context", source: "live" };
      const harness = await openModelDialog(
        original,
        [TIERED_MODEL, CLAUDE_OPUS],
      );
      try {
        await waitUntilAct(
          harness.act,
          () => (harness.dom.container.textContent ?? "").includes("Claude Opus 5"),
          { label: "model metadata" },
        );

        expect(getReactProps(findButton(harness.dom.container, "Long context (922K)"))?.["aria-pressed"]).toBe(true);
        expect(getReactProps(findButton(harness.dom.container, "Standard context (272K)"))?.["aria-pressed"]).toBe(false);
        await clickPresetTile(harness, "Standard");
        await clickButton(harness, "Cancel");

        expect(apiMocks.patchSessionModel).not.toHaveBeenCalled();
        expect(queryClient.getQueryData(queryKeys.sessionModel("session-1"))).toEqual(original);
        expect(harness.dom.container.textContent).not.toContain("Change model");
        expect(apiMocks.patchSettings).not.toHaveBeenCalled();
        expect(queryClient.getQueryData<AppSettings>(queryKeys.settings)).toMatchObject({
          modelPresets: { preset1: { model: "gpt-5.6" } },
          lastModelPreset: "preset1",
        });
      } finally {
        await harness.cleanup();
      }
    });

    it("saves a playbook-only change without switching the model", async () => {
      const harness = await openModelDialog(
        { model: "gpt-5.6", reasoningEffort: "low", contextTier: "default", source: "live" },
        [TIERED_MODEL],
      );
      try {
        await waitUntilAct(
          harness.act,
          () => (harness.dom.container.textContent ?? "").includes("Playbook"),
          { label: "playbook field" },
        );
        const select = findAllByTag(harness.dom.container, "SELECT")
          .find((candidate) => candidate.getAttribute("id") === "session-playbook");
        expect(select).toBeDefined();
        await harness.act(async () => {
          (getReactProps(select!)?.onChange as (event: { target: { value: string } }) => void)({ target: { value: "feature" } });
        });
        await clickButton(harness, "Save");
        await waitUntilAct(harness.act, () => apiMocks.putSessionPlaybook.mock.calls.length > 0, {
          label: "playbook put",
        });

        expect(apiMocks.putSessionPlaybook).toHaveBeenCalledWith("session-1", "feature");
        expect(apiMocks.patchSessionModel).not.toHaveBeenCalled();
        expect(queryClient.getQueryData<SessionModelState>(queryKeys.sessionModel("session-1"))?.playbook)
          .toEqual({ playbook: "feature", label: "Feature", source: "user" });
        expect(harness.dom.container.textContent).not.toContain("Change model");
      } finally {
        await harness.cleanup();
      }
    });

    it("turns Helm on without switching the model, and stays open when refused", async () => {
      apiMocks.setSessionHelm.mockRejectedValueOnce(new Error("Wait for this chat to finish first.")).mockResolvedValueOnce({ ok: true, helm: true });
      const harness = await openModelDialog(
        { model: "gpt-5.6", reasoningEffort: "low", contextTier: "default", source: "live" },
        [TIERED_MODEL],
      );
      const { container } = harness.dom;
      try {
        await waitUntilAct(harness.act, () => findAllByTag(container, "INPUT").some((input) => input.getAttribute("id") === "session-helm"));
        const helm = findAllByTag(container, "INPUT").find((input) => input.getAttribute("id") === "session-helm")!;
        await harness.act(() => (getReactProps(helm)?.onChange as (event: { target: { checked: boolean } }) => void)({ target: { checked: true } }));
        await clickButton(harness, "Save");
        await waitUntilAct(harness.act, () => container.textContent!.includes("Wait for this chat to finish first."));
        await clickButton(harness, "Save");
        await waitUntilAct(harness.act, () => !container.textContent!.includes("Change model"));
        expect(apiMocks.setSessionHelm.mock.calls).toEqual([["session-1", true], ["session-1", true]]);
        expect(apiMocks.patchSessionModel).not.toHaveBeenCalled();
      } finally {
        await harness.cleanup();
      }
    });
  });
});
