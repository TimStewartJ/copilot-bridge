import { afterEach, describe, expect, it, vi } from "vitest";

import { BridgeToolsMcpServer } from "../../agent-tools-mcp/server.js";
import { createTaskStore, type TaskStore } from "../../task-store.js";
import { defineBridgeTool } from "../../agent-tools-mcp/adapter.js";
import { createEventBusRegistry } from "../../event-bus.js";
import { createMcpServerStore } from "../../mcp-server-store.js";
import { createSessionTitlesStore } from "../../session-titles.js";
import type { SessionConfigBuilderDeps } from "../../session-config-builder.js";
import { SessionManager, type SessionConfigProfile, type SessionManagerDeps } from "../../session-manager.js";
import { createTestBus, makeAgentSessionStub, makeTestRuntimePaths, setupTestDb } from "../../__tests__/helpers.js";
import { applyHelmChatProfile, applyHelmSessionProfile } from "../helm-session-profile.js";
import { createHelmThinkerStore } from "../thinker/store.js";
import { archiveThinkerSession } from "../retention.js";
import { retentionFixture } from "./retention-fixture.js";
import type { AppContext } from "../../app-context.js";

const HELM_TOOLS = [
  defineBridgeTool("bridge_overview", { description: "Overview", handler: async () => "ok" }),
  defineBridgeTool("task_list", { description: "Tasks", handler: async () => "ok" }),
];

const MODEL = "gpt-5.6-luna";

function createFakeSession(sessionId: string, tools: Array<{ name: string }>, reasoningEffort?: string) {
  const handlers = new Set<(event: any) => void>();
  const current = { modelId: MODEL, reasoningEffort };
  const calls: string[] = [];
  return makeAgentSessionStub({
    sessionId,
    calls,
    getCurrentModel: vi.fn(async () => ({ ...current })),
    setModel: vi.fn(async (_model: string, options?: { reasoningEffort?: string }) => {
      calls.push(`setModel:${options?.reasoningEffort}`);
      current.reasoningEffort = options?.reasoningEffort;
      return undefined;
    }),
    setReasoningEffort: vi.fn(async (effort: string) => {
      calls.push(`setReasoningEffort:${effort}`);
      current.reasoningEffort = effort;
    }),
    send: vi.fn(async () => {
      calls.push("send");
      const timestamp = new Date().toISOString();
      for (const handler of handlers) handler({ type: "user.message", data: {}, timestamp });
      for (const handler of handlers) handler({ type: "session.idle", data: {}, timestamp });
    }),
    abort: vi.fn(async () => undefined),
    disconnect: vi.fn(),
    on: vi.fn((handler: (event: any) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    }),
    initializeTools: vi.fn(async () => undefined),
    getCurrentToolMetadata: vi.fn(async () => ({
      tools: tools.map((tool) => ({ name: tool.name, description: "", input_schema: {}, deferLoading: false })),
    })),
    listMcpServers: vi.fn(async () => ({ servers: [] })),
  });
}

