import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "../session-manager.js";
import { setupTestDb, createTestBus, makeAgentSessionStub, makeTestDir } from "./helpers.js";
import { createEventBusRegistry } from "../event-bus.js";
import { createSessionTitlesStore } from "../session-titles.js";
import { readPersistedSessionModelState } from "../session-model-state-sidecar.js";
import type { AgentCurrentModel, AgentModelSwitchResult, AgentSetModelOptions } from "../agent-backend/types.js";

function createManager(copilotHome?: string) {
  const db = setupTestDb();
  return new SessionManager({
    globalBus: createTestBus(),
    eventBusRegistry: createEventBusRegistry(),
    sessionTitles: createSessionTitlesStore(db),
    taskStore: {
      findTaskBySessionId: vi.fn().mockReturnValue(null),
    } as any,
    settingsStore: {
      getMcpServers: () => ({}),
      getSettings: () => ({}),
    } as any,
    config: { sessionMcpServers: {} },
    ...(copilotHome ? { copilotHome } : {}),
  }) as any;
}

function createMockSession(currentModelId?: string) {
  let current: AgentCurrentModel = {
    ...(currentModelId ? { modelId: currentModelId } : {}),
  };
  const setModel = vi.fn(async (model: string, options?: AgentSetModelOptions): Promise<AgentModelSwitchResult | undefined> => {
    current = {
      modelId: model,
      ...(options?.reasoningEffort
        ? { reasoningEffort: options.reasoningEffort }
        : current.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}),
    };
    return { status: "applied", deferred: false, modelId: model };
  });
  const getCurrent = vi.fn(async (): Promise<AgentCurrentModel> => current);
  return makeAgentSessionStub({
    setModel,
    getCurrentModel: getCurrent,
    disconnect: vi.fn(),
  });
}

const GPT_55_TIERED_MODEL = {
  id: "gpt-5.5",
  name: "GPT-5.5",
  capabilities: {
    limits: {
      max_context_window_tokens: 1_050_000,
      max_prompt_tokens: 922_000,
      max_output_tokens: 128_000,
    },
  },
  billing: {
    tokenPrices: {
      inputPrice: 500,
      outputPrice: 3000,
      cachePrice: 50,
      batchSize: 1_000_000,
      contextMax: 272_000,
      longContext: {
        inputPrice: 1000,
        outputPrice: 4500,
        cachePrice: 100,
        contextMax: 922_000,
      },
    },
  },
};

const DEFAULT_CONTEXT_CAPABILITIES = {
  limits: {
    max_context_window_tokens: 272_000,
    max_prompt_tokens: 144_000,
  },
};

const ADAPTIVE_MODEL = {
  id: "adaptive-model",
  name: "Adaptive Model",
  supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  capabilities: {
    supports: { adaptive_thinking: "optional" as const },
  },
};

