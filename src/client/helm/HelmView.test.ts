import { createElement, useEffect, type ReactNode } from "react";
import { createPath, MemoryRouter, Router, useNavigate, type To } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HELM_DRAFT_COMPOSER_KEY } from "../lib/composer-key";
import { createKeyEventDom } from "../test-modal-dialog-dom";
import { advanceTimersByTimeAct, createReactDomHarness, findAllByTag, getReactProps, waitUntilAct, type ReactDomHarness } from "../test-react-harness";
import type { HelmConversation, HelmState } from "./helm-api";
import type { HelmViewProps } from "./HelmView";
import type { Session, Task } from "../api";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient, queryKeys } from "../queryClient";
import { patchSessionQueryData } from "../hooks/queries/useSessions";
import { helmPinsQueryKey } from "./helm-pins";
import { readHelmScreen } from "./helm-screen";
import { helmBriefStatusKey } from "./thinker-api";
import { installDialogDom } from "../test-dialog-harness";

const SESSION_A = "aaaaaaaa-0000-4000-8000-000000000001";
const SESSION_B = "bbbbbbbb-0000-4000-8000-000000000002";

function conversation(overrides: Partial<HelmConversation>): HelmConversation {
  return {
    sessionId: SESSION_A,
    title: "Morning triage",
    createdAt: "2026-09-18T08:00:00.000Z",
    lastActiveAt: "2026-09-18T09:00:00.000Z",
    turnCount: 4,
    busy: false,
    lastReplyAt: null,
    replying: false,
    ...overrides,
  };
}

const SENT_DRAFT = { text: "what needs me?" };
const survey: Task = { id: "survey", title: "Roof repair", kind: "task", status: "active", notes: "",
  muted: false, deferred: false, priority: 0, order: 0, createdAt: "", updatedAt: "", activeSessionIds: [],
  sessionCount: 1, archivedSessionCount: 0, sessionLinksRevision: "1", workItems: [], pullRequests: [] };

const state = vi.hoisted(() => ({
  helm: null as unknown,
  pins: new Set<string>(),
  chatViewProps: null as Record<string, any> | null,
  chatViews: {} as Record<string, Record<string, any>>,
  chatViewMounts: 0,
}));

const device = vi.hoisted(() => ({ phone: false }));

const settings = vi.hoisted(() => ({
  refetchSessionModel: vi.fn(),
}));

const api = vi.hoisted(() => ({
  createHelmConversation: vi.fn(),
  createTaskSession: vi.fn(),
  setSessionContext: vi.fn(),
  startFreshHelm: vi.fn(),
  fetchMultiviewHistory: vi.fn(),
  patchSession: vi.fn(),
  putHelmHidden: vi.fn(),
  swapHelmPins: vi.fn(),
  sendChatMessage: vi.fn(),
  patchSettings: vi.fn(),
  sendMaterializedFirstPrompt: vi.fn(),
}));

const queryCache = vi.hoisted(() => ({
  setQueryData: vi.fn((_key: unknown, update: unknown) => {
    state.helm = typeof update === "function" ? (update as (previous: unknown) => unknown)(state.helm) : update;
  }),
  cancelQueries: vi.fn(async () => undefined),
  invalidateQueries: vi.fn(async () => undefined),
}));

vi.mock("@tanstack/react-query", async (original) => ({
  ...await original<typeof import("@tanstack/react-query")>(), useQueryClient: () => queryCache,
  useQueries: ({ queries }: { queries: unknown[] }) => queries.map(() => ({ isFetching: true })),
}));
vi.mock("../api", async () => ({
  ...await vi.importActual<typeof import("../api")>("../api"),
  createTaskSession: api.createTaskSession,
  setSessionContext: api.setSessionContext,
  sendChatMessage: api.sendChatMessage,
  patchSettings: api.patchSettings,
  patchSession: api.patchSession,
}));
vi.mock("../first-send-session-cleanup", () => ({ sendMaterializedFirstPrompt: api.sendMaterializedFirstPrompt }));
const triggers = vi.hoisted(() => ({ list: vi.fn(), act: vi.fn() }));
vi.mock("../hooks/queries/useTriggers", () => ({
  useSessionTriggersQuery: (id: string) => ({ data: triggers.list(id) }),
  useTriggerActionMutation: () => ({ mutateAsync: triggers.act }),
}));
vi.mock("../hooks/queries/useModels", () => ({ useModelsQuery: () => ({ data: [] }) }));
vi.mock("../hooks/queries/useSessionModel", () => ({
  useSessionModelQuery: () => ({ data: { model: "gpt-5.6-luna" }, isLoading: false, isFetching: false, error: null, refetch: settings.refetchSessionModel }),
}));
vi.mock("../components/SessionModelDialog", () => ({
  default: ({ sessionId, onClose }: { sessionId: string; onClose(): void }) =>
    createElement("button", { onClick: onClose }, `Editing ${sessionId}`),
}));
vi.mock("../components/ChatView", () => ({
  default: (props: Record<string, any>) => {
    state.chatViewProps = props;
    state.chatViews[props.sessionId ?? "draft"] = props;
    useEffect(() => {
      state.chatViewMounts++;
    }, []);
    return createElement("div", { "data-chat-view": "true" }, props.emptyState as ReactNode);
  },
}));
vi.mock("../useIsMobile", () => ({ useIsMobile: () => device.phone, useMediaQuery: () => !device.phone }));
vi.mock("./helm-api", async () => {
  const actual = await vi.importActual<typeof import("./helm-api")>("./helm-api");
  return {
    ...actual,
    ...api,
    createHelmConversation: (...args: unknown[]) => pinned(api.createHelmConversation(...args)),
    fetchHelmPins: vi.fn(async () => [...state.pins]),
    moveHelmPinToTop: async (id: string) => toTop(id),
    importHelmPins: async (ids: string[]) => { for (const id of ids) state.pins.add(id); },
    putHelmPin: async (id: string, pinned: boolean) => pinned ? state.pins.add(id) : state.pins.delete(id),
    useHelmStateQuery: () => ({ data: state.helm, isLoading: false, error: null }),
  };
});

/** As on the server, a Helm chat that opens is pinned on top. */
async function pinned(opened: Promise<HelmConversation>) {
  const helm = await opened;
  toTop(helm.sessionId);
  return helm;
}

function toTop(id: string) {
  state.pins = new Set([id, ...state.pins].filter((pin, index) => index === 0 || pin !== id));
}

function swapPins(a: string, b: string) {
  state.pins = new Set([...state.pins].map((id) => id === a ? b : id === b ? a : id));
}

function pin(...ids: string[]) {
  for (const id of ids) state.pins.add(id);
  queryClient.setQueryData(helmPinsQueryKey, [...state.pins]);
}

const { default: HelmView } = await import("./HelmView");
const { default: HelmPage } = await import("./HelmPage");

function helmState(overrides: Partial<HelmState>): HelmState {
  // As on the server, the phone app's current conversation is one of the open ones.
  const open = overrides.open ?? (overrides.current ? [overrides.current] : []);
  pin(...open.map(({ sessionId }) => sessionId));
  return { current: null, resumable: null, recent: [], ...overrides, open };
}

