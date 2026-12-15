import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../app-context.js";
import { normalizeToolResult } from "../agent-tools-mcp/server.js";
import { convertBridgeToolResultToSdk, createNativeBridgeTools } from "../bridge-native-tools.js";
import { createGlobalBus } from "../global-bus.js";
import { createHelmStore } from "../helm/helm-store.js";
import { createSessionMetaStore } from "../session-meta-store.js";
import { createSettingsStore } from "../settings-store.js";
import { createTaskStore } from "../task-store.js";
import { createHelmOpenTaskChatTool, createSessionToolDefinitions } from "../tools/session-tools.js";
import { createMockSessionManager, makeTestDir, setupTestDb } from "./helpers.js";

const SESSION_ID = "00000000-0000-4000-8000-000000000001";
const CALLER_ID = "00000000-0000-4000-8000-000000000002";

afterEach(() => vi.restoreAllMocks());

function writeCallerEvents(copilotHome: string, sessionId: string, events: unknown[]): void {
  const dir = join(copilotHome, "session-state", sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "events.jsonl"),
    events.map((event) => JSON.stringify(event)).join("\n") + "\n",
    "utf8",
  );
}

function createHarness(opts: { copilotHome?: string; searchTasks?: Array<{ taskId: string }> } = {}) {
  const db = setupTestDb();
  const globalBus = createGlobalBus();
  const taskStore = createTaskStore(db, globalBus);
  const settingsStore = createSettingsStore(db);
  const sessionMetaStore = createSessionMetaStore(db);
  const helmStore = createHelmStore(db);
  helmStore.create(CALLER_ID);
  const sessionManager = createMockSessionManager();
  sessionManager.createSession = vi.fn(async (options?: { onCreateStarting?: () => void }) => {
    options?.onCreateStarting?.();
    return { sessionId: SESSION_ID };
  });
  sessionManager.createTaskSession = vi.fn().mockResolvedValue({ sessionId: SESSION_ID });
  sessionManager.startWorkAndWaitForDelivery = vi.fn().mockResolvedValue(undefined);
  sessionManager.deleteSession = vi.fn().mockResolvedValue(undefined);
  sessionManager.validateModelSelection = vi.fn().mockResolvedValue({ ok: true });
  sessionManager.setSessionContext = vi.fn(sessionManager.setSessionContext);
  sessionManager.schedulePostTurnFork = vi.fn(sessionManager.schedulePostTurnFork);
  sessionManager.clearActiveSessionContext = vi.fn().mockResolvedValue({ messagesCleared: 7 });

  const helm = {
    isHelmSession: helmStore.isHelmSession,
    watchSession: vi.fn(),
    notifyPresentationChanged: vi.fn(),
  };
  const searchIndex = opts.searchTasks
    ? {
        search: vi.fn(async () => ({
          tasks: { total: opts.searchTasks!.length, items: opts.searchTasks! },
          chats: { total: 0, items: [] },
          docs: { total: 0, items: [] },
          coverage: { state: "ready" },
        })),
      }
    : undefined;

  const ctx = {
    globalBus,
    taskStore,
    settingsStore,
    sessionMetaStore,
    helmStore,
    helm,
    sessionManager,
    ...(opts.copilotHome ? { copilotHome: opts.copilotHome } : {}),
    ...(searchIndex ? { searchIndex } : {}),
  } as unknown as AppContext;

  const definitions = [createHelmOpenTaskChatTool(ctx), ...createSessionToolDefinitions(ctx)];
  const getTool = (name: string) => {
    const found = definitions.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`${name} tool not found`);
    return found;
  };
  const call = async (
    name: string,
    args: Record<string, unknown>,
    extra: { sessionId?: string; requestId?: string; agentId?: string; signal?: AbortSignal } = {},
  ) => getTool(name).handler(args, {
    sessionId: "sessionId" in extra ? extra.sessionId : CALLER_ID,
    requestId: extra.requestId ?? "call-1",
    ...(extra.agentId ? { agentId: extra.agentId } : {}),
    ...(extra.signal ? { signal: extra.signal } : {}),
  });

  return { call, ctx, db, getTool, taskStore, settingsStore, sessionMetaStore, helmStore, helm, sessionManager };
}

