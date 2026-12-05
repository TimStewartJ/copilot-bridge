import { createElement, type ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HELM_DRAFT_COMPOSER_KEY } from "../lib/composer-key";
import { createReactDomHarness, findAllByTag, getReactProps, waitUntilAct, type ReactDomHarness } from "../test-react-harness";
import type { HelmConversation, HelmState } from "./helm-api";

const SESSION_A = "aaaaaaaa-0000-4000-8000-000000000001";
const SESSION_B = "bbbbbbbb-0000-4000-8000-000000000002";

function conversation(overrides: Partial<HelmConversation>): HelmConversation {
  return {
    sessionId: SESSION_A,
    title: "Morning triage",
    createdAt: "2026-09-18T08:00:00.000Z",
    lastActiveAt: "2026-09-18T09:00:00.000Z",
    turnCount: 4,
    kept: false,
    busy: false,
    handsFree: false,
    lastReplyAt: null,
    replying: false,
    ...overrides,
  };
}

const POLICY = { freshAfterMs: 6 * 3_600_000, retainMs: 14 * 86_400_000, maxConversations: 25 };
const SENT_DRAFT = { text: "what needs me?" };

const state = vi.hoisted(() => ({
  helm: null as unknown,
  chatViewProps: null as Record<string, any> | null,
}));

const device = vi.hoisted(() => ({ phone: false }));

const settings = vi.hoisted(() => ({
  data: { helm: { spokenReasoningEffort: "xhigh" } } as { helm?: Record<string, string> },
  mutate: vi.fn(),
  refetchSessionModel: vi.fn(),
}));

const api = vi.hoisted(() => ({
  createHelmConversation: vi.fn(),
  startFreshHelm: vi.fn(),
  resumeHelmConversation: vi.fn(),
  setHelmConversationKept: vi.fn(),
  deleteHelmConversation: vi.fn(),
  sendChatMessage: vi.fn(),
  sendMaterializedFirstPrompt: vi.fn(),
}));

const handsFree = vi.hoisted(() => ({
  active: false,
  sessionId: null as string | null,
  phase: "ready",
  error: null as string | null,
  status: { install: { installed: true } } as { install: { installed: boolean } } | null,
  refreshStatus: vi.fn(async () => handsFree.status),
  clearError: vi.fn(() => {
    handsFree.error = null;
  }),
  start: vi.fn(async (target: string | (() => Promise<string>)) => {
    handsFree.sessionId = typeof target === "string" ? target : await target();
    handsFree.active = true;
  }),
  stop: vi.fn(async () => {
    handsFree.active = false;
    handsFree.sessionId = null;
  }),
}));

const queryCache = vi.hoisted(() => ({
  setQueryData: vi.fn((_key: unknown, update: unknown) => {
    state.helm = typeof update === "function" ? (update as (previous: unknown) => unknown)(state.helm) : update;
  }),
  invalidateQueries: vi.fn(async () => undefined),
}));

vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => queryCache }));
vi.mock("../api", () => ({ sendChatMessage: api.sendChatMessage }));
vi.mock("../first-send-session-cleanup", () => ({ sendMaterializedFirstPrompt: api.sendMaterializedFirstPrompt }));
vi.mock("../hooks/queries/useModels", () => ({ useModelsQuery: () => ({ data: [] }) }));
vi.mock("../hooks/queries/useSessionModel", () => ({
  useSessionModelQuery: () => ({ data: { model: "gpt-5.6-luna" }, isLoading: false, isFetching: false, error: null, refetch: settings.refetchSessionModel }),
}));
vi.mock("../components/SessionModelSummary", () => ({ default: () => null }));
vi.mock("../components/ChatView", () => ({
  default: (props: Record<string, any>) => {
    state.chatViewProps = props;
    return createElement("div", { "data-chat-view": "true" }, props.emptyState as ReactNode, props.composerAccessory as ReactNode);
  },
}));
vi.mock("../voice/HandsFreeProvider", () => ({ useHandsFree: () => handsFree }));
vi.mock("../useIsMobile", () => ({ useIsMobile: () => device.phone }));
vi.mock("../voice/HandsFreeDock", () => ({
  HandsFreeDock: () => createElement("div", { "data-dock": "true" }),
  HandsFreeSetupPanel: () => createElement("div", { "data-setup": "true" }),
}));
vi.mock("./helm-api", async () => {
  const actual = await vi.importActual<typeof import("./helm-api")>("./helm-api");
  return {
    ...actual,
    ...api,
    useHelmStateQuery: () => ({ data: state.helm, isLoading: false, error: null }),
  };
});