function createProps() {
  return {
    sessions: [] as Session[],
    onArchiveSession: vi.fn(),
    onDeleteSession: vi.fn(),
    onForkChat: vi.fn(),
    onReloadSession: vi.fn(),
    onMarkUnread: vi.fn(),
    onLinkToTask: vi.fn(),
    onTasksChanged: vi.fn(),
    onPendingTaskPin: vi.fn(),
    onSelectChats: vi.fn(),
    isUnread: () => false,
    exitingIds: new Set<string>(),
    tasks: [] as Task[],
    externallyInUse: new Set<string>(),
    onMessageSent: vi.fn(),
    getDraft: vi.fn((_key: string): typeof SENT_DRAFT | null => null),
    setDraft: vi.fn(),
    clearDraft: vi.fn(),
    readDraft: vi.fn((_key: string): { text: string } | null => SENT_DRAFT),
    releaseDraft: vi.fn(),
    restoreDraft: vi.fn(),
    getVoiceJob: vi.fn<HelmViewProps["getVoiceJob"]>(() => null),
    startBackgroundVoiceJob: vi.fn(async () => null),
    retryVoiceJobUpload: vi.fn(),
    reviewVoiceJob: vi.fn(),
    clearVoiceJobError: vi.fn(),
    discardVoiceRecording: vi.fn(),
    sessionReloadSignals: {},
    sessionBusySignals: { [SESSION_A]: 3 },
    sessionHistorySignals: {},
  };
}

function findButton(root: unknown, match: (props: Record<string, any>, text: string) => boolean) {
  const button = findAllByTag(root, "BUTTON").find((candidate) => match(getReactProps(candidate) ?? {}, candidate.textContent ?? ""));
  if (!button) throw new Error("button not found");
  return getReactProps(button)!;
}