describe("draw_reviewers", () => {
  it("draws against the caller or the actual authors and returns task-ready Best model settings", async () => {
    const { call, getTool, sessionManager, settingsStore } = createHarness();
    expect(createNativeBridgeTools([getTool("draw_reviewers")], { deferRarelyUsed: true })[0].defer).toBe("auto");
    sessionManager.getSessionModelState = vi.fn().mockResolvedValue({ model: "gpt-2", source: "live" });
    sessionManager.listModels = vi.fn().mockResolvedValue([
      { id: "gpt-2", vendor: "One" },
      { id: "gpt-1", vendor: "One", supportedReasoningEfforts: ["low"], billing: { tokenPrices: { longContext: { maxPromptTokens: 400_000 } } } },
      { id: "second", vendor: "Two" },
      { id: "preview", vendor: "Experimental" },
    ]);
    settingsStore.updateSettings({ bestModels: { gpt: { model: "gpt-1", reasoningEffort: "low", contextTier: "long_context" } } });
    expect(await call("draw_reviewers", { count: 3 })).toEqual({
      authors: [{ model: "gpt-2", vendor: "One" }],
      reviewers: [
        { task: { model: "second", context_tier: "default" }, vendor: "Two" },
        { task: { model: "preview", context_tier: "default" }, vendor: null },
      ],
      shortfall: 1,
    });
    expect(await call("draw_reviewers", { count: 1, authorModels: ["second", "preview"] })).toMatchObject({
      reviewers: [{ task: { model: "gpt-1", reasoning_effort: "low", context_tier: "long_context" }, vendor: "One" }],
      shortfall: 0,
    });
  });

  it("uses only the calling agent's observed model and never exposes a blind comparison", async () => {
    const { call, ctx, sessionManager } = createHarness();
    sessionManager.getSessionModelState = vi.fn().mockResolvedValue({ model: "parent", source: "live" });
    sessionManager.listModels = vi.fn().mockResolvedValue([{ id: "parent" }, { id: "child" }]);
    sessionManager.readMessagesFromDisk = vi.fn().mockResolvedValue({ agents: [
      { agentId: "unobserved", dispatchedModel: "parent" },
      { agentId: "worker", model: "child", requestedModel: "parent" },
    ] });
    const draw = (agentId?: string) => call("draw_reviewers", { count: 1 }, { agentId });
    expect(await draw("worker")).toMatchObject({ reviewers: [{ task: { model: "parent" } }] });
    const unavailable = { reviewers: [], shortfall: 1, note: expect.any(String) };
    expect(await draw("unobserved")).toEqual(unavailable);
    Object.assign(ctx, { modelComparisons: { view: () => ({ revealed: false }) } });
    expect(await draw()).toEqual(unavailable);
  });
});

