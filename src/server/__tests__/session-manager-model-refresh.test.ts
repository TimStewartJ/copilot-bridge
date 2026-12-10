import { afterEach, describe, expect, it, vi } from "vitest";
import { createEventBusRegistry } from "../event-bus.js";
import {
  BACKEND_HANDOFF_TIMEOUT_MS,
  CopilotAccountSwitchError,
  MODEL_METADATA_VALIDATION_TIMEOUT_MS,
  SessionManager,
  type SessionManagerDeps,
} from "../session-manager.js";
import type { AgentBackendDisconnect, AgentModelInfo, AgentSessionConfig, AgentSessionEventHandler } from "../agent-backend/types.js";
import { SESSION_RESUME_TIMEOUT_MS } from "../session-resume-timeout.js";
import { createSessionTitlesStore } from "../session-titles.js";
import { createTaskStore } from "../task-store.js";
import { createTestBus, freezeLifecycleDeadlines, makeAgentSessionStub, makeTestDir, setupTestDb } from "./helpers.js";

type TestModel = Pick<AgentModelInfo, "id" | "name">
  & Partial<Omit<AgentModelInfo, "id" | "name">>;

function createBackend(models: TestModel[]) {
  return {
    id: "copilot" as const,
    capabilities: {
      resumeSession: true,
      streamingToolInput: true,
      costUsage: true,
      subAgents: true,
      images: true,
      bidirectionalStdin: false,
      externalToolEvents: true,
      forkBoundaries: true,
    },
    permissionPolicy: undefined,
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    forceStop: vi.fn(async () => {}),
    fence: vi.fn(async () => {}),
    getAccountAuth: vi.fn(async (): Promise<unknown> => ({ authInfo: { login: "example" } })),
    listModels: vi.fn(async () => models),
    listSessions: vi.fn(async () => []),
    createSession: vi.fn(async () => { throw new Error("not implemented in test"); }),
    resumeSession: vi.fn(async () => { throw new Error("not implemented in test"); }),
    deleteSession: vi.fn(async () => {}),
    getSessionMetadata: vi.fn(async () => ({})),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function createManager(backends: unknown[], clientEnv?: Record<string, string | undefined>) {
  const db = setupTestDb();
  const copilotHome = makeTestDir("model-refresh");
  const globalBus = createTestBus();
  const createBackendSpy = vi.fn(() => {
    const backend = backends.shift();
    if (!backend) throw new Error("No fake agent backend queued");
    return backend as any;
  });
  const deps: SessionManagerDeps = {
    globalBus,
    eventBusRegistry: createEventBusRegistry(),
    sessionTitles: createSessionTitlesStore(db),
    taskStore: createTaskStore(db, globalBus),
    config: { sessionMcpServers: {} },
    copilotHome,
    createBackend: createBackendSpy,
    ...(clientEnv ? { clientEnv } : {}),
  };
  return { manager: new SessionManager(deps), createBackendSpy };
}

afterEach(() => { vi.useRealTimers(); });

describe("SessionManager model refresh", () => {
  it("refreshes a pinned token's catalog and creation time without switching accounts", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const oldBackend = createBackend([{ id: "old-model", name: "Old Model" }]);
    const freshBackend = createBackend([{ id: "fresh-model", name: "Fresh Model" }]);
    freshBackend.getAccountAuth.mockResolvedValue({ authInfo: { type: "token", copilotUser: { login: "EXAMPLE" } } });
    const { manager } = createManager([oldBackend, freshBackend], { BRIDGE_COPILOT_GITHUB_TOKEN: "test-token" });

    expect(manager.getBackendCreatedAt()).toBeNull();

    await manager.initialize();
    expect(manager.getBackendCreatedAt()).toBe("2026-01-01T00:00:00.000Z");

    vi.setSystemTime(new Date("2026-01-01T00:05:00.000Z"));
    const result = await manager.refreshModels();

    expect(manager.getBackendCreatedAt()).toBe("2026-01-01T00:05:00.000Z");
    expect(result.clientCreatedAt).toBe("2026-01-01T00:05:00.000Z");
    expect(result.models).toEqual([{ id: "fresh-model", name: "Fresh Model" }]);
    await manager.shutdown();
  });

  it.each([
    ["start", "start failed"], ["catalog", "catalog failed"], ["empty", "no available models"],
    ["wrong host", "same account"], ["unknown login", "same account"],
  ])("keeps the previous runtime and cached catalog after a failed refresh: %s", async (failure, reason) => {
    const original = createBackend([{ id: "old", name: "Original" }]);
    const candidate = createBackend([{ id: "new", name: "Candidate" }]);
    if (failure === "start") candidate.start.mockRejectedValueOnce(new Error("start failed"));
    if (failure === "catalog") candidate.listModels.mockRejectedValueOnce(new Error("catalog failed"));
    if (failure === "empty") candidate.listModels.mockResolvedValueOnce([]);
    if (failure === "wrong host") {
      candidate.getAccountAuth.mockResolvedValueOnce({ authInfo: { login: "example", host: "https://git.example.com" } });
    }
    if (failure === "unknown login") candidate.getAccountAuth.mockResolvedValueOnce({});
    const { manager } = createManager([original, candidate]);
    await manager.initialize();
    const before = manager.getBackendCreatedAt();
    await manager.listModels();

    await expect(manager.refreshModels()).rejects.toThrow(reason);
    expect(candidate.fence).toHaveBeenCalledOnce();
    expect(original.stop).not.toHaveBeenCalled();
    expect(original.fence).not.toHaveBeenCalled();
    expect(manager.getBackendStatus()).toMatchObject({ state: "ready", createdAt: before });
    await expect(manager.validateModelSelection({ model: "old" })).resolves.toEqual({ ok: true });
    expect(original.listModels).toHaveBeenCalledOnce();
    await manager.shutdown();
  });

  it.each(["start", "catalog"])("fences a timed-out %s and ignores its late result", async (step) => {
    const original = createBackend([{ id: "old", name: "Original" }]);
    const candidate = createBackend([{ id: "late", name: "Late" }]);
    const gate = deferred<void>();
    const { manager } = createManager([original, candidate]);
    await manager.initialize();
    freezeLifecycleDeadlines();
    if (step === "start") candidate.start.mockReturnValueOnce(gate.promise);
    else candidate.listModels.mockReturnValueOnce(gate.promise.then(() => [{ id: "late", name: "Late" }]));
    const rejected = expect(manager.refreshModels()).rejects.toThrow("too long");
    await vi.advanceTimersByTimeAsync(BACKEND_HANDOFF_TIMEOUT_MS);
    await rejected;
    expect(candidate.fence).toHaveBeenCalledOnce();
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await expect(manager.listModels()).resolves.toEqual([{ id: "old", name: "Original" }]);
    expect(manager.getBackendUnavailableReason()).toBeUndefined();
    await manager.shutdown();
  });

  it("publishes the new list without waiting for the old process to stop", async () => {
    const original = createBackend([]);
    const selected = createBackend([{ id: "new", name: "New" }]);
    const gate = deferred<void>();
    original.stop.mockReturnValueOnce(gate.promise);
    const { manager } = createManager([original, selected]);
    await manager.initialize();
    freezeLifecycleDeadlines();
    await expect(manager.refreshModels()).resolves.toMatchObject({ models: [{ id: "new" }] });
    expect(original.stop).toHaveBeenCalledOnce();
    await manager.shutdown();
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(original.fence).toHaveBeenCalledOnce();
    expect(manager.getBackendStatus().state).toBe("stopped");
  });

  it("coalesces cold metadata loads and reuses known-good cached selections", async () => {
    const backend = createBackend([]);
    const catalog = deferred<TestModel[]>();
    backend.listModels.mockReturnValue(catalog.promise);
    const { manager } = createManager([backend]);
    await manager.initialize();

    const first = manager.validateModelSelection({ model: "gpt-5.6", reasoningEffort: "high" });
    const second = manager.validateModelSelection({ model: "gpt-5.6" });
    await vi.waitFor(() => expect(backend.listModels).toHaveBeenCalledOnce());
    catalog.resolve([{
      id: "gpt-5.6",
      name: "GPT-5.6",
      supportedReasoningEfforts: ["low", "high"],
    }]);

    await expect(first).resolves.toEqual({ ok: true });
    await expect(second).resolves.toEqual({ ok: true });
    await expect(manager.validateModelSelection({ model: "gpt-5.6" })).resolves.toEqual({ ok: true });
    expect(backend.listModels).toHaveBeenCalledOnce();
  });

  it("does not join an old metadata read or let it overwrite the refreshed catalog", async () => {
    const original = createBackend([]);
    const selected = createBackend([{ id: "new-model", name: "New Model" }]);
    const gate = deferred<TestModel[]>();
    original.listModels.mockReturnValueOnce(gate.promise);
    const { manager } = createManager([original, selected]);
    await manager.initialize();
    freezeLifecycleDeadlines();
    const olderList = manager.listModels();
    await vi.waitFor(() => expect(original.listModels).toHaveBeenCalledOnce());
    const olderValidation = manager.validateModelSelection({ model: "new-model" });
    await expect(manager.refreshModels()).resolves.toMatchObject({ models: [{ id: "new-model" }] });
    gate.resolve([{ id: "old-model", name: "Old Model" }]);
    await expect(olderList).resolves.toEqual([{ id: "old-model", name: "Old Model" }]);
    await expect(olderValidation).resolves.toEqual({ ok: true });
    await expect(manager.validateModelSelection({ model: "new-model" })).resolves.toEqual({ ok: true });
    expect(selected.listModels).toHaveBeenCalledOnce();
    await manager.shutdown();
  });

  it("coalesces concurrent refreshes for cached would-be rejections", async () => {
    const backend = createBackend([{ id: "old-model", name: "Old Model" }]);
    const { manager } = createManager([backend]);
    await manager.initialize();
    await expect(manager.validateModelSelection({ model: "old-model" })).resolves.toEqual({ ok: true });

    const catalog = deferred<TestModel[]>();
    backend.listModels.mockReturnValueOnce(catalog.promise);
    const first = manager.validateModelSelection({ model: "new-model" });
    const second = manager.validateModelSelection({ model: "new-model" });
    await vi.waitFor(() => expect(backend.listModels).toHaveBeenCalledTimes(2));
    catalog.resolve([{ id: "new-model", name: "New Model" }]);

    await expect(first).resolves.toEqual({ ok: true });
    await expect(second).resolves.toEqual({ ok: true });
    expect(backend.listModels).toHaveBeenCalledTimes(2);
  });

  it("rejects selections known invalid from fresh metadata", async () => {
    const backend = createBackend([
      {
        id: "disabled-model",
        name: "Disabled",
        policy: { state: "disabled", terms: "" },
      },
      {
        id: "small-model",
        name: "Small",
        supportedReasoningEfforts: ["low"],
        billing: { tokenPrices: { maxPromptTokens: 128_000 } },
      },
      {
        id: "auto",
        name: "Auto",
        selectionMode: "dynamic",
        supportedReasoningEfforts: [],
      },
    ]);
    const { manager } = createManager([backend]);
    await manager.initialize();

    await expect(manager.validateModelSelection({ model: "missing-model" })).resolves.toEqual({
      ok: false,
      error: "Model is not available: missing-model",
    });
    await expect(manager.validateModelSelection({ model: "disabled-model" })).resolves.toEqual({
      ok: false,
      error: "Model is disabled by policy: disabled-model",
    });
    await expect(manager.validateModelSelection({
      model: "small-model",
      reasoningEffort: "high",
    })).resolves.toEqual({
      ok: false,
      error: "reasoningEffort must be one of: low",
    });
    await expect(manager.validateModelSelection({
      model: "small-model",
      contextTier: "long_context",
    })).resolves.toEqual({
      ok: false,
      error: "Model does not support long context: small-model",
    });
    await expect(manager.validateModelSelection({ model: "auto" })).resolves.toEqual({ ok: true });
    await expect(manager.validateModelSelection({
      model: "auto",
      reasoningEffort: "high",
    })).resolves.toEqual({
      ok: false,
      error: "Model does not expose configurable reasoning effort: auto",
    });
  });

  it("fails soft for empty catalogs, load failures, and failed cached refreshes", async () => {
    const emptyBackend = createBackend([]);
    const { manager: emptyManager } = createManager([emptyBackend]);
    await emptyManager.initialize();
    await expect(emptyManager.validateModelSelection({ model: "future-model" })).resolves.toEqual({ ok: true });

    const failedBackend = createBackend([]);
    failedBackend.listModels.mockRejectedValue(new Error("catalog unavailable"));
    const { manager: failedManager } = createManager([failedBackend]);
    await failedManager.initialize();
    await expect(failedManager.validateModelSelection({ model: "future-model" })).resolves.toEqual({ ok: true });

    const cachedBackend = createBackend([{
      id: "small-model",
      name: "Small",
      supportedReasoningEfforts: ["low"],
    }]);
    const { manager: cachedManager } = createManager([cachedBackend]);
    await cachedManager.initialize();
    await expect(cachedManager.validateModelSelection({ model: "small-model" })).resolves.toEqual({ ok: true });
    cachedBackend.listModels.mockRejectedValueOnce(new Error("catalog unavailable"));
    await expect(cachedManager.validateModelSelection({
      model: "small-model",
      reasoningEffort: "high",
    })).resolves.toEqual({ ok: true });
  });

  it("does not let an empty response clear a populated metadata cache", async () => {
    const backend = createBackend([{ id: "cached-model", name: "Cached Model" }]);
    const { manager } = createManager([backend]);
    await manager.initialize();
    await expect(manager.validateModelSelection({ model: "cached-model" })).resolves.toEqual({ ok: true });
    backend.listModels.mockResolvedValueOnce([]);

    await expect(manager.listModels()).resolves.toEqual([]);
    await expect(manager.validateModelSelection({ model: "cached-model" })).resolves.toEqual({ ok: true });
    expect(backend.listModels).toHaveBeenCalledTimes(2);
  });

  it("fails soft when backend metadata is unavailable during rotation", async () => {
    const backend = createBackend([]);
    const { manager } = createManager([backend]);
    await manager.initialize();
    (manager as any).backendRotation = Promise.resolve(backend);

    await expect(manager.validateModelSelection({ model: "future-model" })).resolves.toEqual({ ok: true });
    expect(backend.listModels).not.toHaveBeenCalled();
    (manager as any).backendRotation = null;
  });

  it("lets runtime configuration join a metadata request after validation times out", async () => {
    vi.useFakeTimers();
    const backend = createBackend([]);
    const catalog = deferred<TestModel[]>();
    backend.listModels.mockReturnValue(catalog.promise);
    const { manager } = createManager([backend]);
    await manager.initialize();

    const validation = manager.validateModelSelection({ model: "future-model" });
    await vi.advanceTimersByTimeAsync(MODEL_METADATA_VALIDATION_TIMEOUT_MS);
    await expect(validation).resolves.toEqual({ ok: true });

    const runtimeMetadata = (manager as any).loadModelMetadataForRuntime(backend);
    catalog.resolve([{ id: "future-model", name: "Future Model" }]);

    await expect(runtimeMetadata).resolves.toEqual([{ id: "future-model", name: "Future Model" }]);
    expect(backend.listModels).toHaveBeenCalledOnce();
  });
});

describe("SessionManager runtime handoffs", () => {
  const account = (id: string, active: boolean) => ({
    id, host: "https://github.com", login: `user-${id}`, plan: "business", organizations: [], active, usedPercent: null,
  });

  function createAccountBackend(activeId = "a") {
    const messages: string[] = [];
    const listeners = new Map<string, AgentSessionEventHandler>();
    let lost: ((info: AgentBackendDisconnect) => void) | undefined;
    const switchAccount = vi.fn(async (target: { login: string }) => {
      const choice = ["a", "b"].find((id) => account(id, false).login === target.login);
      if (!choice) throw new Error("Unknown account");
      activeId = choice;
    });
    const open = (sessionId: string) => makeAgentSessionStub({
      sessionId,
      switchAccount,
      send: async () => { messages.push(`${sessionId}:${activeId}`); },
      on: (handler: AgentSessionEventHandler) => {
        listeners.set(sessionId, handler);
        return () => listeners.delete(sessionId);
      },
    });
    return {
      ...createBackend([]),
      messages,
      switchAccount,
      onDisconnect(handler: (info: AgentBackendDisconnect) => void) {
        lost = handler;
        return () => { lost = undefined; };
      },
      disconnect: () => lost?.({ at: new Date().toISOString(), reason: "connection-closed" }),
      finish: (id: string) => listeners.get(id)?.({ type: "session.idle", data: {} }),
      listAccounts: async () => [account("a", activeId === "a"), account("b", activeId === "b")],
      getAccountAuth: async () => ({ authInfo: account(activeId, true) }),
      listModels: vi.fn(async () => [{ id: activeId, name: activeId }]),
      probeHealth: async () => true,
      getAccountQuota: async () => ({ account: activeId }),
      createSession: vi.fn(async (config: AgentSessionConfig) => open(String(config.sessionId ?? "new"))),
      resumeSession: vi.fn(async (id: string) => open(id)),
    };
  }

  it.each(["refresh", "switch"])("keeps active turns and steering on their owner during %s", async (change) => {
    const original = createAccountBackend();
    const selected = createAccountBackend();
    const { manager } = createManager([original, selected]);
    await manager.initialize();
    await manager.listModels();
    await manager.warmSession("idle");
    await manager.startWorkAndWaitForDelivery("busy", "one");
    await manager.startWorkAndWaitForDelivery("other", "two");

    const login = change === "refresh" ? "a" : "b";
    if (change === "refresh") {
      freezeLifecycleDeadlines();
      const catalog = deferred<{ id: string; name: string }[]>();
      selected.listModels.mockReturnValueOnce(catalog.promise);
      const refresh = manager.refreshModels();
      await vi.waitFor(() => expect(selected.listModels).toHaveBeenCalledOnce());
      await expect(manager.listModels()).resolves.toMatchObject([{ id: "a" }]);
      await manager.steerSession("busy", "while loading");
      catalog.resolve([{ id: "new-model", name: "New Model" }]);
      await expect(refresh).resolves.toMatchObject({ models: [{ id: "new-model" }], activeSessions: 2 });
      expect(selected.switchAccount).not.toHaveBeenCalled();
      vi.useRealTimers();
    } else {
      const result = await manager.switchCopilotAccount("b");
      expect(result.accounts.find((entry) => entry.active)?.id).toBe("b");
      await expect(manager.validateModelSelection({ model: "b" })).resolves.toEqual({ ok: true });
    }
    expect(manager.getActiveSessions().sort()).toEqual(["busy", "other"]);
    await expect(manager.getAccountQuota()).resolves.toEqual({ account: login });
    await manager.steerSession("busy", "adjust");
    expect(original.messages.at(-1)).toBe("busy:a");
    await manager.startWorkAndWaitForDelivery("idle", "three");
    const created = await manager.createSession();
    await manager.startWorkAndWaitForDelivery(created.sessionId, "four");
    original.finish("busy");
    await vi.waitFor(() => expect(manager.isSessionBusy("busy")).toBe(false));
    await manager.startWorkAndWaitForDelivery("busy", "five");
    expect(selected.messages).toEqual([`idle:${login}`, `new:${login}`, `busy:${login}`]);
    expect(original.stop).not.toHaveBeenCalled();
    expect(original.fence).not.toHaveBeenCalled();

    original.finish("other");
    await vi.waitFor(() => expect(original.fence).toHaveBeenCalledOnce());
    expect(manager.isSessionBusy("busy")).toBe(true);
    for (const id of ["idle", "new", "busy"]) selected.finish(id);
    await vi.waitFor(() => expect(manager.getActiveSessions()).toEqual([]));
    await manager.shutdown();
  });

  it.each([
    ["b", { BRIDGE_COPILOT_GITHUB_TOKEN: "test-token" }, 409],
    ["unknown", undefined, 404],
  ] as const)("refuses selection %s before starting a runtime", async (id, env, status) => {
    const original = createAccountBackend();
    const { manager, createBackendSpy } = createManager([original], env);
    await manager.initialize();
    const error = await manager.switchCopilotAccount(id).catch((cause) => cause);
    expect(error).toBeInstanceOf(CopilotAccountSwitchError);
    expect(error.status).toBe(status);
    expect(createBackendSpy).toHaveBeenCalledOnce();
    await manager.shutdown();
  });

  it.each(["failed", "wrong login"])("discards a candidate with a %s switch without disturbing the chat", async (failure) => {
    const original = createAccountBackend();
    const candidate = createAccountBackend();
    if (failure === "failed") candidate.switchAccount.mockRejectedValueOnce(new Error("switch refused"));
    else candidate.switchAccount.mockResolvedValueOnce(undefined);
    const { manager } = createManager([original, candidate]);
    await manager.initialize();
    await manager.startWorkAndWaitForDelivery("busy", "one");
    await expect(manager.switchCopilotAccount("b")).rejects.toThrow(failure === "failed" ? "switch refused" : "did not activate");
    expect(candidate.fence).toHaveBeenCalledOnce();
    expect(original.stop).not.toHaveBeenCalled();
    await manager.steerSession("busy", "two");
    expect(original.messages).toEqual(["busy:a", "busy:a"]);
    expect((await manager.listCopilotAccounts()).accounts.find((entry) => entry.active)?.id).toBe("a");
    original.finish("busy");
    await vi.waitFor(() => expect(manager.isSessionBusy("busy")).toBe(false));
    await manager.shutdown();
  });

  it("uses the new account if the first message arrives after a switch during creation", async () => {
    const original = createAccountBackend();
    const selected = createAccountBackend();
    const { manager } = createManager([original, selected]);
    await manager.initialize();
    const pending = deferred<void>();
    const create = original.createSession.getMockImplementation()!;
    original.createSession.mockImplementationOnce(async (config) => { await pending.promise; return create(config); });
    const { sessionId } = await manager.createSession({ background: true, expectedSessionId: crypto.randomUUID() });
    await manager.switchCopilotAccount("b");
    const accepted = manager.startWorkAndWaitForDelivery(sessionId, "first message");
    pending.resolve();
    await accepted;
    expect(selected.messages).toEqual([`${sessionId}:b`]);
    expect(original.messages).toEqual([]);
    selected.finish(sessionId);
    await vi.waitFor(() => expect(manager.isSessionBusy(sessionId)).toBe(false));
    await manager.shutdown();
  });

  it("defers fencing an unreleased idle handle until the last old turn finishes", async () => {
    const original = createAccountBackend();
    const selected = createAccountBackend();
    const { manager } = createManager([original, selected]);
    await manager.initialize();
    const idle = await original.resumeSession("idle");
    idle.release = async () => ({ status: "uncertain" });
    original.resumeSession.mockResolvedValueOnce(idle);
    await manager.warmSession("idle");
    await manager.startWorkAndWaitForDelivery("busy", "one");
    freezeLifecycleDeadlines();
    try {
      await manager.switchCopilotAccount("b");
      await manager._drainCacheQueue();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(original.fence).not.toHaveBeenCalled();
      await manager.startWorkAndWaitForDelivery("new", "two");
      expect(selected.messages).toEqual(["new:b"]);
    } finally {
      vi.useRealTimers();
    }
    original.finish("busy");
    await vi.waitFor(() => expect(original.fence).toHaveBeenCalledOnce());
    selected.finish("new");
    await vi.waitFor(() => expect(manager.getActiveSessions()).toEqual([]));
    await manager.shutdown();
  });

  it.each(["refresh", "switch"])("fences the %s candidate when shutdown races startup", async (change) => {
    const candidate = createAccountBackend();
    const gate = deferred<void>();
    candidate.start.mockReturnValueOnce(gate.promise);
    const { manager } = createManager([createAccountBackend(), candidate]);
    await manager.initialize();
    freezeLifecycleDeadlines();
    const rejected = expect(change === "refresh" ? manager.refreshModels() : manager.switchCopilotAccount("b"))
      .rejects.toThrow("restarting");
    await vi.waitFor(() => expect(candidate.start).toHaveBeenCalledOnce());
    await manager.shutdown();
    gate.resolve();
    await rejected;
    expect(candidate.fence).toHaveBeenCalledOnce();
    expect(candidate.switchAccount).not.toHaveBeenCalled();
    expect(manager.getBackendStatus().state).toBe("stopped");
  });

  it("coalesces adjacent refreshes but not across a queued account change", async () => {
    const selected = createAccountBackend();
    const { manager, createBackendSpy } = createManager([
      createAccountBackend(), createAccountBackend(), selected, createAccountBackend("b"),
    ]);
    await manager.initialize();
    const [a, againA, first, repeated, b, againB] = await Promise.all([
      manager.refreshModels(), manager.refreshModels(),
      manager.switchCopilotAccount("b"), manager.switchCopilotAccount("b"),
      manager.refreshModels(), manager.refreshModels(),
    ]);
    expect(a.models[0]?.id).toBe("a");
    expect(againA).toEqual(a);
    expect(first.accounts.find((entry) => entry.active)?.id).toBe("b");
    expect(repeated).toEqual(first);
    expect(b.models[0]?.id).toBe("b");
    expect(againB).toEqual(b);
    expect(createBackendSpy).toHaveBeenCalledTimes(4);
    await manager.shutdown();
  });

  it("keeps a timed-out resume on its old runtime until the late handle is released", async () => {
    const original = createAccountBackend();
    const selected = createAccountBackend();
    const { manager } = createManager([original, selected]);
    await manager.initialize();
    freezeLifecycleDeadlines();
    const handle = await original.resumeSession("slow");
    const pending = deferred<typeof handle>();
    original.resumeSession.mockReturnValueOnce(pending.promise);
    const failed = expect(manager.warmSession("slow")).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(SESSION_RESUME_TIMEOUT_MS);
    await failed;
    await manager.refreshModels();
    await expect(manager.warmSession("slow")).rejects.toThrow("reconnecting");
    expect(original.fence).not.toHaveBeenCalled();
    pending.resolve(handle);
    await vi.waitFor(() => expect(original.fence).toHaveBeenCalledOnce());
    await manager.warmSession("slow");
    expect(manager.isSessionWarm("slow")).toBe(true);
    await manager.shutdown();
  });

  it("discards the candidate and recovers if the current runtime dies during refresh", async () => {
    const original = createAccountBackend();
    const candidate = createAccountBackend();
    const recovery = createAccountBackend();
    const gate = deferred<void>();
    candidate.start.mockReturnValueOnce(gate.promise);
    const { manager } = createManager([original, candidate, recovery]);
    await manager.initialize();
    freezeLifecycleDeadlines();
    const rejected = expect(manager.refreshModels()).rejects.toThrow("reconnecting");
    await vi.waitFor(() => expect(candidate.start).toHaveBeenCalledOnce());
    original.disconnect();
    gate.resolve();
    await rejected;
    await vi.waitFor(() => expect(manager.getBackendStatus().recoveryCount).toBe(1));
    expect(candidate.fence).toHaveBeenCalledOnce();
    expect(recovery.start).toHaveBeenCalledOnce();
    await manager.shutdown();
  });

  it.each(["previous", "current"])("losing the %s runtime leaves the other account's turn running", async (lost) => {
    const original = createAccountBackend();
    const selected = createAccountBackend();
    const recovery = createAccountBackend("b");
    const { manager } = createManager([original, selected, recovery]);
    await manager.initialize();
    await manager.startWorkAndWaitForDelivery("old", "one", undefined, { attentionMode: "quiet" });
    await manager.switchCopilotAccount("b");
    await manager.startWorkAndWaitForDelivery("new", "two", undefined, { attentionMode: "quiet" });
    const [failed, remaining, id] = lost === "current" ? [selected, original, "old"] as const : [original, selected, "new"] as const;
    failed.disconnect();
    await vi.waitFor(() => {
      expect(failed.fence).toHaveBeenCalledOnce();
      expect(manager.getBackendStatus().state).toBe("ready");
      expect(manager.getActiveSessions()).toEqual([id]);
    });
    await manager.steerSession(id, "three");
    expect(remaining.messages).toHaveLength(2);
    remaining.finish(id);
    await vi.waitFor(() => expect(manager.getActiveSessions()).toEqual([]));
    await manager.shutdown();
  });
});