describe("HelmView", () => {
  let harness: ReactDomHarness;
  let props: ReturnType<typeof createProps> & Pick<HelmViewProps, "isReplyUnread">;

  async function render(entry = "/helm") {
    await harness.render(createElement(QueryClientProvider, { client: queryClient },
      createElement(MemoryRouter, { initialEntries: [entry] }, createElement(HelmView, props))));
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    state.pins.clear();
    queryClient.setQueryData(helmPinsQueryKey, []);
    state.chatViewProps = null;
    state.chatViews = {};
    state.chatViewMounts = 0;
    triggers.list.mockReset();
    device.phone = false;
    props = createProps();
    harness = await createReactDomHarness();
  });

  // First in the file: a page imports the old browser pins only once.
  it("restores existing task pins and archives them only when nothing is being dictated", async () => {
    const { API_BASE } = await import("../api");
    const saved = new Map<string, string>();
    saved.set(`bridge:helm-pins:${API_BASE}:${SESSION_B}`, "42");
    saved.set(`bridge:helm-pins:/staging/other:${SESSION_A}`, "41");
    state.helm = helmState({ current: conversation({}) });
    queryClient.removeQueries({ queryKey: helmPinsQueryKey });
    Object.assign(window, {
      localStorage: {
        get length() { return saved.size; }, key: (i: number) => [...saved.keys()][i],
        getItem: (k: string) => saved.get(k), setItem: (k: string, v: string) => saved.set(k, v),
      },
    });
    props.sessions = [{ sessionId: SESSION_B, summary: "First estimate", runState: "idle",
      linkedTaskIds: ["survey"], triggerSummary: { count: 0, runningCount: 0, nextRunAt: null } }];
    props.tasks = [survey];
    props.externallyInUse.add(SESSION_B);
    const root = harness.dom.container;
    const panes = () => findAllByTag(root, "SECTION").map((el) => getReactProps(el)?.["aria-label"]);
    const click = (label: string, within: unknown = root) => harness.act(() => findButton(within, (p) => p["aria-label"] === label).onClick());
    await render();
    await waitUntilAct(harness.act, () => panes().length === 2);
    expect(panes()).toEqual(["Morning triage", "First estimate"]);
    const archive = "Archive chat";
    props.getVoiceJob.mockImplementation((id) => id === SESSION_B ? { composerKey: id, submitMode: "insert", status: "transcribing" } : null);
    await render();
    await click("Preview First estimate · Roof repair");
    const header = () => getReactProps(findAllByTag(root, "A").find(el => el.textContent?.includes("First estimate")))!;
    expect(header().href).toBe(`/tasks/survey/sessions/${SESSION_B}`);
    const openMenu = () => harness.act(() => header().onContextMenu({ preventDefault: vi.fn(), clientX: 90, clientY: 50 }));
    await openMenu();
    expect(root.textContent).toContain("Unlink from Task");
    await harness.act(() => findButton(root, (_, text) => text === "Archive").onClick());
    await click(archive, findAllByTag(root, "SECTION")[1]);
    expect(props.onArchiveSession).not.toHaveBeenCalled();
    await click("Close preview");
    props.getVoiceJob.mockImplementation(() => null);
    await render();
    await click(archive, findAllByTag(root, "SECTION")[1]);
    expect(props.onArchiveSession).toHaveBeenCalledWith(SESSION_B, true);
    props.exitingIds.add(SESSION_B);
    await render();
    expect(state.chatViews[SESSION_B]!.newWorkDisabled).toBe(true);
    expect(state.chatViews[SESSION_A]!.newWorkDisabled).toBe(false);
    props.exitingIds.delete(SESSION_B);
    await render();
    expect(state.chatViews[SESSION_B]).toMatchObject({ warmOnOpen: false, externallyInUse: true, emptyState: undefined, composerKey: SESSION_B });
    await click("Unpin from Multiview", findAllByTag(root, "SECTION")[1]);
    expect(panes()).toEqual(["Morning triage"]);
    for (const mutation of Object.values(api)) expect(mutation).not.toHaveBeenCalled();
  });

  it("creates the conversation with the first message and keeps the view mounted through it", async () => {
    state.helm = helmState({});
    const created = conversation({ sessionId: SESSION_B, turnCount: 0, title: null });
    let finishCreating!: (value: HelmConversation) => void;
    api.createHelmConversation.mockReturnValueOnce(new Promise((resolve) => { finishCreating = resolve; }));
    api.sendMaterializedFirstPrompt.mockResolvedValue(undefined);
    await render();
    expect(state.chatViewProps).toMatchObject({ sessionId: null, composerKey: HELM_DRAFT_COMPOSER_KEY });

    const onSessionCreated = vi.fn();
    let sent!: Promise<void>;
    await harness.act(() => {
      sent = state.chatViewProps!.onCreateAndSend("what needs me?", undefined, "interactive", "client-1", onSessionCreated);
    });
    // A refetch can name the chat before the request that is creating it returns.
    await harness.act(() => { state.helm = helmState({ current: created }); });
    await render();
    expect(state.chatViewProps).toMatchObject({ sessionId: null });
    await harness.act(async () => { finishCreating(created); await sent; });
    expect(api.createHelmConversation).toHaveBeenCalledOnce();
    expect(onSessionCreated).toHaveBeenCalledWith(SESSION_B);
    // The server applies the New chats choice, including effort and context.
    expect(api.createHelmConversation).toHaveBeenCalledWith();
    expect(api.sendMaterializedFirstPrompt).toHaveBeenCalledWith({
      sessionId: SESSION_B,
      prompt: "what needs me?",
      attachments: undefined,
      mode: "interactive",
      clientMessageId: "client-1",
    });
    expect((state.helm as HelmState).current?.sessionId).toBe(SESSION_B);
    expect(props.releaseDraft).toHaveBeenCalledWith(HELM_DRAFT_COMPOSER_KEY, SENT_DRAFT);
    expect(props.restoreDraft).not.toHaveBeenCalled();
    // The chat that holds the pending first message is the same instance, now on the new Helm.
    expect(state.chatViewProps).toMatchObject({ sessionId: SESSION_B });
    expect(state.chatViewMounts).toBe(1);
  });

  it("puts a refused first message back in the fresh-Helm draft", async () => {
    state.helm = helmState({});
    api.createHelmConversation.mockResolvedValue(conversation({ sessionId: SESSION_B, turnCount: 0, title: null }));
    api.sendMaterializedFirstPrompt.mockRejectedValue(new Error("refused"));
    await render();

    await expect(harness.act(() => state.chatViewProps!.onCreateAndSend("what needs me?"))).rejects.toThrow("refused");
    expect(props.restoreDraft).toHaveBeenCalledWith(HELM_DRAFT_COMPOSER_KEY, SENT_DRAFT);
  });

  it("keeps a recording made before any conversation exists inside Helm", async () => {
    state.helm = helmState({});
    api.createHelmConversation.mockResolvedValue(conversation({ sessionId: SESSION_B, turnCount: 0 }));
    await render();
    const audio = { size: 1 } as Blob;
    await harness.act(() => state.chatViewProps!.onSubmitVoiceCapture({ composerKey: HELM_DRAFT_COMPOSER_KEY, audio, submitMode: "autosend" }));
    expect(props.startBackgroundVoiceJob).toHaveBeenCalledWith({ composerKey: SESSION_B, audio, submitMode: "autosend" });

    // Joining typed text starts no conversation: sending the whole message does that.
    api.createHelmConversation.mockClear();
    await harness.act(() => state.chatViewProps!.onSubmitVoiceCapture({ composerKey: HELM_DRAFT_COMPOSER_KEY, audio, submitMode: "insert" }));
    expect(api.createHelmConversation).not.toHaveBeenCalled();
    expect(props.startBackgroundVoiceJob).toHaveBeenLastCalledWith({ composerKey: HELM_DRAFT_COMPOSER_KEY, audio, submitMode: "insert" });
  });

  it("offers the way back after opening fresh, and resumes it", async () => {
    const earlier = conversation({});
    state.helm = helmState({ resumable: earlier, recent: [earlier] });
    await render();
    const resume = findButton(harness.dom.container, (_props, text) => text.includes("Pick up where you left off"));
    await harness.act(() => resume.onClick());
    await waitUntilAct(harness.act, () => state.chatViewProps?.sessionId === SESSION_A);
    expect(api.patchSession).toHaveBeenCalledWith(SESSION_A, { archived: false });
  });

  it("starts as an ordinary Helm chat with the chat mic", async () => {
    state.helm = helmState({ current: conversation({}) });
    await render();
    expect(state.chatViewProps).toMatchObject({
      sessionId: SESSION_A,
      composerKey: SESSION_A,
      busySignal: 3,
      onCreateAndSend: undefined,
      hideVoiceInput: false,
      composerPlaceholder: "Ask Helm…",
    });
    expect(props.getVoiceJob).toHaveBeenCalledWith(SESSION_A);
  });

  it.each([false, true])("opens another Helm beside the current one (phone: %s)", async (phone) => {
    device.phone = phone;
    const current = conversation({});
    state.helm = helmState({ current });
    const created = conversation({ sessionId: SESSION_B, turnCount: 0, title: null, createdAt: "2026-09-18T10:00:00.000Z" });
    api.createHelmConversation.mockResolvedValue(created);
    await harness.cleanup();
    harness = await createReactDomHarness({ installDom: installDialogDom });
    await render();

    const header = findAllByTag(harness.dom.container, "HEADER")[0];
    const add = findButton(header, (buttonProps) => buttonProps["aria-label"] === "New Helm");
    await harness.act(() => add.onClick());
    await waitUntilAct(harness.act, () => (state.helm as HelmState).open.length === 2);

    expect(api.startFreshHelm).not.toHaveBeenCalled();
    expect((state.helm as HelmState).open.map((entry) => entry.sessionId)).toEqual([SESSION_A, SESSION_B]);
    expect(api.setSessionContext).not.toHaveBeenCalled();
    props.tasks = [survey];
    await render();
    const click = (label: string) => findButton(harness.dom.container, (_, text) => text === label).onClick();
    await harness.act(() => {
      click("Start in a task");
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Filter tasks");
    });
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Filter tasks");
    // Top matching task is already armed so pressing Enter proceeds immediately.
    const filterInput = findAllByTag(harness.dom.container, "INPUT")
      .find((node) => getReactProps(node)?.["aria-label"] === "Filter tasks")!;
    await harness.act(() => getReactProps(filterInput)!.onKeyDown({
      key: "Enter", preventDefault: vi.fn(), nativeEvent: { isComposing: false },
    }));
    expect(api.setSessionContext).toHaveBeenCalledWith(SESSION_B, { taskId: survey.id });
    expect(api.createTaskSession).not.toHaveBeenCalled();
    expect(props.onPendingTaskPin).toHaveBeenCalledWith(SESSION_B);
    expect(props.releaseDraft).not.toHaveBeenCalled();
    expect(api.sendChatMessage).not.toHaveBeenCalled();
  });

  it("opens the brief over the chats, keeps a half-written answer when closed, and closes to show an asked chat", async () => {
    state.helm = helmState({ current: conversation({}) });
    queryClient.setQueryData(helmBriefStatusKey, { runId: "run-1", seen: false, running: false });
    let go!: (to: string) => void;
    const Address = () => { const navigate = useNavigate(); go = (to) => void navigate(to); return null; };
    await harness.render(createElement(QueryClientProvider, { client: queryClient }, createElement(MemoryRouter, { initialEntries: ["/dashboard/home"] },
      createElement(Address), createElement(HelmPage, { briefRoute: true, brief: createElement("textarea"), talk: createElement(HelmView, props) }))));
    const { container } = harness.dom;
    const toggle = () => findButton(container, (_props, text) => text === "Brief");
    const dialog = () => findAllByTag(container, "DIV").find((el) => getReactProps(el)?.["aria-label"] === "Helm's brief");
    const chats = () => getReactProps(findAllByTag(container, "SECTION").find((el) => getReactProps(el)?.["aria-label"] === "Talk to Helm"))!;
    const answer = findAllByTag(container, "TEXTAREA")[0];
    expect(toggle()["aria-label"]).toBe("Open Helm's brief, new");
    expect(dialog()).toBeUndefined();
    await harness.act(() => toggle().onClick());
    expect(dialog()).toBeDefined();
    expect([chats().inert, readHelmScreen().briefOpen]).toEqual([true, true]);
    await harness.act(() => findButton(container, (p) => p["aria-label"] === "Close brief").onClick());
    expect(dialog()).toBeUndefined();
    expect(findAllByTag(container, "TEXTAREA")[0]).toBe(answer);
    await harness.act(() => toggle().onClick());
    await harness.act(() => go(`/helm?c=${SESSION_A}`));
    expect(dialog()).toBeUndefined();
    expect(state.chatViewMounts).toBe(1);
  });

  it("shows open Helms side by side; only the pane being worked in owns the page and the microphone", async () => {
    const first = conversation({});
    const second = conversation({ sessionId: SESSION_B, title: "Dealer quotes", createdAt: "2026-09-18T08:30:00.000Z", lastActiveAt: "2026-09-18T08:45:00.000Z" });
    state.helm = helmState({ current: first, open: [first, second] });
    await render();

    const a = state.chatViews[SESSION_A]!;
    const b = state.chatViews[SESSION_B]!;
    // A pane that appears must not take the keyboard from the one being typed in.
    expect([a.autoFocusComposer, b.autoFocusComposer]).toEqual([false, false]);
    expect([a.followTail, b.followTail]).toEqual([true, true]);
    expect([a.urlOwner, b.urlOwner]).toEqual([true, false]);
    expect([a.hideVoiceInput, b.hideVoiceInput]).toEqual([false, true]);

    const paneB = findAllByTag(harness.dom.container, "SECTION").find((section) => getReactProps(section)?.["aria-label"] === "Dealer quotes")!;
    const bar = findAllByTag(paneB, "DIV").find(el => getReactProps(el)?.["data-helm-bar"])!;
    const target = { closest: (selector: string) => selector === "[data-helm-bar]" ? bar : null };
    await harness.act(() => getReactProps(paneB)!.onPointerDownCapture({ target }));
    expect(state.chatViews[SESSION_A]!.urlOwner).toBe(true);
    await harness.act(() => getReactProps(paneB)!.onClick({ target, type: "click" }));
    expect([state.chatViews[SESSION_A]!.urlOwner, state.chatViews[SESSION_B]!.urlOwner]).toEqual([false, true]);

    const archive = findButton(paneB, (buttonProps) => buttonProps["aria-label"] === "Archive chat");
    await harness.act(() => archive.onClick());
    expect(props.onArchiveSession).toHaveBeenCalledWith(SESSION_B, true);
  });

  it("hides a chat, opens it from the list without unhiding it, and never sends the fresh composer to it", async () => {
    await harness.cleanup();
    harness = await createReactDomHarness({ installDom: installDialogDom });
    const chat = conversation({});
    state.helm = helmState({ current: chat, open: [chat] });
    api.putHelmHidden.mockImplementation(async (id: string, until: string | null) => until ? { [id]: until } : {});
    api.createHelmConversation.mockResolvedValue(conversation({ sessionId: SESSION_B, turnCount: 0 }));
    await render();
    const root = harness.dom.container;
    const click = async (label: string) => {
      await harness.act(() => findButton(root, (p, text) => p["aria-label"] === label || text.startsWith(label))
        .onClick({ currentTarget: { getBoundingClientRect: () => ({ left: 0, bottom: 0 }) } }));
      await render();
    };
    const panes = () => findAllByTag(root, "SECTION").map(el => getReactProps(el)?.["aria-label"]);

    const before = Date.now();
    await click("Hide Morning triage until…");
    await click("1 day");
    const [id, until] = api.putHelmHidden.mock.calls[0]!;
    expect(id).toBe(SESSION_A);
    expect((Date.parse(until) - before) / 3_600_000).toBeCloseTo(24, 0);
    expect(panes()).toEqual(["New Helm"]);

    await harness.act(() => state.chatViews.draft!.onSubmitVoiceCapture({ composerKey: HELM_DRAFT_COMPOSER_KEY, audio: { size: 1 }, submitMode: "autosend" }));
    expect(api.createHelmConversation).toHaveBeenCalledOnce();
    state.pins.delete(SESSION_B);
    state.helm = helmState({ current: chat, open: [chat], hidden: { [SESSION_A]: until } });
    await render();

    await click("1 hidden chat");
    await click("Morning triage");
    expect(panes()).toEqual(["New Helm", "Morning triage"]);
    expect(api.putHelmHidden).toHaveBeenCalledOnce();
    await click("Close preview");
    await click("1 hidden chat");
    await click("Show Morning triage now");
    expect(api.putHelmHidden).toHaveBeenLastCalledWith(SESSION_A, null);
    expect(panes()).toEqual(["Morning triage"]);
  });

  it("opens a chat at the top and moves the rest down; a swap moves only the two chosen", async () => {
    await harness.cleanup();
    harness = await createReactDomHarness({ installDom: installDialogDom });
    const open = Array.from("ABCDEFG", (id) => conversation({ sessionId: id, title: id, preview: { text: `Reply ${id}`, tone: "normal" }, waiting: id === "G" }));
    state.helm = helmState({ open });
    const root = harness.dom.container;
    const panes = () => findAllByTag(root, "SECTION");
    const labels = () => panes().map((pane) => getReactProps(pane)?.["aria-label"]).join("");
    await render();
    const list = panes()[5];
    expect(labels()).toBe("ABCDEOverflow");
    expect(list.textContent).toContain("Reply G");
    api.swapHelmPins.mockImplementation(async (a, b) => swapPins(a, b));
    const drop = async (from: string, to: string) => {
      await harness.act(() => findButton(root, props => props["aria-label"] === `Rearrange ${from}`).onClick());
      await harness.act(() => findButton(root, (_, text) => text === to).onClick());
    };
    const upload = vi.spyOn(panes()[1], "querySelector").mockReturnValue({ dataset: { draftInFlight: "busy" } });
    await drop("G", "2B");
    await drop("B", "7G");
    expect(labels()).toBe("ABCDEOverflow");
    upload.mockRestore();
    await drop("G", "2B");
    await waitUntilAct(harness.act, () => labels() === "AGCDEOverflow");
    expect(list.textContent).toContain("Reply B");
    expect(state.chatViews.A!.urlOwner).toBe(true);
    expect(state.chatViewMounts).toBe(6);

    // The pane in use would be pushed out, and the chat that was opened takes its focus.
    await harness.act(() => getReactProps(panes()[4])!.onClick({ type: "focus", target: { closest: () => null } }));
    expect(state.chatViews.E!.urlOwner).toBe(true);
    await harness.act(() => findButton(list, (_, text) => text.includes("Reply B")).onClick());
    await waitUntilAct(harness.act, () => labels() === "BAGCDOverflow" && state.chatViews.B!.urlOwner);

    // Swapping the pane in use for an overflow chat keeps the focus in that place.
    await drop("B", "7F");
    await waitUntilAct(harness.act, () => labels() === "FAGCDOverflow" && state.chatViews.F!.urlOwner);
    expect([...state.pins].join("")).toBe("FAGCDEB");

    api.createHelmConversation.mockResolvedValue(conversation({ sessionId: "N", title: "N" }));
    await harness.act(() => findButton(root, (p) => p["aria-label"] === "New Helm").onClick());
    await waitUntilAct(harness.act, () => labels() === "NFAGCOverflow" && state.chatViews.N!.urlOwner);
    expect([...state.pins].join("")).toBe("NFAGCDEB");

    await harness.act(() => findButton(list, p => p["aria-label"]?.startsWith("Preview E")).onClick());
    expect(state.chatViews.E!.urlOwner).toBe(true);
    await harness.act(() => findButton(root, p => p["aria-label"] === "Close preview").onClick());
    expect(labels()).toBe("NFAGCOverflow");
    expect(state.chatViews.N!.urlOwner).toBe(true);
  });

  it("follows another device's arrangement, but keeps the pane that holds an unsent image", async ({ onTestFinished }) => {
    await harness.cleanup();
    harness = await createReactDomHarness({ installDom: installDialogDom });
    state.helm = helmState({ open: Array.from("ABCDEFG", (id) => conversation({ sessionId: id, title: id })) });
    const panes = () => findAllByTag(harness.dom.container, "SECTION");
    const labels = () => panes().map((pane) => getReactProps(pane)?.["aria-label"]).join("");
    const arrive = async (order: string) => {
      queryClient.setQueryData(helmPinsQueryKey, [...order]);
      await render();
    };
    await render();
    expect(state.chatViewMounts).toBe(5);
    await arrive("GFEDABC");
    expect(labels()).toBe("GFEDAOverflow");
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const upload = vi.spyOn(panes()[4], "querySelector").mockReturnValue({ dataset: { draftInFlight: "image" } });
    await arrive("GFEDCBA");
    expect(labels()).toBe("GFEDAOverflow");
    upload.mockRestore();
    await advanceTimersByTimeAct(harness.act, 2_000);
    expect(labels()).toBe("GFEDCOverflow");
  });

  it("puts a swap back when the server refuses it", async () => {
    await harness.cleanup();
    harness = await createReactDomHarness({ installDom: installDialogDom });
    state.helm = helmState({ open: Array.from("ABCDEFG", (id) => conversation({ sessionId: id, title: id })) });
    api.swapHelmPins.mockRejectedValueOnce(new Error("This chat is no longer in Multiview."));
    await render();
    await harness.act(() => findButton(harness.dom.container, (p) => p["aria-label"] === "Rearrange A").onClick());
    await harness.act(() => findButton(harness.dom.container, (_, text) => text === "7G").onClick());
    await waitUntilAct(harness.act, () => harness.dom.container.textContent!.includes("no longer in Multiview"));
    await waitUntilAct(harness.act, () => findAllByTag(harness.dom.container, "SECTION")
      .map((pane) => getReactProps(pane)?.["aria-label"]).join("") === "ABCDEOverflow");
  });

  it("gives a Helm chat the menu of any other chat, and brings any archived one back", async ({ onTestFinished }) => {
    await harness.cleanup();
    harness = await createReactDomHarness({ installDom: installDialogDom });
    const chat = conversation({ chat: { runState: "idle", eventLogSizeBytes: 2048 } });
    const other = conversation({ sessionId: SESSION_B, title: "Dealer quotes" });
    state.helm = helmState({ current: chat, open: [chat, other] });
    const confirm = vi.fn(() => false);
    Object.assign(window, { confirm });
    onTestFinished(() => { Reflect.deleteProperty(window, "confirm"); });
    props.tasks = [survey];
    await render();
    const root = harness.dom.container;
    const panes = () => findAllByTag(root, "SECTION").map((el) => getReactProps(el)?.["aria-label"]);
    const open = () => harness.act(() => findButton(root, (p) => p["data-chat-header"] === SESSION_A)
      .onContextMenu({ preventDefault: vi.fn(), clientX: 90, clientY: 50 }));
    const pick = (label: string) => harness.act(() => findButton(root, (_, text) => text === label).onClick());
    await open();
    const items = findAllByTag(root, "BUTTON").map((button) => button.textContent);
    expect(items).toEqual(expect.arrayContaining(["Select", "Unpin from Multiview", "Hide until…", "Reload MCPs", "Fork", "Archive", "Link to Task…", "Delete"]));
    await pick("Fork");
    expect(props.onForkChat).toHaveBeenCalledWith(SESSION_A, undefined);
    await open();
    await pick("Delete");
    expect(confirm).toHaveBeenCalledOnce();
    expect(props.onDeleteSession).not.toHaveBeenCalled();
    await open();
    await pick("Change Model...");
    expect(root.textContent).toContain(`Editing ${SESSION_A}`);

    await open();
    const recording = vi.spyOn(findAllByTag(root, "SECTION")[0], "querySelector").mockReturnValue({ dataset: { draftInFlight: "busy" } });
    await pick("Unpin from Multiview");
    expect(panes()).toHaveLength(2);
    recording.mockRestore();
    await pick("Unpin from Multiview");
    await waitUntilAct(harness.act, () => panes().length === 1);
    expect(panes()).toEqual(["Dealer quotes"]);
    expect(findAllByTag(root, "HEADER")[0]!.textContent).toMatch(/^(Brief)?Dealer quotes/);
    const estimate: Session = { sessionId: "cccccccc-0000-4000-8000-000000000003", summary: "First estimate", archived: true,
      archivedAt: "2026-09-18T09:00:00.000Z", linkedTaskIds: ["survey"], triggerSummary: { count: 0, runningCount: 0, nextRunAt: null } };
    api.fetchMultiviewHistory.mockResolvedValue([estimate]);
    await harness.act(() => findButton(root, (p) => p["aria-label"] === "Multiview history").onClick());
    await waitUntilAct(harness.act, () => root.textContent!.includes("Roof repair · Archived"));
    // A live update visits every cached list, this one included.
    expect(() => patchSessionQueryData(queryClient, [estimate.sessionId], { summary: "First estimate" })).not.toThrow();
    api.patchSession.mockImplementation(async () => { props.sessions = [{ ...estimate, archived: false }]; });
    await harness.act(() => findButton(root, (p) => p["aria-label"] === "Bring back First estimate").onClick());
    await waitUntilAct(harness.act, () => state.pins.has(estimate.sessionId));
    expect(api.patchSession).toHaveBeenCalledWith(estimate.sessionId, { archived: false });
    await render();
    expect(panes()).toEqual(["Dealer quotes", "First estimate"]);
  });

  it("deletes a chat nobody has written in, and asks first only about something unsent", async ({ onTestFinished }) => {
    const chat = conversation({});
    state.helm = helmState({ current: chat, open: [chat, conversation({ sessionId: SESSION_B, title: null, turnCount: 0, unused: true })] });
    const confirm = vi.fn(() => false);
    Object.assign(window, { confirm });
    onTestFinished(() => { Reflect.deleteProperty(window, "confirm"); });
    await render();
    const root = harness.dom.container;
    const buttons = (label: string) => findAllByTag(root, "BUTTON").filter((el) => getReactProps(el)?.["aria-label"] === label);
    expect([buttons("Archive chat").length, buttons("Delete chat").length]).toEqual([1, 1]);
    const remove = () => harness.act(() => getReactProps(buttons("Delete chat")[0])!.onClick());
    props.readDraft.mockImplementation((key) => key === SESSION_B ? { text: "Compare the quotes" } : null);
    await remove();
    expect(confirm).toHaveBeenCalledOnce();
    expect(props.onDeleteSession).not.toHaveBeenCalled();
    props.readDraft.mockImplementation(() => null);
    props.getVoiceJob.mockImplementation((id) => id === SESSION_B ? { composerKey: id, submitMode: "insert", status: "error" } : null);
    await remove();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(props.onDeleteSession).not.toHaveBeenCalled();
    props.getVoiceJob.mockImplementation(() => null);
    await remove();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(props.onDeleteSession).toHaveBeenCalledWith(SESSION_B, { ifEmpty: true });
    await harness.act(() => findButton(root, (p) => p["data-chat-header"] === SESSION_B)
      .onContextMenu({ preventDefault: vi.fn(), clientX: 90, clientY: 50 }));
    const items = findAllByTag(root, "BUTTON").map((button) => button.textContent);
    expect(items).toContain("Delete");
    expect(items).not.toContain("Archive");
  });

  it("offers no composer until both the pins and the open chats have loaded", async () => {
    const { fetchHelmPins } = await import("./helm-api");
    let loadPins!: (ids: string[]) => void;
    vi.mocked(fetchHelmPins).mockReturnValueOnce(new Promise((resolve) => { loadPins = resolve; }));
    state.helm = helmState({ open: [conversation({})] });
    queryClient.removeQueries({ queryKey: helmPinsQueryKey });
    await render();
    expect(state.chatViewMounts).toBe(0);
    await harness.act(async () => loadPins([SESSION_A]));
    await waitUntilAct(harness.act, () => state.chatViewMounts > 0);
    expect(Object.keys(state.chatViews)).toEqual([SESSION_A]);
  });

  it("keeps an unsent Helm draft on failure and carries it into the new pinned task chat on retry", async () => {
    state.helm = helmState({});
    props.tasks = [survey];
    props.sessions = [{ sessionId: SESSION_B, linkedTaskIds: [survey.id], runState: "idle",
      triggerSummary: { count: 0, runningCount: 0, nextRunAt: null } }];
    let refuse!: (error: Error) => void;
    api.createTaskSession.mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; })).mockResolvedValueOnce(SESSION_B);
    await harness.cleanup();
    harness = await createReactDomHarness({ installDom: installDialogDom });
    await render();
    const click = (label: string) => harness.act(() => findButton(harness.dom.container, (_, text) => text === label).onClick());
    await click("Start in a task");
    expect(api.createTaskSession).not.toHaveBeenCalled();
    await click(survey.title);
    expect(state.chatViewProps!.newWorkDisabled).toBe(true);
    await harness.act(() => refuse(new Error("No capacity")));
    expect(harness.dom.container.textContent).toContain("No capacity");
    expect(props.releaseDraft).not.toHaveBeenCalled();
    await click("Start in a task");
    await click(survey.title);
    await waitUntilAct(harness.act, () => !!state.chatViews[SESSION_B]);
    expect(api.createTaskSession).toHaveBeenCalledWith(survey.id, { waitForCreation: true });
    expect(api.createHelmConversation).not.toHaveBeenCalled();
    expect(state.pins.has(SESSION_B)).toBe(true);
    expect(props.restoreDraft).toHaveBeenCalledWith(SESSION_B, SENT_DRAFT);
    expect(props.releaseDraft).toHaveBeenCalledWith(HELM_DRAFT_COMPOSER_KEY, SENT_DRAFT);
  });

  it("banners a pinned chat's unread completed reply, not mid-turn activity or an empty idle", async () => {
    device.phone = true;
    pin(SESSION_B);
    const current = conversation({});
    const old = "2026-09-18T09:00:00.000Z";
    const progress = "2026-09-18T09:05:00.000Z";
    const done = "2026-09-18T09:10:00.000Z";
    state.helm = helmState({ current, pinnedReplyAt: { [SESSION_B]: old } });
    const chat = { sessionId: SESSION_B, summary: "Forecast", triggerSummary: { count: 0, runningCount: 0, nextRunAt: null } };
    const banner = () => findAllByTag(harness.dom.container, "BUTTON").find(b => b.textContent === "Forecast replied");
    props.isReplyUnread = pane => !!pane.lastReplyAt;
    props.sessions = [{ ...chat, runState: "idle", lastVisibleActivityAt: old }];
    await render(`/helm?c=${SESSION_A}`);
    expect(banner()).toBeUndefined();
    props.sessions = [{ ...chat, runState: "busy", lastVisibleActivityAt: progress }];
    await render();
    expect(banner()).toBeUndefined();
    props.sessions = [{ ...chat, runState: "idle", lastVisibleActivityAt: progress }];
    await render();
    expect(banner()).toBeUndefined();

    props.isReplyUnread = undefined;
    state.helm = helmState({ current, pinnedReplyAt: { [SESSION_B]: done } });
    await render();
    expect(banner()).toBeUndefined();
    props.isReplyUnread = pane => pane.lastReplyAt === done;
    await render();
    expect(banner()).toBeDefined();
    props.isReplyUnread = () => false;
    await render();
    expect(banner()).toBeUndefined();
    props.isReplyUnread = () => true;
    await render();
    expect(banner()).toBeUndefined();
    state.helm = helmState({ current, pinnedReplyAt: { [SESSION_B]: "2026-09-18T09:15:00.000Z" } });
    await render();
    await harness.act(() => getReactProps(banner())!.onClick());
    expect(state.chatViewProps?.sessionId).toBe(SESSION_B);
    expect(banner()).toBeUndefined();
  });

  it("opens a loading pin in its task without replaying the desktop pane link", async () => {
    state.helm = helmState({ current: conversation({}) });
    pin(SESSION_B);
    props.tasks = [{ ...survey, activeSessionIds: [SESSION_B] }];
    const paths: string[] = [];
    const createHref = (to: To) => typeof to === "string" ? to : createPath(to);
    const navigator = {
      createHref, go: vi.fn(), push: (to: To) => paths.push(createHref(to)),
      replace: (to: To) => {
        expect(paths).toEqual([]);
        paths.push(createHref(to));
      },
    };
    // Hold the old location while the router's transition is pending.
    const show = () => harness.render(createElement(QueryClientProvider, { client: queryClient },
      createElement(Router, { navigator, location: `/helm?c=${SESSION_B}` }, createElement(HelmView, props))));
    await show();
    const root = harness.dom.container;
    await harness.act(() => findButton(root, p => p["data-chat-header"] === SESSION_B).onClick());
    const title = findAllByTag(root, "A").find(el => getReactProps(el)?.["data-chat-header"] === SESSION_B);
    await harness.act(() => getReactProps(title)!.onClick({ button: 0, preventDefault: vi.fn() }));
    await show();
    expect(paths).toEqual(["/helm", `/tasks/survey/sessions/${SESSION_B}`]);
  });

  it.each([false, true])("lets a chat that did not load leave Multiview from its menu (phone: %s)", async (phone) => {
    device.phone = phone;
    state.helm = helmState({ current: conversation({}) });
    pin(SESSION_B);
    await render();
    const root = harness.dom.container;
    await harness.act(() => findButton(root, (p) => p["data-chat-header"] === SESSION_B)
      .onContextMenu({ preventDefault: vi.fn(), clientX: 90, clientY: 50 }));
    const items = findAllByTag(root, "BUTTON").map((button) => button.textContent);
    expect(items).toEqual(expect.arrayContaining(["Copy Session ID", "Unpin from Multiview", "Hide until…"]));
    expect(items).not.toContain("Fork");
    await harness.act(() => findButton(root, (_, text) => text === "Unpin from Multiview").onClick());
    await waitUntilAct(harness.act, () => !queryClient.getQueryData<string[]>(helmPinsQueryKey)?.includes(SESSION_B));
  });

  it("waits for a linked phone pin rather than offering the open Helm's composer", async () => {
    const { fetchHelmPins } = await import("./helm-api");
    device.phone = true;
    state.helm = helmState({ current: conversation({}), recent: [conversation({ sessionId: SESSION_B })] });
    let resolve!: (ids: string[]) => void;
    vi.mocked(fetchHelmPins).mockReturnValueOnce(new Promise<string[]>((done) => { resolve = done; }));
    queryClient.removeQueries({ queryKey: helmPinsQueryKey });
    await render(`/helm?c=${SESSION_B}`);
    expect(state.chatViewProps).toBeNull();
    await harness.act(() => resolve([SESSION_B]));
    await waitUntilAct(harness.act, () => state.chatViewProps?.sessionId === SESSION_B);
  });

  it("binds monitoring to the opener through focus changes, a last pause and a pane closing", async () => {
    await harness.cleanup();
    harness = await createReactDomHarness({ installDom: installDialogDom });
    const first = conversation({});
    const second = conversation({ sessionId: SESSION_B, title: "Road conditions" });
    state.helm = helmState({ open: [first, second] });
    const base = { then: "worker", prompt: "Check", runCount: 0, when: { kind: "every", seconds: 300 } };
    const a = { ...base, id: "a", sessionId: SESSION_A, name: "Forecast", status: "active", canPause: true, canResume: false };
    const b = ["active", "running", "expired"].map((status) => ({
      ...base, id: `b-${status}`, sessionId: SESSION_B, name: `Road ${status}`, status, canCancel: status === "active",
    }));
    triggers.list.mockImplementation((id) => ({ triggers: id === SESSION_A ? [a] : b }));
    await render();
    const root = harness.dom.container;
    const panes = findAllByTag(root, "SECTION");
    const monitor = (pane: unknown) => findAllByTag(pane, "BUTTON").find((el) => getReactProps(el)?.["aria-label"]?.startsWith("Monitoring:"));
    const click = (label: string) => harness.act(() => findButton(root, (p, text) => text === label || p["aria-label"] === label).onClick());
    const open = (pane: unknown) => {
      const button = monitor(pane)!;
      const siblings = findAllByTag(button.parentNode, "BUTTON");
      expect(getReactProps(siblings[siblings.indexOf(button) + 1])?.["aria-label"]).toBe("Unpin from Multiview");
      return harness.act(() => getReactProps(button)!.onClick({ currentTarget: button }));
    };
    expect(panes.map((pane) => monitor(pane)?.textContent)).toEqual(["1", "2"]);
    await open(panes[0]);
    await harness.act(() => getReactProps(panes[1])!.onFocusCapture({ target: { closest: () => null } }));
    expect(root.textContent).not.toContain("Road active");
    await click("Pause");
    expect(triggers.act).toHaveBeenLastCalledWith({ action: "pause", id: "a" });
    Object.assign(a, { status: "paused", canPause: false, canResume: true });
    await render();
    await click("Close triggers");
    expect(panes.map((pane) => monitor(pane)?.textContent)).toEqual(["0", "2"]);
    await open(panes[0]);
    await click("Resume");
    expect(triggers.act).toHaveBeenLastCalledWith({ action: "resume", id: "a" });
    state.pins.delete(SESSION_A);
    state.helm = helmState({ open: [second] });
    await render();
    expect(root.textContent).not.toContain("Forecast");
    expect(root.textContent).not.toContain("Road expired");
    await open(root);
    expect(root.textContent).toContain("Road expired");
    await harness.act(() => findButton(root, (_, text) => text.startsWith("Road active")).onClick());
    await click("More");
    await click("Cancel trigger");
    expect(triggers.act).toHaveBeenLastCalledWith({ action: "cancel", id: "b-active" });
    b.length = 0;
    await render();
    expect(monitor(root)).toBeUndefined();
    expect(root.textContent).toContain("No triggers.");
  });

  it("opens the referenced pane with its own empty composer, not another Helm's draft or starters", async () => {
    const first = conversation({});
    const card = { section: "Watching", title: "Ferry service", details: ["Seasonal timetable"], sources: ["https://example.com/ferry"] };
    const next = conversation({ sessionId: SESSION_B, title: null, turnCount: 0, card });
    state.helm = helmState({ current: first });
    props.getDraft.mockImplementation((key) => key === SESSION_A ? SENT_DRAFT : null);
    api.createHelmConversation.mockResolvedValue(next);
    const { AskHelm } = await import("./AskHelm");
    await harness.render(createElement(MemoryRouter, { initialEntries: ["/dashboard/home"] },
      createElement(AskHelm, { card }), createElement(HelmView, props)));
    const ask = findButton(harness.dom.container, (p) => p["aria-label"] === "Ask Helm about Ferry service");
    await harness.act(() => ask.onClick());
    await waitUntilAct(harness.act, () => state.chatViews[SESSION_B]?.urlOwner === true);
    expect(api.createHelmConversation).toHaveBeenCalledWith({ card });
    const panes = findAllByTag(harness.dom.container, "SECTION");
    const a = panes.find((pane) => getReactProps(pane)?.["aria-label"] === first.title)!;
    const b = panes.find((pane) => getReactProps(pane)?.["aria-label"] === card.title)!;
    expect(b.textContent).toContain("Attached card");
    expect(b.textContent).toContain(card.details[0]);
    expect(b.textContent).toContain(card.sources[0]);
    expect(a.textContent).not.toContain(card.title);
    expect(state.chatViews[SESSION_B]).toMatchObject({ composerKey: SESSION_B, draft: null, urlOwner: true });
    expect(state.chatViews[SESSION_A]!.draft).toEqual(SENT_DRAFT);
    expect(api.sendChatMessage).not.toHaveBeenCalled();
  });

  it("reopens the right card and dismisses it without leaving zoom or resetting the composer", async () => {
    await harness.cleanup();
    const keys = createKeyEventDom();
    harness = await createReactDomHarness({ installDom: keys.installDom });
    const card = { section: "Watching", title: "Ferry service", details: ["Seasonal timetable"], sources: ["https://example.com/ferry"] };
    const first = conversation({ card: { ...card, title: "Train service" } });
    const next = conversation({ sessionId: SESSION_B, title: "Last departure", card });
    state.helm = helmState({ current: first, open: [first, next] });
    props.getDraft.mockReturnValue(SENT_DRAFT);
    await render();
    const root = harness.dom.container;
    const pane = findAllByTag(root, "SECTION").find((el) => getReactProps(el)?.["aria-label"] === next.title)!;
    const mounts = state.chatViewMounts;
    await harness.act(() => findButton(pane, p => p["aria-label"] === "Preview Last departure · Helm").onClick());
    const preview = () => findAllByTag(pane, "DIV").find(el => getReactProps(el)?.role === "dialog");
    expect(getReactProps(findAllByTag(preview(), "A")[0])?.href).toBe(`/sessions/${SESSION_B}`);
    expect(state.chatViews[SESSION_B]!.urlOwner).toBe(true);
    const view = findButton(pane, (p) => p["aria-label"] === `View original card: ${card.title}`);
    const dialog = () => findAllByTag(root, "DIV").find(el => getReactProps(el)?.role === "dialog" && el !== preview());
    await harness.act(() => view.onClick());
    expect(dialog()?.textContent).toContain(card.title);
    expect(dialog()?.textContent).toContain(card.details[0]);
    expect(findAllByTag(dialog(), "DETAILS")[0]?.textContent).toContain(card.sources[0]);
    await harness.act(() => keys.dispatchKeyDown("Escape"));
    expect(dialog()).toBeUndefined();
    expect(preview()).toBeDefined();
    await harness.act(() => keys.dispatchKeyDown("Escape"));
    expect(preview()).toBeUndefined();
    expect(state.chatViewMounts).toBe(mounts);
    expect(state.chatViews[SESSION_B]!.draft).toEqual(SENT_DRAFT);
    expect(api.sendChatMessage).not.toHaveBeenCalled();
  });

  it("keeps one phone composer mounted when a card is opened and dismissed", async () => {
    device.phone = true;
    const card = { section: "Watching", title: "Tides", details: [], sources: [] };
    state.helm = helmState({ current: conversation({ card }) });
    await render();
    const click = (label: string) => harness.act(() => findButton(harness.dom.container, (p) => p["aria-label"] === label).onClick());
    await click(`View original card: ${card.title}`);
    await click("Close card");
    expect(state.chatViewMounts).toBe(1);
  });

  it("opens a phone tile as a full chat and protects its attachment on return to Multiview", async () => {
    await harness.cleanup();
    harness = await createReactDomHarness({ installDom: installDialogDom });
    device.phone = true;
    const first = conversation({ triggerActive: true, preview: { text: "Two things are waiting on you", tone: "normal" } });
    const second = conversation({ sessionId: SESSION_B, title: "Dealer quotes", replying: true, triggerActive: true, createdAt: "2026-09-18T08:30:00.000Z" });
    state.helm = helmState({ current: first, open: [first, second] });
    await render();
    expect(Object.keys(state.chatViews)).toEqual([]);
    expect(harness.dom.container.textContent).toContain("Two things are waiting on you");
    expect(harness.dom.container.textContent).toContain("2 open · 2 active");
    expect(harness.dom.container.textContent).toContain("Active trigger");
    expect(harness.dom.container.textContent).toContain("Working");

    const root = harness.dom.container;
    await harness.act(() => findButton(root, (_, text) => text.includes("Dealer quotes")).onClick());
    const chat = findAllByTag(root, "DIV").find(el => getReactProps(el)?.["data-helm-view"] === "chat")!;
    expect(findAllByTag(root, "DIV").some(el => getReactProps(el)?.role === "dialog")).toBe(false);
    expect(getReactProps(findAllByTag(chat, "A")[0])?.href).toBe(`/sessions/${SESSION_B}`);
    expect(Object.keys(state.chatViews)).toEqual([SESSION_B]);
    expect(state.chatViews[SESSION_B]!.urlOwner).toBe(true);

    const back = () => harness.act(() => findButton(chat, p => p["aria-label"] === "Back to Multiview").onClick());
    const upload = vi.spyOn(chat, "querySelector").mockReturnValue({ dataset: { draftInFlight: "busy" } });
    await back();
    expect(findAllByTag(root, "A")).toContain(findAllByTag(chat, "A")[0]);
    upload.mockRestore();
    await back();
    expect(findAllByTag(root, "A")).toHaveLength(0);
    expect(findButton(root, (_, text) => text.includes("Dealer quotes"))).toBeDefined();
  });

  it("renders unified server previews and task context for pinned chats on both phone tiles and Overflow", async () => {
    await harness.cleanup();
    harness = await createReactDomHarness({ installDom: installDialogDom });
    const pinnedChat = {
      sessionId: "pinned-task-chat",
      summary: "Weekend trip",
      lastVisibleActivityAt: "2026-09-18T08:00:00.000Z",
      runState: "idle" as const,
      needsUserInput: false,
      triggerSummary: { count: 0, activeCount: 0, pausedCount: 0, runningCount: 0 },
      linkedTaskIds: ["task-1"],
    };
    const tasks = [{ id: "task-1", title: "Summer planning", activeSessionIds: ["pinned-task-chat"] }];
    const open = Array.from("ABCDEF", (id) => conversation({
      sessionId: id,
      title: `Helm ${id}`,
      preview: { text: `Helm reply ${id}`, tone: "normal" },
    }));
    state.helm = helmState({
      open,
      pinnedPreviews: {
        "pinned-task-chat": { text: "Last train leaves at 8:45.", tone: "normal" },
      },
    });
    pin("pinned-task-chat");
    const viewProps = { ...props, sessions: [pinnedChat] as unknown as HelmViewProps["sessions"], tasks: tasks as unknown as HelmViewProps["tasks"] };

    // Phone tile shows both task context and server-computed reply preview.
    device.phone = true;
    await harness.render(createElement(QueryClientProvider, { client: queryClient },
      createElement(MemoryRouter, { initialEntries: ["/helm"] }, createElement(HelmView, viewProps))));
    expect(harness.dom.container.textContent).toContain("Summer planning");
    expect(harness.dom.container.textContent).toContain("Last train leaves at 8:45.");

    // Desktop Overflow renders the same unified preview without fetching history.
    device.phone = false;
    await harness.render(createElement(QueryClientProvider, { client: queryClient },
      createElement(MemoryRouter, { initialEntries: ["/helm"] }, createElement(HelmView, viewProps))));
    const overflow = findAllByTag(harness.dom.container, "SECTION").find((s) => getReactProps(s)?.["aria-label"] === "Overflow");
    expect(overflow?.textContent).toContain("Summer planning");
    expect(overflow?.textContent).toContain("Last train leaves at 8:45.");
  });

  it("marks the chosen starter until delivery, ignores repeat taps, and allows retry after refusal", async () => {
    state.helm = helmState({ resumable: conversation({}) });
    let finishCreating!: (value: HelmConversation) => void;
    api.createHelmConversation.mockReturnValueOnce(new Promise<HelmConversation>((resolve) => { finishCreating = resolve; }));
    let refuseSend!: (reason: Error) => void;
    api.sendChatMessage.mockReturnValueOnce(new Promise<void>((_resolve, reject) => { refuseSend = reject; }))
      .mockResolvedValueOnce({ status: "accepted" });
    await render();
    const prompt = "What needs me right now?";
    const starter = () => findButton(harness.dom.container, (_props, text) => text.startsWith(prompt));
    const other = () => findButton(harness.dom.container, (_props, text) => text.startsWith("What's running"));
    await harness.act(() => { starter().onClick(); other().onClick(); });
    expect(starter()).toMatchObject({ disabled: true, "aria-busy": true });
    expect(other().disabled).toBe(true);
    expect(findButton(harness.dom.container, (_props, text) => text.includes("Pick up where you left off")).disabled).toBe(true);
    expect(state.chatViewProps!.newWorkDisabled).toBe(true);

    await harness.act(() => finishCreating(conversation({ sessionId: SESSION_B, turnCount: 0 })));
    expect(api.sendChatMessage).toHaveBeenCalledExactlyOnceWith(SESSION_B, prompt, undefined, undefined, { waitForDelivery: true });
    expect(starter()["aria-busy"]).toBe(true);
    await harness.act(() => refuseSend(new Error("Delivery refused")));
    const alert = findAllByTag(harness.dom.container, "DIV").find((div) => getReactProps(div)?.role === "alert");
    expect(alert?.textContent).toContain("Delivery refused");
    expect(starter().disabled).toBe(false);
    expect(state.chatViewProps!.newWorkDisabled).toBe(false);

    await harness.act(() => starter().onClick());
    expect(api.createHelmConversation).toHaveBeenCalledOnce();
    expect(api.sendChatMessage).toHaveBeenLastCalledWith(SESSION_B, prompt, undefined, undefined, { waitForDelivery: true });
    expect(props.onMessageSent).toHaveBeenCalledOnce();
  });

  it("on a phone, names the conversation in one line and keeps history and the status line in the menu", async () => {
    device.phone = true;
    const current = conversation({});
    state.helm = helmState({ current, recent: [conversation({ sessionId: SESSION_B })] });
    await render();

    const header = findAllByTag(harness.dom.container, "HEADER")[0];
    expect(header?.textContent).toContain("Morning triage");
    expect(header?.textContent).toContain("Helm · ");
    // Off screen until the menu opens; the menu's opener is marked when the line reports a problem.
    expect(state.chatViewProps!.statusLineTarget).toBeNull();
    await harness.act(() => state.chatViewProps!.onStatusLineProblemChange(true));
    const menu = findButton(harness.dom.container, (buttonProps) => buttonProps["aria-label"] === "Helm menu, something needs a look");

    await harness.act(() => menu.onClick());
    expect(state.chatViewProps!.statusLineTarget).not.toBeNull();

    await harness.act(() => state.chatViewProps!.sessionModelSummary.props.onEdit());
    expect(state.chatViewProps!.statusLineTarget).toBeNull();
    const dialog = findButton(harness.dom.container, (_props, text) => text === `Editing ${SESSION_A}`);
    await harness.act(() => dialog.onClick());
    await harness.act(() => menu.onClick());
    const recent = findButton(harness.dom.container, (_props, text) => text.startsWith("Multiview history"));
    await harness.act(() => recent.onClick());
    expect(state.chatViewProps!.statusLineTarget).toBeNull();
    expect(findAllByTag(harness.dom.container, "DIV").some((div) => getReactProps(div)?.["aria-label"] === "Multiview history")).toBe(true);
  });
});