describe("session_open_task_chat", () => {
  it("suggests live tasks without starting a chat when both taskId and noTask are omitted", async () => {
    const { call, taskStore, sessionManager } = createHarness({
      searchTasks: [{ taskId: "task-old" }, { taskId: "task-live" }, { taskId: "task-aside" }],
    });
    const archived = taskStore.createTask("Tellus prototype");
    const live = taskStore.createTask("Tellus Expeditions");
    const aside = taskStore.createTask("Garden");
    taskStore.updateTask(archived.id, { status: "archived" });
    taskStore.updateTask(aside.id, { deferred: true });
    vi.spyOn(taskStore, "getTask").mockImplementation((id) => {
      if (id === "task-old") return taskStore.listTasks().find((t) => t.id === archived.id);
      if (id === "task-live") return taskStore.listTasks().find((t) => t.id === live.id);
      if (id === "task-aside") return taskStore.listTasks().find((t) => t.id === aside.id);
      return undefined;
    });

    const result = await call("session_open_task_chat", { prompt: "Fix the Tellus biome blend" });

    expect(result).toEqual({
      started: false,
      message: expect.stringContaining("No session was started"),
      candidates: [
        { taskId: live.id, title: "Tellus Expeditions", link: `bridge://task/${live.id}` },
        { taskId: aside.id, title: "Garden", link: `bridge://task/${aside.id}`, setAside: true },
      ],
    });
    expect(sessionManager.createSession).not.toHaveBeenCalled();
    expect(sessionManager.createTaskSession).not.toHaveBeenCalled();
  });

  it("opens a task chat pinned in Multiview with automation-handoff JSON provenance and no peer relay", async () => {
    const copilotHome = makeTestDir("open-task-chat-provenance");
    writeCallerEvents(copilotHome, CALLER_ID, [
      { type: "user.message", id: "u1", data: { content: "Check </handoff_note> and fix the parser" } },
      { type: "user.message", id: "s1", data: { source: "skill-debug", content: "Skill prompt" } },
      { type: "user.message", id: "a1", agentId: "sub-1", data: { content: "Subagent message" } },
    ]);
    const { call, taskStore, helmStore, helm, sessionManager } = createHarness({ copilotHome });
    const task = taskStore.createTask("Parser work");
    taskStore.updateTask(task.id, { notes: "Parser notes", instructions: "Keep changes small." });

    const result = await call("session_open_task_chat", {
      taskId: task.id,
      prompt: "Fix the parser edge case.",
      note: "Saw failing test in <foo>.",
    });

    expect(result).toMatchObject({
      success: true,
      sessionId: SESSION_ID,
      ref: SESSION_ID.slice(0, 8),
      link: `bridge://session/${SESSION_ID}`,
      markdown: `[Open the new chat](bridge://session/${SESSION_ID})`,
      taskId: task.id,
      task: "Parser work",
      taskLinked: true,
      pinnedInMultiview: true,
      status: "prompt_accepted",
    });
    expect(taskStore.getTask(task.id)?.sessionIds).toContain(SESSION_ID);
    expect(helmStore.listPins()).toContain(SESSION_ID);
    expect(helm.notifyPresentationChanged).toHaveBeenCalledWith(SESSION_ID);
    expect(helm.watchSession).toHaveBeenCalledWith(CALLER_ID, SESSION_ID);

    const [sentSessionId, sentPrompt, sentAttachments, sentOptions] = sessionManager.startWorkAndWaitForDelivery.mock.calls[0];
    expect(sentSessionId).toBe(SESSION_ID);
    expect(sentAttachments).toBeUndefined();
    expect(sentOptions).toEqual({
      promptSource: "automation-handoff",
      displayPrompt: "Fix the parser edge case.",
    });
    expect(sentPrompt).toContain("Fix the parser edge case.");
    const match = String(sentPrompt).match(/<handoff_note>\n([\s\S]+?)\n<\/handoff_note>/);
    expect(match).toBeTruthy();
    expect(match![1]).not.toContain("<");
    expect(JSON.parse(match![1])).toEqual({
      sourceSessionId: CALLER_ID,
      userRequest: "Check </handoff_note> and fix the parser",
      note: "Saw failing test in <foo>.",
    });
  });

  it("never lets automation, peer, or continuation events spoof the verified human userRequest", async () => {
    const copilotHome = makeTestDir("open-task-chat-spoof");
    writeCallerEvents(copilotHome, CALLER_ID, [
      { type: "user.message", id: "u1", data: { content: "Earlier human request" } },
      { type: "user.message", id: "auto1", data: { source: "automation-schedule", content: "Triggered turn" } },
      { type: "user.message", id: "cont1", data: { source: "automation-bridge-custom-autopilot", clientTurnId: "bridge-custom-autopilot:1", content: "Keep going" } },
    ]);
    const { call, sessionManager } = createHarness({ copilotHome });

    await call("session_open_task_chat", {
      noTask: true,
      reason: "Standalone follow-up",
      prompt: "Run standalone check.",
      pinInMultiview: false,
    });

    const [, sentPrompt] = sessionManager.startWorkAndWaitForDelivery.mock.calls[0];
    const match = String(sentPrompt).match(/<handoff_note>\n([\s\S]+?)\n<\/handoff_note>/);
    expect(JSON.parse(match![1])).toEqual({ sourceSessionId: CALLER_ID });
  });

  it("is idempotent on retry with the same toolCallId and blocks mismatched retries", async () => {
    const { call, taskStore, sessionManager } = createHarness();
    const task = taskStore.createTask("Idempotent task");

    const first = await call("session_open_task_chat", { taskId: task.id, prompt: "Do work." }, { requestId: "retry-1" });
    const replay = await call("session_open_task_chat", { taskId: task.id, prompt: "Do work." }, { requestId: "retry-1" });
    const mismatch = await call("session_open_task_chat", { taskId: task.id, prompt: "Different work." }, { requestId: "retry-1" });

    expect(first).toMatchObject({ success: true, sessionId: SESSION_ID });
    expect(replay).toMatchObject({
      success: true,
      sessionId: SESSION_ID,
      delivery: "accepted",
      message: expect.stringContaining("already has a chat"),
    });
    expect(mismatch).toMatchObject({ resultType: "failure", sessionId: SESSION_ID });
    expect(sessionManager.createTaskSession).toHaveBeenCalledTimes(1);
    expect(sessionManager.startWorkAndWaitForDelivery).toHaveBeenCalledTimes(1);
  });

  it("deduplicates concurrent calls with the same toolCallId and persists across restarts", async () => {
    const { call, ctx, taskStore, sessionManager } = createHarness();
    const task = taskStore.createTask("Concurrent task");
    let releaseCreate!: (value: { sessionId: string }) => void;
    sessionManager.createTaskSession = vi.fn(
      () => new Promise<{ sessionId: string }>((resolve) => { releaseCreate = resolve; }),
    );

    const first = call("session_open_task_chat", { taskId: task.id, prompt: "Run once." }, { requestId: "race-1" });
    const second = call("session_open_task_chat", { taskId: task.id, prompt: "Run once." }, { requestId: "race-1" });
    await vi.waitFor(() => expect(sessionManager.createTaskSession).toHaveBeenCalledTimes(1));
    releaseCreate({ sessionId: SESSION_ID });

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toMatchObject({ success: true, sessionId: SESSION_ID, status: "prompt_accepted" });
    expect(secondResult).toMatchObject({ success: true, sessionId: SESSION_ID, status: "prompt_accepted" });
    expect(sessionManager.createTaskSession).toHaveBeenCalledTimes(1);
    expect(sessionManager.startWorkAndWaitForDelivery).toHaveBeenCalledTimes(1);

    // A fresh tool simulates a server restart with empty in-memory maps.
    const restartedTool = createHelmOpenTaskChatTool(ctx);
    const afterRestart = await restartedTool.handler(
      { taskId: task.id, prompt: "Run once." },
      { sessionId: CALLER_ID, requestId: "race-1" },
    );
    expect(afterRestart).toMatchObject({
      success: true,
      sessionId: SESSION_ID,
      delivery: "accepted",
      status: "prompt_accepted",
    });
    expect(sessionManager.createTaskSession).toHaveBeenCalledTimes(1);
  });

  it("rejects Helm sub-agents and stale calls from a promoted, still-pinned chat", async () => {
    const { getTool, taskStore, helmStore, sessionManager } = createHarness();
    const args = { taskId: taskStore.createTask("Guarded task").id, prompt: "Open detached" };
    const [tool] = createNativeBridgeTools([getTool("session_open_task_chat")]);
    const invocation = { sessionId: CALLER_ID, toolName: tool.name, toolCallId: "launch", arguments: args };

    expect(await tool.handler!(args, { ...invocation, agentId: "sub-1" })).toMatchObject({ resultType: "failure" });

    helmStore.promoteToTaskSession(CALLER_ID);
    expect(helmStore.listPins()).toContain(CALLER_ID);
    expect(await tool.handler!(args, invocation)).toMatchObject({ resultType: "failure" });
    expect(sessionManager.createTaskSession).not.toHaveBeenCalled();
    expect(sessionManager.createSession).not.toHaveBeenCalled();
  });

  it("blocks creation if the Helm caller is promoted while waiting for admission", async () => {
    const { call, ctx, taskStore, helmStore, sessionManager } = createHarness();
    const task = taskStore.createTask("Queued task");
    vi.mocked(ctx.sessionManager.createTaskSession).mockImplementation(async (...args) => {
      helmStore.promoteToTaskSession(CALLER_ID);
      args[6]?.onCreateStarting?.();
      return { sessionId: SESSION_ID };
    });

    const result = await call("session_open_task_chat", { taskId: task.id, prompt: "Open detached" });
    expect(result).toMatchObject({ resultType: "failure" });
    expect(result).not.toHaveProperty("sessionId");
    expect(sessionManager.startWorkAndWaitForDelivery).not.toHaveBeenCalled();
  });

  it("validates explicit model settings and forwards only overrides", async () => {
    const { call, sessionManager } = createHarness();
    await call("session_open_task_chat", {
      noTask: true,
      reason: "One-off research",
      prompt: "Draft separately.",
      model: " selected-model ",
      reasoningEffort: " high ",
      contextTier: "long_context",
    });
    expect(sessionManager.validateModelSelection).toHaveBeenCalledWith({
      model: "selected-model",
      reasoningEffort: "high",
      contextTier: "long_context",
    });
    expect(sessionManager.createSession).toHaveBeenCalledWith({
      onCreateStarting: expect.any(Function),
      model: "selected-model",
      reasoningEffort: "high",
      contextTier: "long_context",
    });
  });

  it.each([
    {},
    { noTask: true, reason: "missing text" },
    { noTask: true, prompt: "x" },
    { noTask: true, reason: "both", taskId: "task-1", prompt: "x" },
    { taskId: "   ", prompt: "x" },
    { taskId: "missing-task", prompt: "x" },
    { noTask: true, reason: "slash", prompt: "/help" },
    { noTask: true, reason: "bad tier", prompt: "x", contextTier: "huge" },
  ])("rejects invalid arguments before creating a chat: %j", async (args) => {
    const { call, sessionManager } = createHarness();
    expect(await call("session_open_task_chat", args)).toMatchObject({ resultType: "failure" });
    expect(sessionManager.createSession).not.toHaveBeenCalled();
    expect(sessionManager.createTaskSession).not.toHaveBeenCalled();
  });

  it("retains the created chat and reports unconfirmed prompt acceptance with link", async () => {
    const { call, taskStore, sessionManager } = createHarness();
    const task = taskStore.createTask("Send failure");
    sessionManager.startWorkAndWaitForDelivery = vi.fn().mockRejectedValue(new Error("Send disconnected"));

    const result = await call("session_open_task_chat", { taskId: task.id, prompt: "x" });

    expect(result).toMatchObject({
      sessionId: SESSION_ID,
      taskLinked: true,
      status: "prompt_acceptance_unconfirmed",
    });
    const native = convertBridgeToolResultToSdk(result);
    expect(native.resultType).toBe("failure");
    expect(native.textResultForLlm).toContain("First prompt acceptance was not confirmed");
    expect(native.textResultForLlm).toContain(`bridge://session/${SESSION_ID}`);
    const mcp = normalizeToolResult(result);
    expect(mcp.isError).toBe(true);
    expect(mcp.content[0]).toMatchObject({ text: expect.stringContaining(SESSION_ID) });
  });

  it("does not send when cancelled during creation and retains the chat handle", async () => {
    const { call, sessionManager } = createHarness();
    const controller = new AbortController();
    sessionManager.createSession = vi.fn().mockImplementation(async () => {
      controller.abort();
      return { sessionId: SESSION_ID };
    });

    const result = await call(
      "session_open_task_chat",
      { noTask: true, reason: "cancel test", prompt: "x" },
      { signal: controller.signal },
    );
    expect(result).toMatchObject({ sessionId: SESSION_ID, status: "not_sent", resultType: "failure" });
    expect(sessionManager.startWorkAndWaitForDelivery).not.toHaveBeenCalled();
  });
});