function createManager(
  helmSessionIds: Set<string>,
  options: {
    supportedEfforts?: string[];
    defaultTurnEffort?: () => string | undefined;
    computerUsePluginDirectory?: string;
    conversationContext?: SessionConfigProfile["conversationContext"];
    taskStore?: TaskStore;
  } = {},
) {
  const db = setupTestDb();
  const looks = createHelmThinkerStore(db);
  const mcpServerStore = createMcpServerStore(db);
  mcpServerStore.createMcpServer({ name: "custom", config: { command: "custom-mcp", args: [] }, enabledByDefault: true });
  mcpServerStore.createMcpServer({ name: "helm-only", config: { command: "helm-mcp", args: [] }, enabledForHelm: true });
  const runtimePaths = makeTestRuntimePaths("helm-session-manager");
  const bridgeToolsMcpServer = new BridgeToolsMcpServer({} as any);
  bridgeToolsMcpServer.registerTool(defineBridgeTool("staging_deploy", { description: "Deploys", handler: async () => "deployed" }));
  bridgeToolsMcpServer.registerTool(defineBridgeTool("docs_read", { description: "Reads docs", handler: async () => "doc" }));
  bridgeToolsMcpServer.registerTool(HELM_TOOLS[1]!);
  const backend = {
    id: "copilot" as const,
    capabilities: {
      resumeSession: true, streamingToolInput: true, costUsage: true, subAgents: true, images: true, bidirectionalStdin: false,
      externalToolEvents: true, forkBoundaries: true, nativeBridgeTools: true, eagerNativeTools: true, toolMetadataWarmup: true,
    },
    permissionPolicy: undefined,
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    forceStop: vi.fn(async () => undefined),
    listModels: vi.fn(async () => [{ id: MODEL, name: "Luna", supportedReasoningEfforts: options.supportedEfforts ?? ["none", "low", "medium", "high", "xhigh", "max"] }]),
    listSessions: vi.fn(async () => []),
    createSession: vi.fn(async (config: any) => createFakeSession(config.sessionId, config.tools ?? [], config.reasoningEffort)),
    resumeSession: vi.fn(async (sessionId: string, config: any) => createFakeSession(sessionId, config.tools ?? [], "max")),
    forkSession: vi.fn(async () => ({ sessionId: "forked" })),
    deleteSession: vi.fn(async () => undefined),
    getSessionMetadata: vi.fn(async () => ({})),
  };
  const chatTools = [HELM_TOOLS[0]!];
  const profile: SessionConfigProfile = {
    usesPlaybooks: true,
    expectedToolNames: (bridgeToolNames) => [...bridgeToolNames, ...chatTools.map((tool) => tool.name)],
    configOptions: () => ({
      promptRole: "In this chat you are Helm.",
      includeHelmMcpServers: true,
      extraGuidance: "<helm>Helm's guidance</helm>",
    }),
    apply: (config) => applyHelmChatProfile(config, { tools: chatTools }),
    ...(options.defaultTurnEffort ? { defaultTurnReasoningEffort: options.defaultTurnEffort } : {}),
    ...(options.conversationContext ? { conversationContext: options.conversationContext } : {}),
  };
  const lookProfile: SessionConfigProfile = {
    expectedToolNames: () => HELM_TOOLS.map((tool) => tool.name),
    apply: (config) => applyHelmSessionProfile(config, { tools: HELM_TOOLS, workingDirectory: runtimePaths.dataDir, systemPrompt: "You are Helm's look." }),
  };
  const onUserPrompt = vi.fn();
  // The manager hands its deps to the config builder, which is how the plugin resolver gets there.
  const deps: SessionManagerDeps & Pick<SessionConfigBuilderDeps, "resolveComputerUsePlugin"> = {
    globalBus: createTestBus(),
    eventBusRegistry: createEventBusRegistry(),
    sessionTitles: createSessionTitlesStore(db),
    taskStore: options.taskStore ?? { findTaskBySessionId: vi.fn().mockReturnValue(null), getTask: vi.fn().mockReturnValue(null), listTasks: vi.fn().mockReturnValue([]), unlinkSession: vi.fn() } as any,
    config: { sessionMcpServers: {} },
    mcpServerStore,
    bridgeToolsMcpServer,
    clientEnv: { BRIDGE_COPILOT_GITHUB_TOKEN: "" },
    createBackend: vi.fn(() => backend as any),
    runtimePaths,
    copilotHome: runtimePaths.copilotHome,
    resolveSessionProfile: (sessionId) => (looks.isRunSession(sessionId) ? lookProfile : helmSessionIds.has(sessionId) ? profile : undefined),
    onUserPrompt,
    ...(options.computerUsePluginDirectory
      ? {
          settingsStore: {
            getSettings: () => ({ mcpServers: {}, computerUse: { enabled: true, engine: "github" } }),
            getMcpServers: () => ({}),
          } as unknown as SessionManagerDeps["settingsStore"],
          resolveComputerUsePlugin: () => ({ available: true, pluginDirectory: options.computerUsePluginDirectory }),
        }
      : {}),
  };
  const manager = new SessionManager(deps);
  return { manager, backend, db, looks, onUserPrompt, runtimePaths };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("SessionManager with the Helm profile", () => {
  it("builds Helm's chat as an ordinary Assistant chat with Helm's role, guidance and tools", async () => {
    const helmId = crypto.randomUUID();
    const plainId = crypto.randomUUID();
    const { manager, backend, db } = createManager(new Set([helmId]));
    try {
      await manager.initialize();
      await manager.createSession({ expectedSessionId: helmId, model: "gpt-5.6-luna" });
      await manager.createSession({ expectedSessionId: plainId });
      await manager.evictAllCachedSessions();
      await manager.warmSession(helmId);

      const [helmConfig] = backend.createSession.mock.calls[0]!;
      const [, resumeConfig] = backend.resumeSession.mock.calls.find(([sessionId]) => sessionId === helmId)!;
      expect(helmConfig.model).toBe("gpt-5.6-luna");
      // Resume keeps trusting the session's persisted model, and is Helm again.
      expect(resumeConfig.model).toBeUndefined();
      for (const config of [helmConfig, resumeConfig]) {
        expect(config.clientName).toBe("Copilot Bridge Helm");
        expect(config.systemMessage.mode).toBe("customize");
        expect(config.systemMessage.sections.preamble.content).toMatch(/\n\nIn this chat you are Helm\.$/);
        // The Assistant profile, whatever the chat's stored one: no coding rules.
        expect(config.systemMessage.sections.code_change_rules).toEqual({ action: "remove" });
        expect(config.systemMessage.content).toMatch(/<helm>Helm's guidance<\/helm>$/);
        expect(config.tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining(["staging_deploy", "task_list", "bridge_overview"]));
        expect(config.availableTools).toBeUndefined();
        expect(config.excludedTools).toContain("staging_deploy");
        for (const tool of ["ask_user", "playbook_select"]) expect(config.excludedTools).not.toContain(tool);
        // Helm picks playbooks like any chat; its own playbook is where every conversation starts.
        expect(config.systemMessage.sections.guidelines.content).toContain("playbook_select");
        expect(config.disabledSkills).toContain("helm");
        expect(Object.keys(config.mcpServers)).toEqual(expect.arrayContaining(["custom", "helm-only"]));
        expect(config.skillDirectories.length).toBeGreaterThan(0);
      }

      const plainConfig = backend.createSession.mock.calls[1]![0];
      expect(plainConfig.clientName).toBeUndefined();
      expect(Object.keys(plainConfig.mcpServers)).toContain("custom");
      expect(Object.keys(plainConfig.mcpServers)).not.toContain("helm-only");
      expect(plainConfig.systemMessage.sections.preamble.content).not.toContain("you are Helm");
      expect(plainConfig.systemMessage.content).not.toContain("<helm>");
      expect(plainConfig.tools.map((tool: { name: string }) => tool.name)).not.toContain("bridge_overview");
      expect(plainConfig.excludedTools).not.toContain("ask_user");
      expect(plainConfig.systemMessage.sections.guidelines.content).toContain("playbook_select");
      expect(plainConfig.disabledSkills).toEqual(helmConfig.disabledSkills);
    } finally {
      await manager.gracefulShutdown();
      db.close();
    }
  });

  it("resumes a look with Helm's profile only until retention releases it, even when warm", async () => {
    const lookId = crypto.randomUUID();
    const plainId = crypto.randomUUID();
    const { manager, backend, db, looks, runtimePaths } = createManager(new Set(), { computerUsePluginDirectory: "/plugins/computer-use" });
    const run = looks.createRun({ sessionId: lookId, trigger: "manual", rebuild: false, model: null, effort: null });
    try {
      await manager.initialize();
      await manager.createSession({ expectedSessionId: plainId });
      await manager.createSession({ expectedSessionId: lookId });
      await manager.evictAllCachedSessions();
      await manager.warmSession(lookId);

      const [, resumeConfig] = backend.resumeSession.mock.calls.find(([sessionId]) => sessionId === lookId)!;
      for (const config of [backend.createSession.mock.calls[1]![0], resumeConfig]) {
        expect(config.clientName).toBe("Copilot Bridge Helm");
        expect(config.systemMessage).toEqual({ mode: "replace", content: "You are Helm's look." });
        expect(config.availableTools).toBeUndefined();
        expect(config.tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining(["docs_read", "bridge_overview", "task_list"]));
        expect(config.tools.map((tool: { name: string }) => tool.name)).not.toContain("staging_deploy");
        expect(config.skillDirectories.length).toBeGreaterThan(0);
        // Nobody can answer a look, and its browser stays signed out.
        expect(config.excludedTools).toEqual(expect.arrayContaining(["ask_user", "browser_exec", "browser_sign_in", "staging_deploy"]));
        expect(config.tools.map((tool: { name: string }) => tool.name)).not.toContain("browser_session_start");
        expect(Object.keys(config.mcpServers)).not.toContain("helm-only");
        expect(config.memory).toEqual({ enabled: false });
      }
      const { persist, ...history } = retentionFixture(db, runtimePaths.copilotHome);
      persist(lookId);
      looks.finishRun(run.id, { status: "done" });
      const ctx = { ...history, sessionManager: manager, globalBus: createTestBus() } as AppContext;
      expect(await archiveThinkerSession(ctx, looks, {
        sessionId: lookId, activityAt: run.startedAt, expectsHistory: true, stillEligible: () => true,
      })).toBe(true);
      history.sessionMetaStore.setArchived(lookId, false);
      await manager.warmSession(lookId);
      const [, restored] = backend.resumeSession.mock.calls.at(-1)!;
      expect(restored.clientName).toBeUndefined();
      expect(restored.systemMessage.mode).toBe("customize");
      expect(restored.tools.map((tool: { name: string }) => tool.name)).not.toContain("bridge_overview");
    } finally {
      await manager.gracefulShutdown();
      db.close();
    }
  });

  it("reports prompts the user authored, whatever route they took, but not application-generated ones", async () => {
    const helmId = crypto.randomUUID();
    const { manager, db, onUserPrompt } = createManager(new Set([helmId]));
    try {
      await manager.initialize();
      await manager.createSession({ expectedSessionId: helmId });

      await manager.startWorkAndWaitForDelivery(helmId, "<context/>\nwhat's new?", undefined, { displayPrompt: "what's new?" });
      await vi.waitFor(() => expect(manager.isSessionBusy(helmId)).toBe(false));
      expect(onUserPrompt).toHaveBeenCalledTimes(1);
      expect(onUserPrompt).toHaveBeenLastCalledWith(helmId);

      await manager.startWorkAndWaitForDelivery(helmId, "Session finished.", undefined, { promptSource: "system" });
      await vi.waitFor(() => expect(manager.isSessionBusy(helmId)).toBe(false));
      expect(onUserPrompt).toHaveBeenCalledTimes(1);
    } finally {
      await manager.gracefulShutdown();
      db.close();
    }
  });

  it("thinks at the profile's effort by default and at the effort a turn asks for, switching only when it changes", async () => {
    const helmId = crypto.randomUUID();
    const { manager, backend, db } = createManager(new Set([helmId]), { defaultTurnEffort: () => "max" });
    const turn = async (prompt: string, options?: { reasoningEffort?: string }) => {
      await manager.startWorkAndWaitForDelivery(helmId, prompt, undefined, options);
      await vi.waitFor(() => expect(manager.isSessionBusy(helmId)).toBe(false));
    };
    try {
      await manager.initialize();
      await manager.createSession({ expectedSessionId: helmId, model: MODEL, reasoningEffort: "max" });
      const session = await backend.createSession.mock.results[0]!.value;

      await turn("already at max, nothing to switch");
      await turn("again");
      expect(session.calls).toEqual(["send", "send"]);
      // One look at the live model, then the steady state costs no RPC at all.
      expect(session.getCurrentModel).toHaveBeenCalledTimes(1);

      await turn("what's new?", { reasoningEffort: "xhigh" });
      await turn("and the tasks?", { reasoningEffort: "xhigh" });
      await turn("once more");
      // The switch lands before the prompt it is for, and only when the effort actually changed.
      expect(session.calls).toEqual(["send", "send", "setReasoningEffort:xhigh", "send", "send", "setReasoningEffort:max", "send"]);
      expect(session.setReasoningEffort).toHaveBeenLastCalledWith("max");
      expect(session.setModel).not.toHaveBeenCalled();
      expect((await manager.getSessionModelState(helmId)).reasoningEffort).toBe("max");
    } finally {
      await manager.gracefulShutdown();
      db.close();
    }
  });

  it("falls back to the nearest effort the model has, and never fails a turn over it", async () => {
    const helmId = crypto.randomUUID();
    const { manager, backend, db } = createManager(new Set([helmId]), { supportedEfforts: ["low", "medium", "high"], defaultTurnEffort: () => "max" });
    try {
      await manager.initialize();
      await manager.createSession({ expectedSessionId: helmId, model: MODEL, reasoningEffort: "low" });
      const session = await backend.createSession.mock.results[0]!.value;

      await manager.startWorkAndWaitForDelivery(helmId, "typed");
      await vi.waitFor(() => expect(manager.isSessionBusy(helmId)).toBe(false));
      expect(session.calls).toEqual(["setReasoningEffort:high", "send"]);

      session.setReasoningEffort.mockRejectedValueOnce(new Error("effort update unavailable"));
      await manager.startWorkAndWaitForDelivery(helmId, "hello", undefined, { reasoningEffort: "none" });
      await vi.waitFor(() => expect(manager.isSessionBusy(helmId)).toBe(false));
      expect(session.calls).toEqual(["setReasoningEffort:high", "send", "send"]);
    } finally {
      await manager.gracefulShutdown();
      db.close();
    }
  });

  it("puts the profile's conversation context in front of the first message, and again only after the conversation may have lost it", async () => {
    const helmId = crypto.randomUUID();
    let version = 1;
    const conversationContext = vi.fn((_sessionId: string, _options: { afterLoss: boolean }) => `<index>v${version}</index>`);
    const { manager, backend, db } = createManager(new Set([helmId]), { conversationContext });
    const turn = async (prompt: string) => {
      await manager.startWorkAndWaitForDelivery(helmId, prompt);
      await vi.waitFor(() => expect(manager.isSessionBusy(helmId)).toBe(false));
    };
    try {
      await manager.initialize();
      await manager.createSession({ expectedSessionId: helmId });
      const session = await backend.createSession.mock.results[0]!.value;
      await turn("first");
      version = 2;
      await turn("second");
      manager.resetTurnContext(helmId);
      await turn("after compaction");
      expect(session.send.mock.calls.map(([options]: [{ prompt: string; displayPrompt?: string }]) => [options.prompt, options.displayPrompt])).toEqual([
        ["<index>v1</index>\n\nfirst", "first"],
        // A changed index is not resent mid-conversation: the cached conversation stays as it was.
        ["second", undefined],
        ["<index>v2</index>\n\nafter compaction", "after compaction"],
      ]);
      expect(conversationContext.mock.calls.map(([, options]) => options.afterLoss)).toEqual([false, true]);
    } finally {
      await manager.gracefulShutdown();
      db.close();
    }
  });

  it("tells a task chat with Helm on about its task as well as its role", async () => {
    const helmId = crypto.randomUUID();
    const taskDb = setupTestDb();
    const tasks = createTaskStore(taskDb, createTestBus());
    const { id } = tasks.createTask("Garden plan");
    tasks.updateTask(id, { instructions: "Native plants only.", notes: "Beds are measured." });
    tasks.linkSession(id, helmId);
    const { manager, backend, db } = createManager(new Set([helmId]), { taskStore: tasks });
    try {
      await manager.initialize();
      await manager.createSession({ expectedSessionId: helmId });
      const session = await backend.createSession.mock.results[0]!.value;
      await manager.startWorkAndWaitForDelivery(helmId, "What next?");
      const [{ prompt }] = session.send.mock.calls[0]!;
      expect(prompt).toContain("Garden plan");
      expect(prompt).toContain("Beds are measured.");
      await vi.waitFor(() => expect(manager.isSessionBusy(helmId)).toBe(false));
      manager.invalidateSessionConfig(helmId, "test");
      await manager.awaitPendingConfigRefresh(helmId);
      await manager.warmSession(helmId);
      const { content } = backend.resumeSession.mock.calls.at(-1)![1].systemMessage;
      expect(content).toContain("Native plants only.");
      expect(content).toContain("<helm>Helm's guidance</helm>");
    } finally {
      await manager.gracefulShutdown();
      db.close();
      taskDb.close();
    }
  });

  it("leaves ordinary sessions at whatever effort they have", async () => {
    const plainId = crypto.randomUUID();
    const { manager, backend, db } = createManager(new Set(), { defaultTurnEffort: () => "max" });
    try {
      await manager.initialize();
      await manager.createSession({ expectedSessionId: plainId });
      const session = await backend.createSession.mock.results[0]!.value;
      await manager.startWorkAndWaitForDelivery(plainId, "hello");
      await vi.waitFor(() => expect(manager.isSessionBusy(plainId)).toBe(false));
      expect(session.calls).toEqual(["send"]);
      expect(session.getCurrentModel).not.toHaveBeenCalled();
    } finally {
      await manager.gracefulShutdown();
      db.close();
    }
  });
});