const { default: HelmView } = await import("./HelmView");

function helmState(overrides: Partial<HelmState>): HelmState {
  return { current: null, resumable: null, recent: [], policy: POLICY, ...overrides };
}

function createProps() {
  return {
    onMessageSent: vi.fn(),
    getDraft: vi.fn(() => null),
    setDraft: vi.fn(),
    clearDraft: vi.fn(),
    readDraft: vi.fn(() => SENT_DRAFT),
    releaseDraft: vi.fn(),
    restoreDraft: vi.fn(),
    getVoiceJob: vi.fn(() => null),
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
  let props: ReturnType<typeof createProps>;

  async function render() {
    await harness.render(createElement(MemoryRouter, { initialEntries: ["/helm"] }, createElement(HelmView, props)));
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    settings.mutate.mockResolvedValue({});
    state.chatViewProps = null;
    device.phone = false;
    handsFree.active = false;
    handsFree.sessionId = null;
    handsFree.phase = "ready";
    handsFree.error = null;
    handsFree.status = { install: { installed: true } };
    props = createProps();
    harness = await createReactDomHarness();
  });

  it("creates the conversation with the first message and keeps the view mounted through it", async () => {
    state.helm = helmState({});
    api.createHelmConversation.mockResolvedValue(conversation({ sessionId: SESSION_B, turnCount: 0, title: null }));
    api.sendMaterializedFirstPrompt.mockResolvedValue(undefined);
    await render();
    expect(state.chatViewProps).toMatchObject({ sessionId: null, composerKey: HELM_DRAFT_COMPOSER_KEY });

    const onSessionCreated = vi.fn();
    await harness.act(() => state.chatViewProps!.onCreateAndSend(
      "what needs me?",
      undefined,
      "interactive",
      "client-1",
      onSessionCreated,
    ));
    expect(api.createHelmConversation).toHaveBeenCalledOnce();
    expect(onSessionCreated).toHaveBeenCalledWith(SESSION_B);
    // The server picks Helm's model, so the tier's effort and context apply.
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
    api.resumeHelmConversation.mockResolvedValue({ ...earlier });
    await render();
    const resume = findButton(harness.dom.container, (_props, text) => text.includes("Pick up where you left off"));
    await harness.act(() => resume.onClick());
    await waitUntilAct(harness.act, () => (state.helm as HelmState).current?.sessionId === SESSION_A);
    expect(api.resumeHelmConversation).toHaveBeenCalledWith(SESSION_A);
    expect((state.helm as HelmState).recent).toEqual([]);
  });

  it("starts as an ordinary Helm chat and docks hands-free on that same conversation", async () => {
    state.helm = helmState({ current: conversation({}) });
    await render();
    expect(state.chatViewProps).toMatchObject({
      sessionId: SESSION_A,
      composerKey: SESSION_A,
      busySignal: 3,
      onCreateAndSend: undefined,
      hideVoiceInput: false,
      composerAccessory: null,
      composerPlaceholder: "Ask Helm…",
    });
    expect(props.getVoiceJob).toHaveBeenCalledWith(SESSION_A);
    expect(handsFree.refreshStatus).toHaveBeenCalled();
    expect(state.chatViewProps!.composerTool).toMatchObject({ label: "Hands-free", active: false });
    await harness.act(() => state.chatViewProps!.composerTool.onSelect());
    expect(handsFree.start).toHaveBeenCalledWith(SESSION_A);

    await render();
    expect(state.chatViewProps!.hideVoiceInput).toBe(true);
    expect(state.chatViewProps!.composerPlaceholder).toContain("read back");
    expect(findAllByTag(harness.dom.container, "DIV").some((div) => getReactProps(div)?.["data-dock"])).toBe(true);
    // Same session before and after: entering hands-free changed the mode, not the context.
    expect(state.chatViewProps!.sessionId).toBe(SESSION_A);

    expect(state.chatViewProps!.composerTool).toMatchObject({ label: "End hands-free", active: true });
    await harness.act(() => state.chatViewProps!.composerTool.onSelect());
    expect(handsFree.stop).toHaveBeenCalledOnce();
    await render();
    expect(state.chatViewProps).toMatchObject({ sessionId: SESSION_A, hideVoiceInput: false, composerAccessory: null });
  });

  it("creates a conversation on demand when hands-free starts from a fresh Helm", async () => {
    state.helm = helmState({});
    api.createHelmConversation.mockResolvedValue(conversation({ sessionId: SESSION_B, turnCount: 0 }));
    await render();
    await harness.act(() => state.chatViewProps!.composerTool.onSelect());
    // A function, not an id: audio starts inside the tap, then the conversation is created.
    expect(typeof handsFree.start.mock.calls[0]![0]).toBe("function");
    expect(api.createHelmConversation).toHaveBeenCalledOnce();
    expect(handsFree.sessionId).toBe(SESSION_B);
  });

  it("offers speech engine setup instead of starting when it is not installed", async () => {
    state.helm = helmState({ current: conversation({}) });
    handsFree.status = { install: { installed: false } };
    await render();
    await harness.act(() => state.chatViewProps!.composerTool.onSelect());
    expect(handsFree.start).not.toHaveBeenCalled();
    expect(findAllByTag(harness.dom.container, "DIV").some((div) => getReactProps(div)?.["data-setup"])).toBe(true);
  });

  it.each([false, true])("starts fresh from the header, keeping history and hands-free (phone: %s)", async (phone) => {
    device.phone = phone;
    const current = conversation({});
    state.helm = helmState({ current });
    handsFree.active = true;
    handsFree.sessionId = SESSION_A;
    api.startFreshHelm.mockResolvedValue(helmState({ resumable: current, recent: [current] }));
    api.createHelmConversation.mockResolvedValue(conversation({ sessionId: SESSION_B, turnCount: 0, title: null }));
    await render();

    const header = findAllByTag(harness.dom.container, "HEADER")[0];
    const reset = findButton(header, (buttonProps) => buttonProps["aria-label"] === (phone ? "New Helm chat" : "New conversation"));
    await harness.act(() => reset.onClick());
    await waitUntilAct(harness.act, () => handsFree.sessionId === SESSION_B);

    expect(handsFree.stop).toHaveBeenCalledOnce();
    expect(api.startFreshHelm).toHaveBeenCalledOnce();
    expect(api.deleteHelmConversation).not.toHaveBeenCalled();
    const next = state.helm as HelmState;
    expect(next.current?.sessionId).toBe(SESSION_B);
    expect(next.recent.map((entry) => entry.sessionId)).toEqual([SESSION_A]);
  });

  it("shows why hands-free could not start, and lets the message be dismissed", async () => {
    state.helm = helmState({ current: conversation({}) });
    handsFree.phase = "error";
    handsFree.error = "No microphone found. Check your browser and system audio input.";
    await render();
    const alert = findAllByTag(harness.dom.container, "DIV").find((div) => getReactProps(div)?.role === "alert");
    expect(alert?.textContent).toContain("No microphone found.");
    // Chat keeps working underneath: hands-free failing is not a Helm failure.
    expect(state.chatViewProps).toMatchObject({ sessionId: SESSION_A, hideVoiceInput: false, composerAccessory: null });

    const dismiss = findButton(alert, (buttonProps) => buttonProps["aria-label"] === "Dismiss");
    await harness.act(() => dismiss.onClick());
    expect(handsFree.clearError).toHaveBeenCalledOnce();
    await render();
    expect(findAllByTag(harness.dom.container, "DIV").some((div) => getReactProps(div)?.role === "alert")).toBe(false);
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
    api.setHelmConversationKept.mockResolvedValue({ ...current, kept: true });
    await render();

    const header = findAllByTag(harness.dom.container, "HEADER")[0];
    expect(header?.textContent).toContain("Morning triage");
    expect(header?.textContent).toContain("4 turns");
    // Off screen until the menu opens; the menu's opener is marked when the line reports a problem.
    expect(state.chatViewProps!.statusLineTarget).toBeNull();
    await harness.act(() => state.chatViewProps!.onStatusLineProblemChange(true));
    const menu = findButton(harness.dom.container, (buttonProps) => buttonProps["aria-label"] === "Helm menu, something needs a look");

    await harness.act(() => menu.onClick());
    expect(state.chatViewProps!.statusLineTarget).not.toBeNull();
    const keep = findButton(harness.dom.container, (buttonProps, text) => buttonProps["aria-pressed"] === false && text.startsWith("Keep this conversation"));
    await harness.act(() => keep.onClick());
    expect(api.setHelmConversationKept).toHaveBeenCalledWith(SESSION_A, true);

    const recent = findButton(harness.dom.container, (_props, text) => text.startsWith("Recent conversations"));
    await harness.act(() => recent.onClick());
    expect(state.chatViewProps!.statusLineTarget).toBeNull();
    expect(findAllByTag(harness.dom.container, "DIV").some((div) => getReactProps(div)?.["aria-label"] === "Helm conversations")).toBe(true);
  });
});