describe("session_set_context", () => {
  it("attaches, switches with cwd, and detaches to Overview while rejecting sub-agents", async () => {
    const { call, taskStore, sessionManager, helmStore } = createHarness();
    const task = taskStore.createTask("Target task");
    helmStore.promoteToTaskSession(CALLER_ID);

    const attached = await call("session_set_context", { taskId: task.id, cwd: "/work/repo" });
    expect(sessionManager.setSessionContext).toHaveBeenCalledWith(CALLER_ID, {
      taskId: task.id,
      cwd: "/work/repo",
    });
    expect(attached).toMatchObject({
      success: true,
      taskId: task.id,
      taskLink: `bridge://task/${task.id}`,
      pinnedInMultiview: true,
      openHelm: false,
    });

    helmStore.setPin(CALLER_ID, "unpinned");
    const detached = await call("session_set_context", { taskId: null });
    expect(sessionManager.setSessionContext).toHaveBeenLastCalledWith(CALLER_ID, { taskId: null });
    expect(detached).toMatchObject({ success: true, taskId: null, pinnedInMultiview: false });
    expect(detached).not.toHaveProperty("taskLink");

    const subagent = await call("session_set_context", { taskId: task.id }, { agentId: "sub-1" });
    expect(subagent).toMatchObject({ resultType: "failure" });
    expect(convertBridgeToolResultToSdk(subagent).textResultForLlm).toContain("Sub-agents");
  });
});