describe("SessionManager.setSessionModel", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("calls setModel on a cached session and returns model info, including reasoningEffort", async () => {
    const manager = createManager();
    const session = createMockSession("gpt-5.5");
    manager.backend = {};
    manager.sessionObjects.set("session-1", session);

    const stale = await manager.setSessionModel("session-1", "adaptive-model", undefined, undefined, {
      expectedModel: "older-model", compactionDecision: "compact",
    });
    expect(stale).toMatchObject({ status: "cancelled", sourceChanged: true });
    expect(session.setModel).not.toHaveBeenCalled();

    // without reasoningEffort
    const result1 = await manager.setSessionModel("session-1", "gpt-5.5");
    expect(session.setModel).toHaveBeenCalledWith("gpt-5.5", undefined);
    expect(result1).toEqual({ status: "applied", model: "gpt-5.5", modelId: "gpt-5.5" });

    // with reasoningEffort
    session.setModel.mockClear();
    manager.modelMetadata = [ADAPTIVE_MODEL];
    const result2 = await manager.setSessionModel("session-1", "adaptive-model", "high");
    expect(session.setModel).toHaveBeenCalledWith("adaptive-model", { reasoningEffort: "high" });
    expect(result2).toMatchObject({ model: "adaptive-model", reasoningEffort: "high" });
  });

  it("keeps only a Copilot Fusion level when switching to it, never a reasoning level or context tier", async () => {
    const manager = createManager();
    const session = createMockSession("gpt-5.6-sol");
    session.getCurrentModel
      .mockResolvedValueOnce({
        modelId: "gpt-5.6-sol",
        reasoningEffort: "xhigh",
        contextTier: "long_context",
      })
      .mockResolvedValueOnce({ modelId: "auto" });
    manager.backend = {};
    manager.modelMetadata = [{
      id: "auto",
      name: "Copilot Fusion",
      selectionMode: "dynamic",
      supportedReasoningEfforts: ["balance", "hydrafusion"],
    }];
    manager.sessionObjects.set("session-1", session);

    const result = await manager.setSessionModel("session-1", "auto", undefined, "long_context");

    expect(session.setModel).toHaveBeenCalledWith("auto", undefined);
    expect(result).toEqual({ status: "applied", model: "auto", modelId: "auto" });

    session.getCurrentModel
      .mockResolvedValueOnce({ modelId: "auto" })
      .mockResolvedValueOnce({ modelId: "auto", reasoningEffort: "hydrafusion" });
    await manager.setSessionModel("session-1", "auto", "hydrafusion");
    expect(session.setModel).toHaveBeenLastCalledWith("auto", { reasoningEffort: "hydrafusion" });

    // Leaving Fusion, its tier is not a reasoning level for the next model.
    session.getCurrentModel
      .mockResolvedValueOnce({ modelId: "auto", reasoningEffort: "hydrafusion" })
      .mockResolvedValueOnce({ modelId: "gpt-5.6-sol" });
    await manager.setSessionModel("session-1", "gpt-5.6-sol");
    expect(session.setModel).toHaveBeenLastCalledWith("gpt-5.6-sol", undefined);
  });

  it("selects the native default context tier without capability overrides", async () => {
    const manager = createManager(makeTestDir("model-context-default"));
    const session = createMockSession("gpt-5.5");
    session.getCurrentModel
      .mockResolvedValueOnce({ modelId: "gpt-5.5" })
      .mockResolvedValueOnce({ modelId: "gpt-5.5", contextTier: "default" })
      .mockResolvedValueOnce({ modelId: "gpt-5.5", contextTier: "default" });
    manager.backend = {};
    manager.modelMetadata = [GPT_55_TIERED_MODEL];
    manager.sessionObjects.set("session-1", session);

    const result = await manager.setSessionModel("session-1", "gpt-5.5", undefined, "default");

    expect(session.setModel).toHaveBeenCalledWith("gpt-5.5", {
      contextTier: "default",
    });
    expect(result).toMatchObject({ model: "gpt-5.5", contextTier: "default" });
    await expect(manager.getSessionModelState("session-1")).resolves.toMatchObject({
      model: "gpt-5.5",
      contextTier: "default",
    });
  });

  it("preserves long context when the live SDK omits the selected tier", async () => {
    const copilotHome = makeTestDir("model-context-long");
    const manager = createManager(copilotHome);
    const session = createMockSession("gpt-5.5");
    session.getCurrentModel
      .mockResolvedValueOnce({ modelId: "gpt-5.5" })
      .mockResolvedValueOnce({ modelId: "gpt-5.5" });
    manager.backend = {};
    manager.modelMetadata = [GPT_55_TIERED_MODEL];
    manager.sessionObjects.set("session-1", session);

    const result = await manager.setSessionModel("session-1", "gpt-5.5", undefined, "long_context");

    expect(session.setModel).toHaveBeenCalledWith("gpt-5.5", {
      contextTier: "long_context",
    });
    expect(result).toMatchObject({ model: "gpt-5.5", contextTier: "long_context" });
    expect(readPersistedSessionModelState(join(copilotHome, "session-state", "session-1")))
      .toMatchObject({
        model: "gpt-5.5",
        contextTier: "long_context",
      });
    await expect(manager.getSessionModelState("session-1")).resolves.toMatchObject({
      model: "gpt-5.5",
      contextTier: "long_context",
    });
  });

  it("resumes a cold (non-cached) session WITHOUT model config, then sets model", async () => {
    const manager = createManager();
    const session = createMockSession("previous-model");
    const resumeSession = vi.fn().mockResolvedValue(session);
    manager.backend = { resumeSession };

    const result = await manager.setSessionModel("cold-session", "gpt-5.5");

    // Should resume without model config
    expect(resumeSession).toHaveBeenCalledWith(
      "cold-session",
      expect.not.objectContaining({ model: expect.anything() }),
    );
    // Should call setModel after resume
    expect(session.setModel).toHaveBeenCalledWith("gpt-5.5", undefined);
    expect(result.model).toBe("gpt-5.5");
    // Should cache the resumed session
    expect(manager.sessionObjects.get("cold-session")).toBe(session);
    expect(manager.isSessionWarm("cold-session")).toBe(true);

    await expect(manager.unloadIdleSession("cold-session", "test")).resolves.toBe(true);

    expect(manager.isSessionWarm("cold-session")).toBe(false);
    await expect(manager.unloadIdleSession("cold-session", "test")).resolves.toBe(false);
    expect(session.disconnect).toHaveBeenCalledTimes(1);
  });

  it("restores a legacy tier on resume without replaying calculated capability overrides", async () => {
    const copilotHome = makeTestDir("model-context-resume");
    const manager = createManager(copilotHome);
    const session = createMockSession("previous-model");
    const resumeSession = vi.fn().mockResolvedValue(session);
    manager.backend = { resumeSession };
    mkdirSync(join(copilotHome, "session-state", "cold-session"), { recursive: true });
    writeFileSync(
      join(copilotHome, "session-state", "cold-session", "bridge-model-state.json"),
      JSON.stringify({ model: "gpt-5.5", contextTier: "default", modelCapabilities: DEFAULT_CONTEXT_CAPABILITIES }),
    );

    await manager.setSessionModel("cold-session", "claude-opus-4.7");

    expect(resumeSession).toHaveBeenCalledWith(
      "cold-session",
      expect.objectContaining({
        contextTier: "default",
      }),
    );
    expect(resumeSession.mock.calls[0][1]).not.toHaveProperty("modelCapabilities");
    expect(JSON.parse(readFileSync(
      join(copilotHome, "session-state", "cold-session", "bridge-model-state.json"), "utf8",
    ))).not.toHaveProperty("modelCapabilities");
  });

  it("restores a legacy long tier without generating capability overrides", async () => {
    const copilotHome = makeTestDir("model-context-resume-long-backfill");
    const manager = createManager(copilotHome);
    const session = createMockSession("previous-model");
    const resumeSession = vi.fn().mockResolvedValue(session);
    manager.backend = { resumeSession };
    manager.modelMetadata = [GPT_55_TIERED_MODEL];
    mkdirSync(join(copilotHome, "session-state", "cold-session"), { recursive: true });
    writeFileSync(
      join(copilotHome, "session-state", "cold-session", "bridge-model-state.json"),
      JSON.stringify({ model: "gpt-5.5", contextTier: "long_context" }),
    );

    await manager.setSessionModel("cold-session", "claude-opus-4.7");

    expect(resumeSession).toHaveBeenCalledWith(
      "cold-session",
      expect.objectContaining({
        contextTier: "long_context",
      }),
    );
    expect(resumeSession.mock.calls[0][1]).not.toHaveProperty("modelCapabilities");
  });

  it.each(["default", null] as const)("lets the native journal restore tier %s instead of the sidecar", async (contextTier) => {
    const copilotHome = makeTestDir("model-context-native-resume");
    const manager = createManager(copilotHome);
    const resumeSession = vi.fn().mockResolvedValue(createMockSession("gpt-5.5"));
    manager.backend = { resumeSession };
    const dir = join(copilotHome, "session-state", "cold-session");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "bridge-model-state.json"), JSON.stringify({
      model: "gpt-5.5", contextTier: "long_context", modelCapabilities: DEFAULT_CONTEXT_CAPABILITIES,
    }));
    writeFileSync(join(dir, "events.jsonl"), JSON.stringify({
      type: "session.start", data: { selectedModel: "gpt-5.5", contextTier },
    }));

    await manager.setSessionModel("cold-session", "claude-opus-4.7");

    expect(resumeSession.mock.calls[0][1]).not.toHaveProperty("contextTier");
    expect(resumeSession.mock.calls[0][1]).not.toHaveProperty("modelCapabilities");
  });

  it("uses the native effort setter for turn preferences without changing tiers or switching models", async () => {
    const manager = createManager(makeTestDir("native-turn-effort"));
    manager.modelMetadata = [{ ...GPT_55_TIERED_MODEL, supportedReasoningEfforts: ["low", "medium", "high"] }];
    const session = createMockSession("gpt-5.5");
    session.getCurrentModel.mockResolvedValue({ modelId: "gpt-5.5", reasoningEffort: "low", contextTier: "long_context" });
    const setReasoningEffort = vi.fn().mockResolvedValue(undefined);
    session.setReasoningEffort = setReasoningEffort;

    await manager.applyTurnReasoningEffort("session-1", session, "max");
    await manager.applyTurnReasoningEffort("session-1", session, "max");

    expect(setReasoningEffort).toHaveBeenCalledExactlyOnceWith("high");
    expect(session.setModel).not.toHaveBeenCalled();
  });

  it("reports a failed effort update and retries it on the next turn", async () => {
    const manager = createManager(makeTestDir("native-turn-effort-retry"));
    manager.modelMetadata = [{ id: "model", supportedReasoningEfforts: ["low", "high"] }];
    const session = createMockSession("model");
    session.setReasoningEffort = vi.fn().mockRejectedValueOnce(new Error("Native effort failed")).mockResolvedValue(undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await manager.applyTurnReasoningEffort("session-1", session, "high");
    await manager.applyTurnReasoningEffort("session-1", session, "high");

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Native effort failed"));
    expect(session.setReasoningEffort).toHaveBeenCalledTimes(2);
    expect(session.setModel).not.toHaveBeenCalled();
  });

  it("does not let a superseded cold switch resume overwrite a newer cached session", async () => {
    const manager = createManager();
    const resumedSession = createMockSession("stale-resume-model");
    const newerSession = createMockSession("newer-cached-model");
    let resolveResume!: (session: typeof resumedSession) => void;
    const resumeSession = vi.fn(() => new Promise<typeof resumedSession>((resolve) => {
      resolveResume = resolve;
    }));
    manager.backend = { resumeSession };

    const switching = manager.setSessionModel("cold-session", "gpt-5.5");
    await vi.waitFor(() => expect(resumeSession).toHaveBeenCalledTimes(1));
    manager.sessionObjects.set("cold-session", newerSession);

    resolveResume(resumedSession);
    await switching;

    expect(manager.sessionObjects.get("cold-session")).toBe(newerSession);
    expect(resumedSession.disconnect).not.toHaveBeenCalled();
    expect(resumedSession.setModel).not.toHaveBeenCalled();
    expect(newerSession.setModel).toHaveBeenCalledWith("gpt-5.5", undefined);
  });

  it("marks the session busy until the model switch finishes", async () => {
    const manager = createManager();
    let resolveSetModel!: () => void;
    const session = createMockSession("gpt-5.5");
    session.setModel = vi.fn(() => new Promise<undefined>((resolve) => {
      resolveSetModel = () => resolve(undefined);
    }));
    manager.backend = {};
    manager.sessionObjects.set("session-1", session);

    const switching = manager.setSessionModel("session-1", "gpt-5.5");

    expect(manager.isSessionBusy("session-1")).toBe(true);
    expect(manager.getSessionRunState("session-1")).toBe("busy");
    expect(manager.getActiveSessions()).toEqual(["session-1"]);
    await expect(manager.setSessionModel("session-1", "claude-opus-4.7"))
      .rejects.toThrow("Cannot switch model on a busy session");

    resolveSetModel();
    await switching;

    expect(manager.isSessionBusy("session-1")).toBe(false);
    expect(manager.getSessionRunState("session-1")).toBe("idle");
    expect(manager.getActiveSessions()).toEqual([]);
  });

  it("defers global eviction while a cached model switch is in progress", async () => {
    const manager = createManager();
    let resolveSetModel!: () => void;
    const session = createMockSession("gpt-5.5");
    session.setModel = vi.fn(() => new Promise<undefined>((resolve) => {
      resolveSetModel = () => resolve(undefined);
    }));
    manager.backend = {};
    manager.sessionObjects.set("session-1", session);

    const switching = manager.setSessionModel("session-1", "gpt-5.5");
    await manager.evictAllCachedSessions();
    await vi.waitFor(() => expect(session.setModel).toHaveBeenCalled());

    expect(session.disconnect).not.toHaveBeenCalled();
    expect(manager.sessionObjects.get("session-1")).toBe(session);

    resolveSetModel();
    await switching;
    await manager._drainCacheQueue();

    expect(session.disconnect).toHaveBeenCalledTimes(1);
    expect(manager.sessionObjects.has("session-1")).toBe(false);
  });

  it("defers global eviction while a cold model switch is resuming", async () => {
    const manager = createManager();
    let resolveResume!: (session: ReturnType<typeof createMockSession>) => void;
    const session = createMockSession("gpt-5.5");
    const resumeSession = vi.fn(() => new Promise<typeof session>((resolve) => {
      resolveResume = resolve;
    }));
    manager.backend = { resumeSession };

    const switching = manager.setSessionModel("cold-session", "gpt-5.5");
    await vi.waitFor(() => expect(resumeSession).toHaveBeenCalledTimes(1));
    await manager.evictAllCachedSessions();

    expect(manager.sessionObjects.has("cold-session")).toBe(false);

    resolveResume(session);
    await switching;
    await manager._drainCacheQueue();

    expect(session.disconnect).toHaveBeenCalledTimes(1);
    expect(manager.sessionObjects.has("cold-session")).toBe(false);
  });

  it("preserves effort from the journal when the runtime cannot report the current model", async () => {
    const copilotHome = makeTestDir("model-switch-preserve-reasoning");
    const sessionDir = join(copilotHome, "session-state", "session-1");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "events.jsonl"),
      JSON.stringify({ type: "session.start", data: { selectedModel: "gpt-5.5", reasoningEffort: "high" } }),
    );
    const manager = createManager(copilotHome);
    const session = createMockSession("claude-opus-4.7");
    session.getCurrentModel
      .mockRejectedValueOnce(new Error("Live model unavailable"))
      .mockResolvedValueOnce({ modelId: "claude-opus-4.7", reasoningEffort: "high" });
    manager.backend = {};
    manager.sessionObjects.set("session-1", session);

    const result = await manager.setSessionModel("session-1", "claude-opus-4.7");

    expect(session.setModel).toHaveBeenCalledWith("claude-opus-4.7", { reasoningEffort: "high" });
    expect(result).toMatchObject({ model: "claude-opus-4.7", reasoningEffort: "high" });
  });

  it("preserves live reasoningEffort on back-to-back switches before events catch up", async () => {
    const copilotHome = makeTestDir("model-switch-live-reasoning-preserve");
    const sessionDir = join(copilotHome, "session-state", "session-1");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "events.jsonl"),
      JSON.stringify({ type: "session.start", data: { selectedModel: "gpt-5.5", reasoningEffort: "low" } }),
    );
    const manager = createManager(copilotHome);
    const setModel = vi.fn(async () => {});
    const getCurrent = vi.fn()
      .mockResolvedValueOnce({ modelId: "gpt-5.5", reasoningEffort: "low" })
      .mockResolvedValueOnce({ modelId: "gpt-5.5", reasoningEffort: "high" })
      .mockResolvedValueOnce({ modelId: "gpt-5.5", reasoningEffort: "high" })
      .mockResolvedValueOnce({ modelId: "claude-opus-4.7", reasoningEffort: "high" });
    const session = makeAgentSessionStub({
      setModel,
      getCurrentModel: getCurrent,
      disconnect: vi.fn(),
    });
    manager.backend = {};
    manager.sessionObjects.set("session-1", session);

    await manager.setSessionModel("session-1", "gpt-5.5", "high");
    await manager.setSessionModel("session-1", "claude-opus-4.7");

    expect(setModel).toHaveBeenNthCalledWith(1, "gpt-5.5", { reasoningEffort: "high" });
    expect(setModel).toHaveBeenNthCalledWith(2, "claude-opus-4.7", { reasoningEffort: "high" });
  });

  it("switches a chat the runtime never saved by making it on the target, not its stored model", async () => {
    const copilotHome = makeTestDir("model-switch-unsaved");
    const manager = createManager(copilotHome);
    const dir = join(copilotHome, "session-state", "session-1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "bridge-launch-context.json"), "{}");
    writeFileSync(join(dir, "bridge-model-state.json"), JSON.stringify({
      model: "retired-model", reasoningEffort: "high", contextTier: "long_context",
    }));
    const session = createMockSession("gpt-5.5");
    (session as any).sessionId = "session-1";
    const createSession = vi.fn().mockResolvedValue(session);
    manager.backend = {
      resumeSession: vi.fn().mockRejectedValue(new Error("Session not found: session-1")),
      createSession,
    };
    manager.modelMetadata = [GPT_55_TIERED_MODEL];

    const result = await manager.setSessionModel("session-1", "gpt-5.5", undefined, "long_context", {
      expectedModel: "retired-model",
    });

    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession.mock.calls[0][0]).toMatchObject({ sessionId: "session-1", model: "gpt-5.5" });
    expect(session.setModel).toHaveBeenCalledWith("gpt-5.5", { reasoningEffort: "high", contextTier: "long_context" });
    expect(result).toMatchObject({ status: "applied", model: "gpt-5.5", contextTier: "long_context" });
    expect(readPersistedSessionModelState(dir)).toMatchObject({
      model: "gpt-5.5", reasoningEffort: "high", contextTier: "long_context",
    });
  });

  it("leaves a never-saved chat on its stored model when the switch expected another one", async () => {
    const copilotHome = makeTestDir("model-switch-unsaved-stale");
    const manager = createManager(copilotHome);
    const dir = join(copilotHome, "session-state", "session-1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "bridge-launch-context.json"), "{}");
    writeFileSync(join(dir, "bridge-model-state.json"), JSON.stringify({ model: "other-model" }));
    const session = createMockSession("other-model");
    (session as any).sessionId = "session-1";
    const createSession = vi.fn().mockResolvedValue(session);
    manager.backend = {
      resumeSession: vi.fn().mockRejectedValue(new Error("Session not found: session-1")),
      createSession,
    };

    const result = await manager.setSessionModel("session-1", "gpt-5.5", undefined, undefined, {
      expectedModel: "retired-model",
    });

    expect(result).toMatchObject({ status: "cancelled", sourceChanged: true });
    expect(createSession.mock.calls[0]?.[0]?.model).not.toBe("gpt-5.5");
    expect(session.setModel).not.toHaveBeenCalled();
    expect(readPersistedSessionModelState(dir).model).toBe("other-model");
  });

  it("rejects busy sessions", async () => {
    const manager = createManager();
    manager.backend = { resumeSession: vi.fn() };
    manager.sessionRuns.set("busy-session", {
      state: "busy",
      startedAt: Date.now(),
      lastEventAt: Date.now(),
    });

    await expect(manager.setSessionModel("busy-session", "gpt-5.5")).rejects.toThrow(
      "Cannot switch model on a busy session",
    );
    expect(manager.backend.resumeSession).not.toHaveBeenCalled();
  });

  it("rejects when client is not initialized", async () => {
    const manager = createManager();
    // client is null by default

    await expect(manager.setSessionModel("session-1", "gpt-5.5")).rejects.toThrow(
      "SessionManager not initialized",
    );
  });

  describe("compaction handshake", () => {
    const CONFIRMATION = { targetModelDisplayName: "GPT-5 mini", currentTokens: 156_169, targetLimit: 128_000 };
    const persistedState = (copilotHome: string) =>
      readPersistedSessionModelState(join(copilotHome, "session-state", "session-1"));

    it("returns the runtime confirmation without switching or persisting when the conversation does not fit", async () => {
      const copilotHome = makeTestDir("model-switch-needs-compaction");
      const manager = createManager(copilotHome);
      const session = createMockSession("gpt-5.4-mini");
      session.setModel.mockResolvedValueOnce({
        status: "confirmation_required",
        deferred: false,
        modelId: "gpt-5.4-mini",
        confirmation: CONFIRMATION,
      });
      manager.backend = {};
      manager.sessionObjects.set("session-1", session);

      const result = await manager.setSessionModel("session-1", "gpt-5-mini");

      expect(session.setModel).toHaveBeenCalledWith("gpt-5-mini", undefined);
      expect(result).toEqual({ status: "confirmation_required", model: "gpt-5-mini", confirmation: CONFIRMATION });
      expect(persistedState(copilotHome)).toEqual({});
      expect(manager.isSessionBusy("session-1")).toBe(false);
    });

    it("forwards a compact decision and persists the applied switch", async () => {
      const copilotHome = makeTestDir("model-switch-compact");
      const manager = createManager(copilotHome);
      const session = createMockSession("gpt-5.4-mini");
      manager.backend = {};
      manager.sessionObjects.set("session-1", session);

      const result = await manager.setSessionModel("session-1", "gpt-5-mini", undefined, undefined, {
        compactionDecision: "compact",
      });

      expect(session.setModel).toHaveBeenCalledWith("gpt-5-mini", { compactionDecision: "compact" });
      expect(result).toEqual({ status: "applied", model: "gpt-5-mini", modelId: "gpt-5-mini" });
      expect(persistedState(copilotHome)).toMatchObject({ model: "gpt-5-mini" });
    });

    it("reports cancelled instead of asking again when compaction still does not fit", async () => {
      const copilotHome = makeTestDir("model-switch-compact-still-too-large");
      const manager = createManager(copilotHome);
      const session = createMockSession("gpt-5.4-mini");
      session.setModel.mockResolvedValueOnce({
        status: "confirmation_required",
        modelId: "gpt-5.4-mini",
        confirmation: CONFIRMATION,
        warning: "The conversation is still too large.",
      });
      manager.backend = {};
      manager.sessionObjects.set("session-1", session);

      const result = await manager.setSessionModel("session-1", "gpt-5-mini", undefined, undefined, {
        compactionDecision: "compact",
      });

      expect(result).toEqual({
        status: "cancelled",
        model: "gpt-5-mini",
        warning: "The conversation is still too large.",
      });
      expect(persistedState(copilotHome)).toEqual({});
    });

    it.each([
      ["a runtime cancellation", { status: "cancelled", modelId: "gpt-5.4-mini" }],
      ["a confirmation without details", { status: "confirmation_required", modelId: "gpt-5.4-mini" }],
    ])("treats %s as cancelled", async (_label, switchResult) => {
      const copilotHome = makeTestDir("model-switch-cancelled");
      const manager = createManager(copilotHome);
      const session = createMockSession("gpt-5.4-mini");
      session.setModel.mockResolvedValueOnce(switchResult);
      manager.backend = {};
      manager.sessionObjects.set("session-1", session);

      const result = await manager.setSessionModel("session-1", "gpt-5-mini", undefined, undefined, {
        compactionDecision: "cancel",
      });

      expect(session.setModel).toHaveBeenCalledWith("gpt-5-mini", { compactionDecision: "cancel" });
      expect(result).toEqual({ status: "cancelled", model: "gpt-5-mini" });
      expect(persistedState(copilotHome)).toEqual({});
    });
  });
});

describe("SessionManager.unloadIdleSession", () => {
  it("leaves a session loaded while Bridge holds it", async () => {
    const manager = createManager();
    const session = createMockSession("gpt-5.5");
    manager.sessionObjects.set("held-session", session);
    manager.sessionHolds.start("held-session", "model-switching");

    await expect(manager.unloadIdleSession("held-session", "test")).resolves.toBe(false);

    expect(manager.isSessionWarm("held-session")).toBe(true);
    expect(session.disconnect).not.toHaveBeenCalled();
  });
});