describe("session_fork_to_task", () => {
  it("schedules a post-turn fork, validates target tasks, and rejects sub-agents", async () => {
    const { call, taskStore, sessionManager } = createHarness();
    const task = taskStore.createTask("Fork target");

    const scheduled = await call("session_fork_to_task", { taskId: task.id });
    expect(sessionManager.schedulePostTurnFork).toHaveBeenCalledWith(CALLER_ID, {
      targetTaskId: task.id,
      pinInMultiview: true,
    });
    expect(scheduled).toMatchObject({
      success: true,
      scheduled: true,
      targetTaskId: task.id,
      pinInMultiview: true,
      taskLink: `bridge://task/${task.id}`,
    });

    const unlinked = await call("session_fork_to_task", { taskId: null, pinInMultiview: false });
    expect(sessionManager.schedulePostTurnFork).toHaveBeenLastCalledWith(CALLER_ID, {
      targetTaskId: null,
      pinInMultiview: false,
    });
    expect(unlinked).toMatchObject({ success: true, scheduled: true, targetTaskId: null, pinInMultiview: false });

    expect(await call("session_fork_to_task", { taskId: "missing" })).toMatchObject({ resultType: "failure" });
    expect(await call("session_fork_to_task", { taskId: task.id }, { agentId: "sub-1" })).toMatchObject({
      resultType: "failure",
    });
  });
});

describe("session_reset_context", () => {
  it("exposes isTerminal on the native SDK tool, delegates clearActiveSessionContext, and rejects sub-agents", async () => {
    const { call, getTool, sessionManager } = createHarness();
    const definition = getTool("session_reset_context");
    expect(definition.isTerminal).toBe(true);
    const [nativeTool] = createNativeBridgeTools([definition], { deferRarelyUsed: true });
    expect(nativeTool.isTerminal).toBe(true);
    expect(nativeTool.defer).toBe("never");

    const result = await call("session_reset_context", {
      nextPrompt: "Continue with phase 2.",
      carryForward: "Decision A is locked.",
    });
    expect(sessionManager.clearActiveSessionContext).toHaveBeenCalledWith(CALLER_ID, {
      nextPrompt: "Continue with phase 2.",
      carryForward: "Decision A is locked.",
    });
    expect(result).toEqual({ success: true, messagesCleared: 7 });

    expect(await call("session_reset_context", { nextPrompt: "   " })).toMatchObject({ resultType: "failure" });
    expect(await call("session_reset_context", { nextPrompt: "x" }, { agentId: "sub-1" })).toMatchObject({
      resultType: "failure",
    });
  });
});
