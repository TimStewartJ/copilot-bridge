// Copilot adapter delegation and native permission readiness.

import type { SessionHooks } from "@microsoft/copilot-sdk";
import { describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CopilotBackend, REVIEW_DRAW_NOTE } from "../copilot-backend.js";
import { resolveReviewPool } from "../../../shared/subagent-settings.js";
import { AGENT_RPC_TIMEOUTS_MS } from "../rpc-timeouts.js";
import { makeTestDir } from "../../__tests__/helpers.js";

function createFakeSession(rpc: any = {}) {
  return {
    sessionId: "fake-session-id",
    send: vi.fn(async () => undefined),
    sendAndWait: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
    setModel: vi.fn(async () => undefined),
    disconnect: vi.fn(),
    on: vi.fn((_handler: (event: any) => void) => () => undefined),
    getEvents: vi.fn(async () => [{ type: "test" }]),
    registerElicitationHandler: vi.fn(),
    rpc: {
      permissions: { setMode: vi.fn(async () => ({ success: true, mode: "allow-all" })) },
      ...rpc,
    },
  };
}

function createFakeClient(session: ReturnType<typeof createFakeSession> = createFakeSession()) {
  const checkInUse = vi.fn(async () => ({ inUse: ["s2"] }));
  return {
    session,
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => [] as Error[]),
    forceStop: vi.fn(async () => undefined),
    listSessions: vi.fn(async () => [{ sessionId: "s1", title: "S1" }]),
    createSession: vi.fn(async () => session),
    resumeSession: vi.fn(async () => session),
    deleteSession: vi.fn(async () => undefined),
    getSessionMetadata: vi.fn(async () => ({ sessionId: "s1" })),
    rpc: {
      models: {
        list: vi.fn(async (): Promise<{ models: Array<Record<string, unknown>>; auto?: unknown }> => ({ models: [{ id: "fake-model", name: "Fake" }] })),
      },
      sessions: {
        fork: vi.fn(async () => ({ sessionId: "fork-id" })),
        checkInUse,
      },
    },
  };
}

describe("CopilotBackend wrap fidelity", () => {
  it("treats an empty SDK cleanup error array as a successful stop", async () => {
    const client = createFakeClient();
    const backend = new CopilotBackend(client as any);

    await expect(backend.stop()).resolves.toBeUndefined();
    expect(client.stop).toHaveBeenCalledOnce();
  });

  it("throws an AggregateError containing non-empty SDK cleanup errors", async () => {
    const cause = new Error("socket already closed");
    const cleanupErrors = [
      new Error("session cleanup failed", { cause }),
      new Error("runtime cleanup failed"),
    ];
    const client = createFakeClient();
    client.stop.mockResolvedValueOnce(cleanupErrors);
    const backend = new CopilotBackend(client as any);

    let thrown: unknown;
    try {
      await backend.stop();
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AggregateError);
    if (!(thrown instanceof AggregateError)) throw new Error("Expected AggregateError");
    expect(thrown.message).toBe("Copilot SDK stop reported 2 cleanup errors");
    expect(thrown.errors).toEqual(cleanupErrors);
    expect((thrown.errors[0] as Error).cause).toBe(cause);
  });

  it("switches only the session using the shared id for the selected GitHub host and login", async () => {
    const account = { login: "example", kind: "gitHubEnterpriseCloud", host: "https://git.example.com/", accountId: "opaque-id", supportsInference: true };
    const other = { ...account, kind: "gitHub", host: "https://github.com", accountId: "other-host" };
    const inventory = [other, { ...account, kind: "entra", accountId: "other-provider" }, account];
    const getActive = vi.fn().mockResolvedValueOnce(other).mockResolvedValue(account);
    const setActive = vi.fn();
    const client = createFakeClient(createFakeSession({ accounts: { getActive, setActive } }));
    Object.assign(client.rpc, { account: { list: async () => inventory } });
    const session = await new CopilotBackend(client as any).createSession({});
    const target = { login: "Example", host: "https://GIT.example.com", id: "quota-id" };

    await session.switchAccount!(target);
    expect(setActive).toHaveBeenCalledWith({ accountId: "opaque-id" });
    await session.switchAccount!(target);
    await expect(session.switchAccount!({ ...target, login: "missing" })).rejects.toThrow();
    inventory.push({ ...account, accountId: "ambiguous" });
    await expect(session.switchAccount!(target)).rejects.toThrow();
    expect(setActive).toHaveBeenCalledOnce();
  });

  it("offers the runtime's Auto tiers as the auto model's effort levels and keeps the catalog for the client's life", async () => {
    const client = createFakeClient();
    const tier = (id: string, displayName: string, status: Record<string, boolean>, fusionTier?: string) =>
      ({ id, displayName, description: "", type: fusionTier ? "fusion" : "auto", ...(fusionTier ? { fusionTier } : {}), status });
    client.rpc.models.list.mockResolvedValueOnce({
      models: [{ id: "fake-model", name: "Fake" }, { id: "auto", name: "Auto" }],
      auto: {
        defaultTier: "balance",
        tiers: [
          tier("balance", "Standard", { enabled: true, pickerVisible: true }, "standard"),
          tier("hydrafusion-max", "Max", { enabled: true }, "max"),
          tier("fast", "Fast", { enabled: true, pickerVisible: false }),
          tier("hydrafusion", "High", { enabled: false }, "high"),
        ],
      },
    });
    const backend = new CopilotBackend(client as any);
    const limits = { max_context_window_tokens: 0 };
    await expect(backend.listModels()).resolves.toEqual([
      { id: "fake-model", name: "Fake", capabilities: { supports: {}, limits } },
      {
        id: "auto",
        name: "Copilot Fusion",
        capabilities: { supports: {}, limits },
        selectionMode: "dynamic",
        supportedReasoningEfforts: ["balance", "hydrafusion-max"],
        defaultReasoningEffort: "balance",
        reasoningEffortLabels: { balance: "Standard", "hydrafusion-max": "Max" },
      },
    ]);
    await backend.listModels();
    expect(client.rpc.models.list).toHaveBeenCalledOnce();
    await expect(backend.listSessions()).resolves.toEqual([{ sessionId: "s1", title: "S1" }]);
    expect(client.listSessions).toHaveBeenCalledOnce();

    // Without tiers from the runtime, Auto stays a router with nothing to choose.
    const plain = createFakeClient();
    plain.rpc.models.list.mockResolvedValueOnce({ models: [{ id: "auto", name: "Auto" }] });
    await expect(new CopilotBackend(plain as any).listModels()).resolves.toEqual([
      { id: "auto", name: "Auto", capabilities: { supports: {}, limits }, selectionMode: "dynamic" },
    ]);
  });

  it("delegates batched in-use checks and normalizes the result", async () => {
    const client = createFakeClient();
    const backend = new CopilotBackend(client as any);

    await expect(backend.checkSessionsInUse!(["s1", "s2"])).resolves.toEqual(new Set(["s2"]));
    expect(client.rpc.sessions.checkInUse).toHaveBeenCalledWith({ sessionIds: ["s1", "s2"] });
  });

  it("reports in-use checks as unsupported when the RPC is missing", async () => {
    const client = createFakeClient();
    delete (client.rpc.sessions as any).checkInUse;
    const backend = new CopilotBackend(client as any);

    await expect(backend.checkSessionsInUse!(["s1"])).resolves.toBeUndefined();
  });

  it("reloads discovered agents only when resuming a discovery-enabled session", async () => {
    const reload = vi.fn(async () => ({ agents: [] }));
    const updateSubagentSettings = vi.fn(async () => ({}));
    const client = createFakeClient(createFakeSession({ agent: { reload }, tools: { updateSubagentSettings } }));
    const backend = new CopilotBackend(client as any);
    const config = {
      enableConfigDiscovery: true,
      enableFileHooks: false,
      customAgents: [{ name: "reviewer", prompt: "Bridge reviewer.", tools: ["view"] }],
    };

    await backend.createSession(config);
    expect(reload).not.toHaveBeenCalled();
    await backend.resumeSession("existing", config);
    expect(reload).toHaveBeenCalledOnce();
    expect(client.resumeSession).toHaveBeenCalledWith("existing", { ...config, toolSearch: { enabled: true } });
    await backend.resumeSession("helper", { enableConfigDiscovery: false });
    await backend.resumeSession("legacy", {});
    expect(reload).toHaveBeenCalledOnce();
    expect(updateSubagentSettings).not.toHaveBeenCalled();
  });

  it("disconnects a resumed session and surfaces a failed discovered-agent reload", async () => {
    const error = new Error("Agent discovery failed");
    const reload = vi.fn(async () => { throw error; });
    const session = createFakeSession({ agent: { reload } });
    const backend = new CopilotBackend(createFakeClient(session) as any);

    await expect(backend.resumeSession("existing", { enableConfigDiscovery: true })).rejects.toBe(error);
    expect(session.disconnect).toHaveBeenCalledOnce();
  });

  it("retains both errors when a failed agent reload cannot disconnect its session", async () => {
    const error = new Error("Agent discovery failed");
    const disconnectError = new Error("Disconnect failed");
    const session = createFakeSession({ agent: { reload: async () => { throw error; } } });
    session.disconnect.mockRejectedValueOnce(disconnectError);
    const backend = new CopilotBackend(createFakeClient(session) as any);

    await expect(backend.resumeSession("existing", { enableConfigDiscovery: true }))
      .rejects.toMatchObject({ errors: [error, disconnectError] });
  });

  const subagentPlan = {
    agents: {
      task: { model: "gpt-6-luna", modelPolicy: "preferred" as const, effortLevel: "max", contextTier: "default" as const },
      "code-review": { model: "inherit", modelPolicy: "preferred" as const },
    },
    reviews: resolveReviewPool([
      { id: "claude-opus-5.5", supportedReasoningEfforts: ["high"] },
      { id: "gpt-6.1-sol", supportedReasoningEfforts: ["max"] },
    ], { gpt: { model: "gpt-6.1-sol", reasoningEffort: "max" } }),
  };
  it("draws at launch against the current caller without changing explicit picks or follow-ups", async () => {
    const updateSubagentSettings = vi.fn(async () => ({}));
    const session = createFakeSession({ tools: { updateSubagentSettings } });
    let emit: (event: unknown) => void = () => undefined;
    session.on.mockImplementation((handler) => { emit = handler; return () => undefined; });
    const guard = vi.fn<NonNullable<SessionHooks["onPreToolUse"]>>();
    const priorPost = { additionalContext: "Prior context.", suppressOutput: true };
    const priorFailure = { additionalContext: "Failure context." };
    const logger = { warn: vi.fn(), error: vi.fn(), info: vi.fn() };
    const createSession = vi.fn(async (_config: { hooks: SessionHooks }) => session);
    const backend = new CopilotBackend({ ...createFakeClient(session), createSession } as any, { logger });
    await backend.createSession({
      model: "claude-opus-5.5",
      subagents: subagentPlan,
      hooks: { onPreToolUse: guard, onPostToolUse: () => priorPost, onPostToolUseFailure: () => priorFailure },
    });
    const { onPreToolUse, onPostToolUse, onPostToolUseFailure } = createSession.mock.calls[0][0].hooks;
    if (!onPreToolUse || !onPostToolUse || !onPostToolUseFailure) throw new Error("Missing tool hooks");
    const invocation = { sessionId: session.sessionId };
    const hook = (input: Parameters<typeof onPreToolUse>[0]) => onPreToolUse(input, invocation);
    const post = (input: Parameters<typeof onPostToolUse>[0]) => onPostToolUse(input, invocation);
    const launch = {
      ...invocation, timestamp: new Date(0), workingDirectory: "",
      toolName: "task", toolArgs: { agent_type: "rubber-duck", name: "check" },
    };
    const drawn = { ...launch, toolCallId: "drawn" };
    const toolResult = { textResultForLlm: "Started reviewer.", resultType: "success" as const };
    emit({ type: "session.model_change", agentId: "sub-1", data: { newModel: "gpt-6-luna" } });
    expect(await hook(drawn)).toEqual({ modifiedArgs: { ...launch.toolArgs, model: "gpt-6.1-sol", reasoning_effort: "max", context_tier: "default" } });
    expect(await post({ ...drawn, sessionId: "other-session", toolResult })).toBe(priorPost);
    expect(await post({ ...drawn, toolResult })).toEqual({
      ...priorPost, additionalContext: `${priorPost.additionalContext}\n\n${REVIEW_DRAW_NOTE}`,
    });
    expect(await post({ ...drawn, toolResult })).toBe(priorPost);

    expect(await hook({ ...launch, agentId: "sub-1" })).toMatchObject({ modifiedArgs: { model: "claude-opus-5.5" } });
    emit({ type: "assistant.usage", agentId: "sub-1", data: { model: "gpt-6-luna", responseModel: "claude-opus-5.5" } });
    emit({ type: "assistant.message", agentId: "sub-1", data: { model: "gpt-6-luna" } });
    expect(await hook({ ...launch, agentId: "sub-1" })).toMatchObject({ modifiedArgs: { model: "gpt-6.1-sol" } });
    expect(await post({ ...launch, agentId: "sub-1", toolResult })).toBe(priorPost);
    emit({ type: "session.model_change", data: { newModel: "gpt-6.1-sol" } });
    const failed = { ...launch, toolCallId: "failed" };
    expect(await hook(failed)).toMatchObject({ modifiedArgs: { model: "claude-opus-5.5" } });
    expect(await onPostToolUseFailure({ ...failed, error: "Reviewer failed to start." }, invocation)).toBe(priorFailure);
    expect(await post({ ...failed, toolResult })).toBe(priorPost);

    for (const override of [{ model: "gemini-4" }, { reasoning_effort: "low" }, { context_tier: "default" }]) {
      const explicit = { ...launch, toolCallId: "explicit", toolArgs: { ...launch.toolArgs, ...override } };
      expect(await hook(explicit)).toBeUndefined();
      expect(await post({ ...explicit, toolResult })).toBe(priorPost);
    }
    const nonDrawn = { ...launch, toolCallId: "non-drawn", toolName: "write_agent" };
    expect(await hook(nonDrawn)).toBeUndefined();
    expect(await post({ ...nonDrawn, toolResult })).toBe(priorPost);
    expect(await hook({ ...launch, toolArgs: { agent_type: "general-purpose" } })).toBeUndefined();
    expect(logger.info).not.toHaveBeenCalled();
    expect(await hook({ ...launch, toolArgs: { agent_type: "coder", model: "claude-opus-5.5" } })).toBeUndefined();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("agent_type=coder model=claude-opus-5.5"));
    guard.mockResolvedValueOnce({ permissionDecision: "deny" });
    expect(await hook(launch)).toEqual({ permissionDecision: "deny" });
    expect(updateSubagentSettings).toHaveBeenCalledExactlyOnceWith({ subagents: { agents: subagentPlan.agents } });
  });

  it.each([
    ["missing", undefined],
    ["failing", vi.fn(async () => { throw new Error("rpc exploded"); })],
  ] as const)("keeps the session usable when the sub-agent override is %s", async (_label, updateSubagentSettings) => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const session = createFakeSession(updateSubagentSettings ? { tools: { updateSubagentSettings } } : {});
    const backend = new CopilotBackend(createFakeClient(session) as any, { logger });
    const created = await backend.createSession({ subagents: { agents: { task: { model: "gpt-6-luna" } }, reviews: resolveReviewPool() } });
    expect(created.sessionId).toBe("fake-session-id");
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("using CLI user settings"));
  });

  it.each(["create", "resume"] as const)("asks for tool search on %s and keeps MCP servers loaded without changing tool restrictions or caller config", async (operation) => {
    const calls: string[] = [];
    const updateSubagentSettings = vi.fn(async () => { calls.push("update"); return {}; });
    // A resume takes the session's model from the runtime; a create knows it.
    const getCurrent = vi.fn(async () => ({ modelId: "claude-opus-5.5" }));
    const session = createFakeSession({ tools: { updateSubagentSettings }, model: { getCurrent } });
    const client = createFakeClient(session);
    client.createSession.mockImplementation(async () => { calls.push("create"); return session; });
    client.resumeSession.mockImplementation(async () => { calls.push("resume"); return session; });
    const backend = new CopilotBackend(client as any);
    const config = {
      model: "gpt-6-luna",
      toolSearch: { enabled: false, deferThreshold: 1 },
      availableTools: ["view", "demo-read"],
      excludedTools: ["edit"],
      disabledSkills: ["bug-fix"],
      customAgents: [{ name: "reader", tools: ["view"], prompt: "Read only." }],
      mcpServers: {
        demo: { type: "http", url: "http://localhost/mcp", tools: ["read"] },
        chosen: { type: "http", url: "http://localhost/other", tools: ["*"], deferTools: "auto" },
      },
    };
    const planned = { ...config, subagents: subagentPlan };
    if (operation === "create") await backend.createSession(planned);
    else await backend.resumeSession("existing", planned);
    const expected = {
      ...config,
      hooks: {
        onPreToolUse: expect.any(Function),
        onPostToolUse: expect.any(Function),
        onPostToolUseFailure: expect.any(Function),
      },
      toolSearch: { enabled: true },
      disabledMcpServers: ["github-mcp-server"],
      mcpServers: {
        demo: { ...config.mcpServers.demo, deferTools: "never" },
        chosen: config.mcpServers.chosen,
      },
    };
    if (operation === "create") expect(client.createSession).toHaveBeenCalledWith(expected);
    else expect(client.resumeSession).toHaveBeenCalledWith("existing", expected);
    expect(config.toolSearch).toEqual({ enabled: false, deferThreshold: 1 });
    expect(config.mcpServers.demo).not.toHaveProperty("deferTools");
    expect(updateSubagentSettings).toHaveBeenCalledWith({ subagents: { agents: subagentPlan.agents } });
    expect(calls).toEqual([operation, "update"]);
  });

  it("starts Copilot Fusion sessions on their level as the Auto tier, and the retired preview on Fusion High", async () => {
    const client = createFakeClient();
    const backend = new CopilotBackend(client as any);
    const config = { model: "auto", reasoningEffort: "hydrafusion-max", capi: { webSocket: false }, workingDirectory: "/x" };

    await backend.createSession(config);
    await backend.resumeSession("fusion-session", { model: "hydrafusion", reasoningEffort: "high" });
    await backend.createSession({ model: "auto" });

    expect(client.createSession).toHaveBeenNthCalledWith(1, {
      model: "auto",
      capi: { webSocket: false, autoTier: "hydrafusion-max" },
      workingDirectory: "/x",
      toolSearch: { enabled: true },
    });
    expect(client.resumeSession).toHaveBeenCalledWith("fusion-session", {
      model: "auto",
      capi: { autoTier: "hydrafusion" },
      toolSearch: { enabled: true },
    });
    expect(client.createSession).toHaveBeenNthCalledWith(2, { model: "auto", toolSearch: { enabled: true } });
    expect(config).toEqual({ model: "auto", reasoningEffort: "hydrafusion-max", capi: { webSocket: false }, workingDirectory: "/x" });
  });

  it("moves a chat that resumes on the retired HydraFusion preview to Fusion High", async () => {
    const switchTo = vi.fn(async () => ({}));
    const getCurrent = vi.fn(async () => ({ modelId: "hydrafusion" }));
    const backend = new CopilotBackend(createFakeClient(createFakeSession({ model: { getCurrent, switchTo } })) as any);

    await backend.resumeSession("move-source", { preserveModelOnResume: true });
    expect(switchTo).not.toHaveBeenCalled();
    await backend.resumeSession("old-chat", {});
    expect(switchTo).toHaveBeenCalledWith({ modelId: "auto", autoTier: "hydrafusion" });

    switchTo.mockClear();
    getCurrent.mockResolvedValueOnce({ modelId: "claude-opus-5.5" });
    await backend.resumeSession("current-chat", {});
    expect(switchTo).not.toHaveBeenCalled();
  });

  it("switches, reads and updates a Copilot Fusion level through the session's Auto tier", async () => {
    const switchTo = vi.fn(async () => ({}));
    const switchAutoTier = vi.fn(async () => ({ status: "pending" }));
    const setReasoningEffort = vi.fn(async () => ({}));
    const getCurrent = vi.fn(async (): Promise<Record<string, unknown>> => ({ modelId: "auto", autoTier: "balance", pendingAutoTier: "hydrafusion" }));
    const session = createFakeSession({ model: { getCurrent, switchTo, switchAutoTier, setReasoningEffort } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({});

    await wrapped.setModel("auto", { reasoningEffort: "hydrafusion-max", compactionDecision: "compact" });
    expect(switchTo).toHaveBeenLastCalledWith({ modelId: "auto", autoTier: "hydrafusion-max", compactionDecision: "compact" });
    await wrapped.setModel("hydrafusion");
    expect(switchTo).toHaveBeenLastCalledWith({ modelId: "auto", autoTier: "hydrafusion" });

    // The tier waiting for the next turn is the one the chat is on.
    await expect(wrapped.getCurrentModel!()).resolves.toEqual({ modelId: "auto", reasoningEffort: "hydrafusion" });
    await wrapped.setReasoningEffort!("hydrafusion-max");
    expect(switchAutoTier).toHaveBeenCalledWith({ autoTier: "hydrafusion-max" });
    expect(setReasoningEffort).not.toHaveBeenCalled();

    getCurrent.mockResolvedValue({ modelId: "gpt-6-luna", reasoningEffort: "high" });
    await wrapped.setReasoningEffort!("max");
    expect(setReasoningEffort).toHaveBeenCalledWith({ reasoningEffort: "max" });
  });

  it("asks for a Fusion tier by its Fusion name once the catalog gives one, and other Auto tiers by id", async () => {
    const switchTo = vi.fn(async () => ({}));
    const switchFusionTier = vi.fn(async () => ({ status: "pending" }));
    const getCurrent = vi.fn(async (): Promise<Record<string, unknown>> => ({ modelId: "auto", autoTier: "balance" }));
    const client = createFakeClient(createFakeSession({ model: { getCurrent, switchTo, switchFusionTier } }));
    client.rpc.models.list.mockResolvedValueOnce({
      models: [{ id: "auto", name: "Auto" }],
      auto: {
        defaultTier: "balance",
        tiers: [
          { id: "balance", displayName: "Standard", description: "", type: "fusion", fusionTier: "standard", status: { enabled: true } },
          { id: "hydrafusion-max", displayName: "Max", description: "", type: "fusion", fusionTier: "max", status: { enabled: true } },
          { id: "fast", displayName: "Fast", description: "", type: "auto", status: { enabled: true } },
        ],
      },
    });
    const backend = new CopilotBackend(client as any);
    await backend.listModels();

    const wrapped = await backend.createSession({ model: "auto", reasoningEffort: "hydrafusion-max" });
    await backend.resumeSession("fast-chat", { model: "auto", reasoningEffort: "fast" });
    expect(client.createSession).toHaveBeenCalledWith({ model: "auto", capi: { fusionTier: "max" }, toolSearch: { enabled: true } });
    expect(client.resumeSession).toHaveBeenCalledWith("fast-chat", { model: "auto", capi: { autoTier: "fast" }, toolSearch: { enabled: true } });

    await wrapped.setModel("auto", { reasoningEffort: "balance" });
    expect(switchTo).toHaveBeenLastCalledWith({ modelId: "auto", fusionTier: "standard" });
    await wrapped.setReasoningEffort!("hydrafusion-max");
    expect(switchFusionTier).toHaveBeenCalledWith({ fusionTier: "max" });
  });

  it("gives the experimental Fusion context limit only to a session on Fusion, on create, resume and switch", async () => {
    const capabilities = { limits: { max_prompt_tokens: 600_000, max_context_window_tokens: 728_000 } };
    const switchTo = vi.fn(async () => ({}));
    const getCurrent = vi.fn(async (): Promise<Record<string, unknown>> => ({ modelId: "auto", autoTier: "hydrafusion" }));
    const update = vi.fn(async () => ({ success: true }));
    const client = createFakeClient(createFakeSession({ model: { getCurrent, switchTo }, options: { update } }));
    const backend = new CopilotBackend(client as any);

    const wrapped = await backend.createSession({ model: "auto", reasoningEffort: "hydrafusion", fusionContextTokens: 600_000 });
    await backend.createSession({ model: "claude-opus-5.5", fusionContextTokens: 600_000 });
    expect(client.createSession).toHaveBeenNthCalledWith(1, {
      model: "auto", capi: { autoTier: "hydrafusion" }, modelCapabilities: capabilities, toolSearch: { enabled: true },
    });
    expect(client.createSession).toHaveBeenNthCalledWith(2, { model: "claude-opus-5.5", toolSearch: { enabled: true } });

    // The runtime forgets it on resume, so it goes back on after the resume, and only onto Fusion.
    await backend.resumeSession("fusion-chat", { fusionContextTokens: 600_000 });
    expect(client.resumeSession).toHaveBeenLastCalledWith("fusion-chat", { toolSearch: { enabled: true } });
    expect(update).toHaveBeenCalledWith({ inference: { capabilities } });
    update.mockClear();
    getCurrent.mockResolvedValueOnce({ modelId: "claude-opus-5.5" });
    await backend.resumeSession("opus-chat", { fusionContextTokens: 600_000 });
    expect(update).not.toHaveBeenCalled();

    // A switch to another model drops it in the runtime; a switch back to Fusion gives it again.
    await wrapped.setModel("claude-opus-5.5");
    expect(switchTo).toHaveBeenLastCalledWith({ modelId: "claude-opus-5.5" });
    await wrapped.setModel("auto", { reasoningEffort: "hydrafusion-max" });
    expect(switchTo).toHaveBeenLastCalledWith({ modelId: "auto", autoTier: "hydrafusion-max", modelCapabilities: capabilities });
  });

  it("points agent shells at a scratch COPILOT_HOME on create and resume", async () => {
    const update = vi.fn(async () => ({ success: true }));
    const client = createFakeClient(createFakeSession({ options: { update } }));
    const dir = join(makeTestDir("agent-shell"), "agent-shell");
    const backend = new CopilotBackend(client as any, { agentShellDir: dir });

    await backend.createSession({});
    await backend.resumeSession("chat", {});

    const expected = { tools: { shell: { initScripts: [{ path: join(dir, "env.sh"), shell: "bash" }, { path: join(dir, "env.ps1"), shell: "powershell" }] } } };
    expect(update.mock.calls).toEqual([[expected], [expected]]);
    expect(readFileSync(join(dir, "env.sh"), "utf8")).toContain(join(dir, "copilot-home"));
    expect(readFileSync(join(dir, "env.ps1"), "utf8")).toContain(join(dir, "copilot-home"));
    expect(existsSync(join(dir, "copilot-home"))).toBe(true);
  });

  it("advertises pending interaction events without leaving an in-process elicitation handler", async () => {
    const session = createFakeSession();
    const client = createFakeClient(session);
    const backend = new CopilotBackend(client as any);

    await backend.createSession({ pendingInteractionEvents: true, streaming: true });

    expect(client.createSession).toHaveBeenCalledWith({
      streaming: true,
      toolSearch: { enabled: true },
      onElicitationRequest: expect.any(Function),
      askUserVariant: "elicitation",
    });
    expect(session.registerElicitationHandler).toHaveBeenCalledWith(undefined);
  });

  it("forkSession passes sessionId and toEventId to rpc.sessions.fork", async () => {
    const client = createFakeClient();
    const backend = new CopilotBackend(client as any);

    await expect(backend.forkSession!("src-id")).resolves.toEqual({ sessionId: "fork-id" });
    expect(client.rpc.sessions.fork).toHaveBeenCalledWith({ sessionId: "src-id" });

    await backend.forkSession!("src-id", { toEventId: "evt-7" });
    expect(client.rpc.sessions.fork).toHaveBeenLastCalledWith({ sessionId: "src-id", toEventId: "evt-7" });
  });

  it("forkSession throws when rpc.sessions.fork is missing", async () => {
    const client = createFakeClient();
    delete (client as any).rpc;
    const backend = new CopilotBackend(client as any);
    await expect(backend.forkSession!("src-id")).rejects.toThrow(/fork is not available/);
  });
});

describe("CopilotAgentSession native tool approvals", () => {
  it.each(["create", "resume"] as const)("uses native approval without installing a default callback on %s", async (operation) => {
    const client = createFakeClient();
    const backend = new CopilotBackend(client as any);
    const config = { streaming: true };
    const wrapped = operation === "create"
      ? await backend.createSession(config)
      : await backend.resumeSession("existing", config);

    expect(backend.permissionPolicy).toBeUndefined();
    if (operation === "create") expect(client.createSession).toHaveBeenCalledWith({ ...config, toolSearch: { enabled: true } });
    else expect(client.resumeSession).toHaveBeenCalledWith("existing", { ...config, toolSearch: { enabled: true } });
    await wrapped.initializeTools();
    await wrapped.send({ prompt: "first" });
    await wrapped.sendAndWait({ prompt: "second" }, 1234);
    expect(client.session.rpc.permissions.setMode).toHaveBeenCalledExactlyOnceWith({ mode: "allow-all" });
  });

  it("shares one native initialization before discovery, sends, and slash commands", async () => {
    let releaseMode!: (result: { success: boolean; mode: string }) => void;
    let modeStarted!: () => void;
    const started = new Promise<void>((resolve) => { modeStarted = resolve; });
    const gate = new Promise<{ success: boolean; mode: string }>((resolve) => { releaseMode = resolve; });
    const setMode = vi.fn(() => { modeStarted(); return gate; });
    const initializeAndValidate = vi.fn(async () => ({}));
    const invoke = vi.fn(async () => ({ kind: "text", text: "done" }));
    const session = createFakeSession({ permissions: { setMode }, tools: { initializeAndValidate }, commands: { invoke } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({});

    const work = Promise.all([
      wrapped.initializeTools(),
      wrapped.send({ prompt: "hello" }),
      wrapped.sendAndWait({ prompt: "wait" }, 1234),
      wrapped.invokeSlashCommand({ name: "help" }),
    ]);
    await started;
    expect(setMode).toHaveBeenCalledOnce();
    expect(initializeAndValidate).not.toHaveBeenCalled();
    expect(session.send).not.toHaveBeenCalled();
    expect(session.sendAndWait).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();

    releaseMode({ success: true, mode: "allow-all" });
    await work;
    expect(initializeAndValidate).toHaveBeenCalledOnce();
    expect(session.send).toHaveBeenCalledOnce();
    expect(session.sendAndWait).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledOnce();
    expect(setMode).toHaveBeenCalledOnce();
  });

  it("initializes each resumed runtime handle independently", async () => {
    const client = createFakeClient();
    const backend = new CopilotBackend(client as any);
    await (await backend.createSession({})).initializeTools();
    await (await backend.resumeSession("existing", {})).initializeTools();
    expect(client.session.rpc.permissions.setMode).toHaveBeenCalledTimes(2);
  });

  it.each([
    { success: true, mode: "manual" },
    { success: "true", mode: "allow-all" },
    null,
  ])("blocks tool use when native approval is refused or malformed: %j", async (result) => {
    const setMode = vi.fn(async () => result);
    const initializeAndValidate = vi.fn();
    const invoke = vi.fn();
    const session = createFakeSession({ permissions: { setMode }, tools: { initializeAndValidate }, commands: { invoke } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({});

    await expect(wrapped.initializeTools()).rejects.toThrow("did not enable native tool approvals");
    await expect(wrapped.send({ prompt: "must not send" })).rejects.toThrow("did not enable native tool approvals");
    await expect(wrapped.sendAndWait({ prompt: "must not send" }, null)).rejects.toThrow("did not enable native tool approvals");
    await expect(wrapped.invokeSlashCommand({ name: "help" })).rejects.toThrow("did not enable native tool approvals");
    expect(setMode).toHaveBeenCalledOnce();
    expect(initializeAndValidate).not.toHaveBeenCalled();
    expect(session.send).not.toHaveBeenCalled();
    expect(session.sendAndWait).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("fails explicitly when the pinned native permission API is missing", async () => {
    const session = createFakeSession({ permissions: {} });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({});
    await expect(wrapped.send({ prompt: "must not send" })).rejects.toThrow("Native tool permission mode is unavailable");
    expect(session.send).not.toHaveBeenCalled();
  });

  it("bounds native initialization and never sends after a late success", async () => {
    vi.useFakeTimers();
    try {
      let releaseMode!: (result: { success: boolean; mode: string }) => void;
      const setMode = vi.fn(() => new Promise<{ success: boolean; mode: string }>((resolve) => { releaseMode = resolve; }));
      const session = createFakeSession({ permissions: { setMode } });
      const backend = new CopilotBackend(createFakeClient(session) as any, { logger: { warn: vi.fn(), error: vi.fn() } });
      const probe = vi.spyOn(backend, "probeHealth").mockResolvedValue(true);
      const wrapped = await backend.createSession({});
      const send = wrapped.send({ prompt: "must not send" });
      const rejection = expect(send).rejects.toMatchObject({ rpc: "session.setPermissionMode" });
      await vi.advanceTimersByTimeAsync(AGENT_RPC_TIMEOUTS_MS["session.setPermissionMode"]);
      await rejection;
      releaseMode({ success: true, mode: "allow-all" });
      await vi.advanceTimersByTimeAsync(0);
      await expect(wrapped.send({ prompt: "still must not send" })).rejects.toMatchObject({ rpc: "session.setPermissionMode" });
      expect(session.send).not.toHaveBeenCalled();
      expect(setMode).toHaveBeenCalledOnce();
      expect(probe).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start a late prompt when release overtakes native initialization", async () => {
    let releaseMode!: (result: { success: boolean; mode: string }) => void;
    let modeStarted!: () => void;
    const started = new Promise<void>((resolve) => { modeStarted = resolve; });
    const setMode = vi.fn(() => {
      modeStarted();
      return new Promise<{ success: boolean; mode: string }>((resolve) => { releaseMode = resolve; });
    });
    const session = createFakeSession({ permissions: { setMode } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({});
    const sending = wrapped.send({ prompt: "must not send late" });
    const rejection = expect(sending).rejects.toThrow("intake is closed for release");
    await started;
    await wrapped.release();
    releaseMode({ success: true, mode: "allow-all" });
    await rejection;
    await expect(wrapped.initializeTools()).rejects.toThrow("intake is closed for release");
    expect(session.send).not.toHaveBeenCalled();
    expect(setMode).toHaveBeenCalledOnce();
  });

  it("checks release after awaiting an already initialized native policy", async () => {
    const session = createFakeSession();
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({});
    await wrapped.initializeTools();
    const sending = wrapped.send({ prompt: "must not race release" });
    const rejection = expect(sending).rejects.toThrow("intake is closed for release");
    await wrapped.release();
    await rejection;
    expect(session.send).not.toHaveBeenCalled();
  });

  it("preserves an explicitly supplied permission handler instead of overriding its policy", async () => {
    const onPermissionRequest = vi.fn(async () => ({ kind: "user-not-available" }));
    const session = createFakeSession();
    const client = createFakeClient(session);
    const wrapped = await new CopilotBackend(client as any).createSession({ onPermissionRequest });
    await wrapped.initializeTools();
    await wrapped.send({ prompt: "custom policy" });
    expect(client.createSession).toHaveBeenCalledWith({ onPermissionRequest, toolSearch: { enabled: true } });
    expect(session.rpc.permissions.setMode).not.toHaveBeenCalled();
    expect(session.send).toHaveBeenCalledOnce();
  });
});

describe("CopilotAgentSession wrap fidelity", () => {
  it("delegates bounded waits and provides an unbounded natural-completion mode", async () => {
    const session = createFakeSession();
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({} as any);
    const args = { prompt: "wait for me" };

    await wrapped.sendAndWait(args, 1234);
    expect(session.sendAndWait).toHaveBeenCalledWith(args, 1234);

    let handler: ((event: any) => void) | undefined;
    const unsubscribe = vi.fn();
    session.on.mockImplementation((nextHandler: (event: any) => void) => {
      handler = nextHandler;
      return unsubscribe;
    });
    session.send.mockImplementationOnce(async () => {
      handler?.({ type: "assistant.message", data: { content: "done" } });
      handler?.({ type: "session.idle", data: {} });
    });

    await expect(wrapped.sendAndWait(args, null)).resolves.toMatchObject({
      type: "assistant.message",
      data: { content: "done" },
    });
    expect(session.sendAndWait).toHaveBeenCalledTimes(1);
    expect(session.send).toHaveBeenCalledWith(args);
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("does not finish an unbounded wait until both send and idle complete", async () => {
    const session = createFakeSession();
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({} as any);
    let handler: ((event: any) => void) | undefined;
    let resolveSend!: () => void;
    session.on.mockImplementation((nextHandler: (event: any) => void) => {
      handler = nextHandler;
      return () => undefined;
    });
    let sendStarted!: () => void;
    const started = new Promise<void>((resolve) => { sendStarted = resolve; });
    session.send.mockImplementationOnce(() => new Promise<undefined>((resolve) => {
      resolveSend = () => resolve(undefined);
      sendStarted();
    }));

    let settled = false;
    const wait = wrapped.sendAndWait({ prompt: "wait for both" }, null);
    void wait.then(() => {
      settled = true;
    });
    await started;
    handler?.({ type: "assistant.message", data: { content: "done" } });
    handler?.({ type: "session.idle", data: {} });
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveSend();
    await expect(wait).resolves.toMatchObject({
      type: "assistant.message",
      data: { content: "done" },
    });
    expect(settled).toBe(true);
  });

  it("forwards send, abort, setModel, sessionId, disconnect and on() to the SDK session", async () => {
    const unsub = vi.fn();
    const on = vi.fn(() => unsub);
    const session = { ...createFakeSession(), on };
    const client = createFakeClient(session as any);
    const backend = new CopilotBackend(client as any);
    const wrapped = await backend.createSession({} as any);
    expect(wrapped.sessionId).toBe("fake-session-id");

    const sendArgs = { prompt: "hi", attachments: [{ kind: "image" }], mode: "immediate" as const };
    await wrapped.send(sendArgs);
    expect(session.send).toHaveBeenCalledWith(sendArgs);
    await wrapped.abort();
    expect(session.abort).toHaveBeenCalledOnce();
    await wrapped.setModel("gpt-5", { reasoningEffort: "high" });
    expect(session.setModel).toHaveBeenCalledWith("gpt-5", { reasoningEffort: "high" });

    const handler = vi.fn();
    const off = wrapped.on(handler);
    expect(on).toHaveBeenCalledWith(handler);
    off();
    expect(unsub).toHaveBeenCalledOnce();
    await wrapped.disconnect?.();
    expect(session.disconnect).toHaveBeenCalledOnce();
    await backend.deleteSession(wrapped.sessionId);
    expect(client.deleteSession).toHaveBeenCalledExactlyOnceWith("fake-session-id");
  });

  it("returns the runtime switchTo result so callers can see the compaction preflight", async () => {
    const switchResult = {
      status: "confirmation_required",
      deferred: false,
      modelId: "gpt-5.4-mini",
      confirmation: { targetModelDisplayName: "GPT-5 mini", currentTokens: 156_169, targetLimit: 128_000 },
    };
    const model = { switchTo: vi.fn(async function (this: unknown) { return this === model ? switchResult : undefined; }) };
    const session = createFakeSession({ model });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({} as any);

    await expect(wrapped.setModel("gpt-5-mini", { reasoningEffort: "high", compactionDecision: "compact" }))
      .resolves.toEqual(switchResult);
    expect(model.switchTo).toHaveBeenCalledWith({
      reasoningEffort: "high",
      compactionDecision: "compact",
      modelId: "gpt-5-mini",
    });
    expect(session.setModel).not.toHaveBeenCalled();
  });

  it("delegates race-safe pending interaction responses", async () => {
    const handlePendingUserInput = vi.fn(async () => ({ success: true }));
    const handlePendingElicitation = vi.fn(async () => ({ success: false }));
    const session = createFakeSession({
      ui: {
        handlePendingUserInput,
        handlePendingElicitation,
      },
    });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({});

    await expect(wrapped.respondToUserInput!("ui-1", {
      answer: "yes",
      wasFreeform: false,
    })).resolves.toBe(true);
    await expect(wrapped.tryRespondToElicitation!("el-1", {
      action: "cancel",
    })).resolves.toBe(false);
    expect(handlePendingUserInput).toHaveBeenCalledWith({
      requestId: "ui-1",
      response: { answer: "yes", wasFreeform: false },
    });
    expect(handlePendingElicitation).toHaveBeenCalledWith({
      requestId: "el-1",
      result: { action: "cancel" },
    });
  });

  it("setSendMode delegates to rpc.mode.set and throws when unavailable", async () => {
    const result = { status: "changed", modeApplied: true };
    const setMode = vi.fn(async () => result);
    const update = vi.fn(async () => ({ success: true }));
    const session = createFakeSession({ mode: { set: setMode }, options: { update } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({} as any);

    await expect(wrapped.setSendMode({ mode: "interactive" })).resolves.toBe(result);
    expect(setMode).toHaveBeenCalledWith({ mode: "interactive" });
    expect(update).toHaveBeenCalledWith({ tools: { excludedTools: ["task_complete"] } });

    const wrapped2 = await new CopilotBackend(createFakeClient(createFakeSession({})) as any).createSession({} as any);
    await expect(wrapped2.setSendMode({ mode: "interactive" })).rejects.toThrow(/mode switching is not available/);
  });

  it.each(["create", "resume"] as const)("preserves configured exclusions across %s mode switches", async (operation) => {
    const setMode = vi.fn(async () => ({ modeApplied: true }));
    const update = vi.fn(async () => ({ success: true }));
    const session = createFakeSession({ mode: { set: setMode }, options: { update } });
    const backend = new CopilotBackend(createFakeClient(session) as any);
    const excludedTools = ["report_intent", "ask_user"];
    const config = { excludedTools, availableTools: ["view", "task_complete"] };
    const wrapped = operation === "create"
      ? await backend.createSession(config)
      : await backend.resumeSession(session.sessionId, config);

    for (const mode of ["interactive", "autopilot", "interactive", "interactive", "autopilot"]) {
      await wrapped.setSendMode({ mode });
    }
    expect(update.mock.calls).toEqual([
      [{ tools: { excludedTools: ["report_intent", "ask_user", "task_complete"] } }],
      [{ tools: { excludedTools: ["report_intent", "ask_user"] } }],
      [{ tools: { excludedTools: ["report_intent", "ask_user", "task_complete"] } }],
      [{ tools: { excludedTools: ["report_intent", "ask_user", "task_complete"] } }],
      [{ tools: { excludedTools: ["report_intent", "ask_user"] } }],
    ]);
    expect(excludedTools).toEqual(["report_intent", "ask_user"]);
    expect(config.availableTools).toEqual(["view", "task_complete"]);
  });

  it("does not remove an explicit task_complete exclusion in Autopilot", async () => {
    const update = vi.fn(async () => ({ success: true }));
    const session = createFakeSession({ mode: { set: async () => undefined }, options: { update } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({
      excludedTools: ["task_complete", "ask_user"],
    });
    await wrapped.setSendMode({ mode: "interactive" });
    await wrapped.setSendMode({ mode: "autopilot" });
    expect(update.mock.calls).toEqual([
      [{ tools: { excludedTools: ["task_complete", "ask_user"] } }],
      [{ tools: { excludedTools: ["task_complete", "ask_user"] } }],
    ]);
  });

  it("waits for tool filtering before sending", async () => {
    let finishUpdate!: (result: { success: boolean }) => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const update = vi.fn(() => {
      started();
      return new Promise<{ success: boolean }>((resolve) => { finishUpdate = resolve; });
    });
    const session = createFakeSession({ mode: { set: async () => undefined }, options: { update } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({});
    const sending = wrapped.setSendMode({ mode: "interactive" }).then(() => wrapped.send({ prompt: "go" }));
    await entered;
    expect(session.send).not.toHaveBeenCalled();
    finishUpdate({ success: true });
    await sending;
    expect(session.send).toHaveBeenCalledOnce();
  });

  it.each([undefined, { success: false }])("rejects an unconfirmed tool update: %j", async (result) => {
    const update = vi.fn(async () => result);
    const session = createFakeSession({ mode: { set: async () => undefined }, options: { update } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({});
    await expect(wrapped.setSendMode({ mode: "interactive" })).rejects.toThrow("did not apply session mode tool filtering");
    expect(session.send).not.toHaveBeenCalled();
  });

  it("reports a missing tool-filter API without changing the mode", async () => {
    const setMode = vi.fn(async () => undefined);
    const session = createFakeSession({ mode: { set: setMode } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({});
    await expect(wrapped.setSendMode({ mode: "interactive" })).rejects.toThrow("tool filtering is not available");
    expect(setMode).not.toHaveBeenCalled();
  });

  it("propagates mode and tool-filter errors and permits a subsequent retry", async () => {
    const setMode = vi.fn().mockRejectedValueOnce(new Error("mode failed")).mockResolvedValue(undefined);
    const update = vi.fn().mockRejectedValueOnce(new Error("filter failed")).mockResolvedValue({ success: true });
    const session = createFakeSession({ mode: { set: setMode }, options: { update } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({});
    await expect(wrapped.setSendMode({ mode: "interactive" })).rejects.toThrow("mode failed");
    expect(update).not.toHaveBeenCalled();
    await expect(wrapped.setSendMode({ mode: "interactive" })).rejects.toThrow("filter failed");
    await wrapped.setSendMode({ mode: "interactive" });
    expect(update).toHaveBeenCalledTimes(2);
  });

  it("keeps mode updates ordered after a caller times out and drains them before release", async () => {
    vi.useFakeTimers();
    try {
      let finishUpdate!: (result: { success: boolean }) => void;
      const setMode = vi.fn(async () => undefined);
      const update = vi.fn()
        .mockImplementationOnce(() => new Promise<{ success: boolean }>((resolve) => { finishUpdate = resolve; }))
        .mockResolvedValue({ success: true });
      const session = createFakeSession({ mode: { set: setMode }, options: { update } });
      const backend = new CopilotBackend(createFakeClient(session) as any, { logger: { warn: vi.fn(), error: vi.fn() } });
      vi.spyOn(backend, "probeHealth").mockResolvedValue(true);
      const wrapped = await backend.createSession({});
      const first = wrapped.setSendMode({ mode: "autopilot" });
      const rejection = expect(first).rejects.toMatchObject({ rpc: "session.setSendMode" });
      await vi.advanceTimersByTimeAsync(AGENT_RPC_TIMEOUTS_MS["session.setSendMode"]);
      await rejection;
      const second = wrapped.setSendMode({ mode: "interactive" });
      const released = wrapped.release();
      expect(setMode).toHaveBeenCalledOnce();
      expect(session.disconnect).not.toHaveBeenCalled();
      finishUpdate({ success: true });
      await second;
      await released;
      expect(update.mock.calls).toEqual([
        [{ tools: { excludedTools: [] } }],
        [{ tools: { excludedTools: ["task_complete"] } }],
      ]);
      expect(session.disconnect).toHaveBeenCalledOnce();
      await expect(wrapped.setSendMode({ mode: "autopilot" })).rejects.toThrow("intake is closed for release");
    } finally {
      vi.useRealTimers();
    }
  });

  it("invokeSlashCommand delegates to rpc.commands.invoke and normalizes agent prompts", async () => {
    const invoke = vi.fn(async () => ({
      kind: "agent-prompt",
      prompt: "work on objective",
      displayPrompt: "Autopilot objective: objective",
      mode: "autopilot",
    }));
    const session = createFakeSession({ commands: { invoke } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({} as any);

    await expect(wrapped.invokeSlashCommand!({ name: "goal", input: "objective" })).resolves.toEqual({
      kind: "send",
      prompt: "work on objective",
      displayPrompt: "Autopilot objective: objective",
      mode: "autopilot",
    });
    expect(invoke).toHaveBeenCalledWith({ name: "goal", input: "objective" });

    const wrapped2 = await new CopilotBackend(createFakeClient(createFakeSession({})) as any).createSession({} as any);
    await expect(wrapped2.invokeSlashCommand!({ name: "goal" })).rejects.toThrow(/Slash command invocation is not available/);
  });

  it("invokeSlashCommand normalizes text and completed command results", async () => {
    const invoke = vi.fn()
      .mockResolvedValueOnce({ kind: "text", text: "command output", markdown: true })
      .mockResolvedValueOnce({ kind: "completed", message: "done" });
    const session = createFakeSession({ commands: { invoke } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({} as any);

    await expect(wrapped.invokeSlashCommand!({ name: "context" })).resolves.toEqual({
      kind: "text",
      text: "command output",
      markdown: true,
    });
    await expect(wrapped.invokeSlashCommand!({ name: "noop" })).resolves.toEqual({
      kind: "completed",
      message: "done",
    });
  });

  it("listSlashCommands delegates to rpc.commands.list and normalizes metadata", async () => {
    const list = vi.fn(async () => ({
      commands: [{
        name: "autopilot",
        aliases: ["goal"],
        description: "Toggle autopilot mode or set an explicit objective",
        kind: "builtin",
        input: { hint: "[on|off|objective]", preserveMultilineInput: true },
        allowDuringAgentExecution: true,
        experimental: true,
      }],
    }));
    const session = createFakeSession({ commands: { list } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({} as any);

    await expect(wrapped.listSlashCommands!()).resolves.toEqual({
      commands: [{
        name: "autopilot",
        aliases: ["goal"],
        description: "Toggle autopilot mode or set an explicit objective",
        kind: "builtin",
        input: { hint: "[on|off|objective]", preserveMultilineInput: true },
        allowDuringAgentExecution: true,
        experimental: true,
      }],
    });
    expect(list).toHaveBeenCalledWith({
      includeBuiltins: true,
      includeSkills: true,
      includeClientCommands: true,
    });

    const wrapped2 = await new CopilotBackend(createFakeClient(createFakeSession({})) as any).createSession({} as any);
    await expect(wrapped2.listSlashCommands!()).resolves.toBeUndefined();
  });


  it("returns undefined for missing optional metadata RPCs but rejects missing task listing", async () => {
    // getCurrentModel returns undefined when rpc.model.getCurrent is missing
    {
    const wrapped = await new CopilotBackend(createFakeClient(createFakeSession({})) as any).createSession({} as any);
    await expect(wrapped.getCurrentModel!()).resolves.toBeUndefined();

    const getCurrent = vi.fn(async () => ({
      modelId: "gpt-5",
      reasoningEffort: "high",
      contextTier: "long_context",
    }));
    const session2 = createFakeSession({ model: { getCurrent } });
    const wrapped2 = await new CopilotBackend(createFakeClient(session2) as any).createSession({} as any);
    await expect(wrapped2.getCurrentModel!()).resolves.toEqual({
      modelId: "gpt-5",
      reasoningEffort: "high",
      contextTier: "long_context",
    });

    }

    // truncateHistory returns undefined when rpc.history.truncate is missing
    {
    const wrapped = await new CopilotBackend(createFakeClient(createFakeSession({})) as any).createSession({} as any);
    await expect(wrapped.truncateHistory!({ eventId: "x" })).resolves.toBeUndefined();

    const truncate = vi.fn(async () => ({ eventsRemoved: 4 }));
    const clearContext = vi.fn(async () => ({ messagesCleared: 9 }));
    const summarizeForHandoff = vi.fn(async () => ({ summary: "handoff summary" }));
    const session2 = createFakeSession({ history: { truncate, clearContext, summarizeForHandoff } });
    const wrapped2 = await new CopilotBackend(createFakeClient(session2) as any).createSession({} as any);
    await expect(wrapped2.truncateHistory!({ eventId: "x" })).resolves.toEqual({ eventsRemoved: 4 });
    expect(truncate).toHaveBeenCalledWith({ eventId: "x" });
    await expect(wrapped.clearContext!("seed")).rejects.toThrow(/clearContext/);
    await expect(wrapped.summarizeForHandoff!()).rejects.toThrow(/summarizeForHandoff/);
    await expect(wrapped2.clearContext!("seed")).resolves.toEqual({ messagesCleared: 9 });
    expect(clearContext).toHaveBeenCalledWith({ prompt: "seed" });
    await expect(wrapped2.summarizeForHandoff!()).resolves.toEqual({ summary: "handoff summary" });
    expect(summarizeForHandoff).toHaveBeenCalledOnce();
    }

    // listMcpServers returns undefined when rpc.mcp.list is missing
    {
    const wrapped = await new CopilotBackend(createFakeClient(createFakeSession({})) as any).createSession({} as any);
    await expect(wrapped.listMcpServers!()).resolves.toBeUndefined();

    const list = vi.fn(async () => ({ servers: [{ name: "a", status: "connected" }] }));
    const session2 = createFakeSession({ mcp: { list } });
    const wrapped2 = await new CopilotBackend(createFakeClient(session2) as any).createSession({} as any);
    await expect(wrapped2.listMcpServers!()).resolves.toEqual({ servers: [{ name: "a", status: "connected" }] });
    }

    // Task cleanup cannot treat an unsupported list as an empty result.
    {
    const wrapped = await new CopilotBackend(createFakeClient(createFakeSession({})) as any).createSession({} as any);
    await expect(wrapped.listTasks!()).rejects.toThrow("unavailable");
    }
  });

  it("delegates live usage metrics and tolerates an older SDK without the RPC", async () => {
    const getMetrics = vi.fn(async () => ({
      totalNanoAiu: 2_500_000_000,
      totalPremiumRequestCost: 1.5,
      totalUserRequests: 2,
    }));
    const session = createFakeSession({ usage: { getMetrics } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({} as any);

    await expect(wrapped.getUsageMetrics!()).resolves.toEqual({
      totalNanoAiu: 2_500_000_000,
      totalPremiumRequestCost: 1.5,
      totalUserRequests: 2,
    });
    expect(getMetrics).toHaveBeenCalledOnce();

    const detailed = await new CopilotBackend(createFakeClient(createFakeSession({ usage: { getMetrics: async () => ({
      totalPremiumRequestCost: 0,
      totalUserRequests: 3,
      totalApiDurationMs: 42_000,
      modelMetrics: {
        "model-a": { requests: { count: 5, cost: 0 }, usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 80, cacheWriteTokens: 5, reasoningTokens: 2 } },
        "model-b": { requests: { count: 2, cost: 0 }, usage: { inputTokens: 50, outputTokens: 5, cacheReadTokens: 40, cacheWriteTokens: 1 } },
      },
      codeChanges: { linesAdded: 12, linesRemoved: 3, filesModifiedCount: 2, filesModified: ["a.ts", "b.ts"] },
    }) } })) as any).createSession({} as any);
    await expect(detailed.getUsageMetrics!()).resolves.toEqual({
      totalPremiumRequestCost: 0,
      totalUserRequests: 3,
      apiDurationMs: 42_000,
      modelRequests: 7,
      tokens: { inputTokens: 150, outputTokens: 15, cacheReadTokens: 120, cacheWriteTokens: 6, reasoningTokens: 2 },
      codeChanges: { linesAdded: 12, linesRemoved: 3, filesModified: 2 },
    });

    const olderSdk = await new CopilotBackend(createFakeClient(createFakeSession({})) as any).createSession({} as any);
    await expect(olderSdk.getUsageMetrics!()).resolves.toBeUndefined();
    await expect(olderSdk.getContextInfo()).resolves.toBeUndefined();
  });

  it("warms the session catalog and reads native context limits without supplying guessed limits", async () => {
    const list = vi.fn(async () => ({ models: [] }));
    const contextInfo = vi.fn(async (): Promise<unknown> => ({ contextInfo: {
      modelName: "m", systemTokens: 21_000, conversationTokens: 380_000, toolDefinitionsTokens: 30_000, mcpToolsTokens: 12_000,
      totalTokens: 431_000, promptTokenLimit: 968_000, compactionThreshold: 774_400, limit: 1_000_000, bufferTokens: 80_400,
    } }));
    const wrapped = await new CopilotBackend(createFakeClient(createFakeSession({ model: { list }, metadata: { contextInfo } })) as any).createSession({} as any);
    await expect(wrapped.getContextInfo()).resolves.toEqual({
      systemTokens: 21_000, conversationTokens: 380_000, toolDefinitionsTokens: 30_000, mcpToolsTokens: 12_000,
      totalTokens: 431_000, promptTokenLimit: 968_000, compactionThreshold: 774_400, limit: 1_000_000, bufferTokens: 80_400,
    });
    expect(contextInfo).toHaveBeenCalledWith({ promptTokenLimit: 0, outputTokenLimit: 0 });
    expect(list).toHaveBeenCalledOnce();
    expect(list.mock.invocationCallOrder[0]).toBeLessThan(contextInfo.mock.invocationCallOrder[0]!);
    contextInfo.mockResolvedValueOnce({ contextInfo: null });
    await expect(wrapped.getContextInfo()).resolves.toBeUndefined();
  });

  it("adds each MCP server's tool cost to the split, largest first, and keeps the split when that fails", async () => {
    const contextInfo = vi.fn(async (): Promise<unknown> => ({ contextInfo: {
      systemTokens: 20_000, conversationTokens: 1_000, toolDefinitionsTokens: 9_000, mcpToolsTokens: 7_000, totalTokens: 30_000,
    } }));
    const getToolTokenBreakdown = vi.fn(async (): Promise<unknown> => ({ servers: [
      { serverName: "notes", totalTokens: 2_000, tools: [] },
      { serverName: "tickets", totalTokens: 5_000, tools: [] },
      { serverName: "empty", totalTokens: 0, tools: [] },
    ] }));
    const session = createFakeSession({ model: { list: vi.fn(async () => ({ models: [] })) }, metadata: { contextInfo }, mcp: { getToolTokenBreakdown } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({} as any);

    await expect(wrapped.getContextInfo()).resolves.toMatchObject({
      mcpToolsTokens: 7_000,
      mcpServerTools: [{ serverName: "tickets", tokens: 5_000 }, { serverName: "notes", tokens: 2_000 }],
    });
    getToolTokenBreakdown.mockRejectedValueOnce(new Error("not ready"));
    const withoutDetail = await wrapped.getContextInfo();
    expect(withoutDetail).toMatchObject({ mcpToolsTokens: 7_000 });
    expect(withoutDetail).not.toHaveProperty("mcpServerTools");
  });

  it("updates native reasoning effort without switching the model", async () => {
    const setReasoningEffort = vi.fn(async () => ({ reasoningEffort: "high" }));
    const switchTo = vi.fn();
    const session = createFakeSession({ model: { setReasoningEffort, switchTo } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({} as any);

    await wrapped.setReasoningEffort("high");

    expect(setReasoningEffort).toHaveBeenCalledWith({ reasoningEffort: "high" });
    expect(switchTo).not.toHaveBeenCalled();
    expect(session.setModel).not.toHaveBeenCalled();
    const error = new Error("Effort update failed");
    setReasoningEffort.mockRejectedValueOnce(error);
    await expect(wrapped.setReasoningEffort("high")).rejects.toBe(error);

    const olderSdk = await new CopilotBackend(createFakeClient(createFakeSession()) as any).createSession({} as any);
    await expect(olderSdk.setReasoningEffort("high")).rejects.toThrow("not available");
  });

  it("getActivity asks rpc.metadata.isProcessing and rejects an answer it cannot read", async () => {
    const isProcessing = vi.fn(async (): Promise<unknown> => ({ processing: true }));
    const session = createFakeSession({ metadata: { isProcessing } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({} as any);

    await expect(wrapped.getActivity()).resolves.toEqual({ processing: true });
    expect(isProcessing).toHaveBeenCalledOnce();

    isProcessing.mockResolvedValueOnce({});
    await expect(wrapped.getActivity()).rejects.toThrow("Malformed Copilot session activity response");

    const olderSdk = await new CopilotBackend(createFakeClient(createFakeSession({})) as any).createSession({} as any);
    await expect(olderSdk.getActivity()).resolves.toBeUndefined();
  });

  it("listTasks maps SDK TaskInfo into backend-neutral tasks", async () => {
    const list = vi.fn(async () => ({
      tasks: [
        {
          type: "agent",
          id: "explore-docs",
          toolCallId: "toolu_1",
          description: "Explore docs",
          status: "running",
          executionMode: "background",
          agentType: "explore",
          startedAt: "2026-01-01T00:00:00Z",
          activeTimeMs: 5000,
          prompt: "go",
          result: "done",
          latestResponse: "latest",
        },
        { type: "shell", id: "sh1", status: "running", command: "npm run build", attachmentMode: "attached", pid: 4242 },
      ],
    }));
    const session = createFakeSession({ tasks: { list } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({} as any);
    const result = await wrapped.listTasks!();
    expect(list).toHaveBeenCalledTimes(1);
    expect(result?.tasks).toHaveLength(2);
    expect(result?.tasks?.[0]).toMatchObject({
      kind: "agent",
      id: "explore-docs",
      toolCallId: "toolu_1",
      status: "running",
      executionMode: "background",
      agentType: "explore",
      activeTimeMs: 5000,
      prompt: "go",
      result: "done",
      latestResponse: "latest",
    });
    expect(result?.tasks?.[1]).toMatchObject({
      kind: "shell",
      id: "sh1",
      status: "running",
      command: "npm run build",
      attachmentMode: "attached",
      pid: 4242,
    });
    expect(result?.tasks?.[0]?.pid).toBeUndefined();
  });

  it("cancelTask and removeTask delegate to rpc.tasks and normalize the result", async () => {
    // cancelTask delegates to rpc.tasks.cancel and normalizes the result
    {
    const missing = await new CopilotBackend(createFakeClient(createFakeSession({})) as any).createSession({} as any);
    await expect(missing.cancelTask!("x")).rejects.toThrow("unavailable");

    const cancel = vi.fn(async () => ({ cancelled: true }));
    const session = createFakeSession({ tasks: { cancel } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({} as any);
    await expect(wrapped.cancelTask!("explore-docs")).resolves.toEqual({ cancelled: true });
    expect(cancel).toHaveBeenCalledWith({ id: "explore-docs" });
    }

    // removeTask delegates to rpc.tasks.remove and normalizes the result
    {
    const missing = await new CopilotBackend(createFakeClient(createFakeSession({})) as any).createSession({} as any);
    await expect(missing.removeTask!("x")).rejects.toThrow("unavailable");

    const remove = vi.fn(async () => ({ removed: true }));
    const session = createFakeSession({ tasks: { remove } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({} as any);
    await expect(wrapped.removeTask!("explore-docs")).resolves.toEqual({ removed: true });
    expect(remove).toHaveBeenCalledWith({ id: "explore-docs" });
    }
  });
  it("tool metadata warmup delegates to rpc.tools when available", async () => {
    const wrapped = await new CopilotBackend(createFakeClient(createFakeSession({})) as any).createSession({} as any);
    await expect(wrapped.initializeTools!()).resolves.toBeUndefined();
    await expect(wrapped.getCurrentToolMetadata!()).resolves.toBeUndefined();

    const initializeAndValidate = vi.fn(async () => ({}));
    const getCurrentMetadata = vi.fn(async () => ({
      tools: [{ name: "staging_preview", description: "Preview", deferLoading: false }],
    }));
    const session2 = createFakeSession({ tools: { initializeAndValidate, getCurrentMetadata } });
    const wrapped2 = await new CopilotBackend(createFakeClient(session2) as any).createSession({} as any);

    await expect(wrapped2.initializeTools!()).resolves.toEqual({});
    await expect(wrapped2.getCurrentToolMetadata!()).resolves.toEqual({
      tools: [{ name: "staging_preview", description: "Preview", deferLoading: false }],
    });
    expect(initializeAndValidate).toHaveBeenCalledOnce();
    expect(getCurrentMetadata).toHaveBeenCalledOnce();
  });

  it("startMcpOauthLogin throws when rpc.mcp.oauth.login is missing, delegates otherwise", async () => {
    const session = createFakeSession({ mcp: {} });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({} as any);
    await expect(wrapped.startMcpOauthLogin!({ serverName: "x" })).rejects.toThrow(/OAuth login is not available/);

    const login = vi.fn(async () => ({ authorizationUrl: "https://x" }));
    const session2 = createFakeSession({ mcp: { oauth: { login } } });
    const wrapped2 = await new CopilotBackend(createFakeClient(session2) as any).createSession({} as any);
    await wrapped2.startMcpOauthLogin!({ serverName: "x" });
    expect(login).toHaveBeenCalledWith({ serverName: "x" });
  });

  it("getName/setName delegate to rpc.name and throw on setName when missing", async () => {
    const get = vi.fn(async () => ({ name: "title" }));
    const set = vi.fn(async () => undefined);
    const session = createFakeSession({ name: { get, set } });
    const wrapped = await new CopilotBackend(createFakeClient(session) as any).createSession({} as any);

    await expect(wrapped.getName!()).resolves.toEqual({ name: "title" });
    await wrapped.setName!({ name: "new" });
    expect(set).toHaveBeenCalledWith({ name: "new" });

    const wrapped2 = await new CopilotBackend(createFakeClient(createFakeSession({})) as any).createSession({} as any);
    await expect(wrapped2.getName!()).resolves.toBeUndefined();
    await expect(wrapped2.setName!({ name: "new" })).rejects.toThrow(/Session name RPC is not available/);
  });
});

describe("CopilotBackend account quota", () => {
  const url = "https://api.github.com/copilot_internal/user";

  function reply(fields: Record<string, unknown> = {}, login = "Example") {
    const body = {
      login, copilot_plan: "business", unrelated: "not-for-the-client",
      quota_snapshots: { premium_interactions: {
        timestamp_utc: new Date().toISOString(), entitlement: 100, quota_remaining: 80.1,
        remaining: 80, percent_remaining: 80, token_based_billing: true, ...fields,
      } },
    };
    return { kind: "response", url, status: 200, bodyBase64: Buffer.from(JSON.stringify(body)).toString("base64") };
  }

  function setup(host = "https://github.com") {
    const client = createFakeClient();
    const getCurrentAuth = vi.fn(async () => ({ authInfo: { host, type: "token", copilotUser: {
      login: "example", quota_snapshots: { premium_interactions: { entitlement: 100, quota_remaining: 99.5 } },
    } } }));
    const getQuota = vi.fn(async () => ({ quotaSnapshots: {
      premium_interactions: { entitlementRequests: 100, usedRequests: 20, remainingPercentage: 80, tokenBasedBilling: true },
    } }));
    Object.assign(client.rpc, { account: { getQuota, getCurrentAuth } });
    const api = {
      allocateRequestId: vi.fn(async () => ({ requestId: 7 })),
      request: vi.fn(async () => reply()),
      cancel: vi.fn(async () => ({})),
    };
    const runtime = Object.assign(client, { internalRpc: { gitHubFetch: api } });
    const logger = { warn: vi.fn(), error: vi.fn() };
    return { backend: new CopilotBackend(runtime as any, { logger }), runtime, api, getQuota, getCurrentAuth, logger };
  }

  it("uses a matched exact balance without supplying credentials or merging the public estimate", async () => {
    const { backend, api, getQuota } = setup();
    const status = await backend.getAccountQuota();
    expect(status).toMatchObject({
      available: true, identity: { login: "Example", plan: "business" },
      primary: { unit: "ai_credits", usedIsPrecise: true, used: 19.9, remaining: 80.1 },
    });
    expect(JSON.stringify(status)).not.toContain("not-for-the-client");
    expect(api.request).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 7, method: "GET", url, redirect: "error", headers: [{ name: "Accept", value: "application/json" }],
    }));
    expect(getQuota).not.toHaveBeenCalled();
  });

  it.each([
    ["another login", () => reply({}, "other")],
    ["another origin", () => ({ ...reply(), url: "https://api.example.com/user" })],
    ["a stale sample", () => reply({ timestamp_utc: new Date(Date.now() - 301_000).toISOString() })],
    ["an undated sample", () => reply({ timestamp_utc: undefined })],
    ["a future timestamp", () => reply({ timestamp_utc: new Date(Date.now() + 120_000).toISOString() })],
    ["only the truncated balance", () => reply({ quota_remaining: undefined })],
    ["a failed request", () => ({ ...reply(), status: 403 })],
    ["invalid JSON", () => ({ ...reply(), bodyBase64: "ew==" })],
  ] as const)("uses the public estimate instead of %s", async (_reason, response) => {
    const { backend, api } = setup();
    api.request.mockResolvedValueOnce(response());
    expect(await backend.getAccountQuota()).toMatchObject({
      identity: { login: "example" }, primary: { used: 20, usedIsPrecise: false, remaining: null },
    });
  });

  it("still reads quota when the SDK lacks the private method or account metadata", async () => {
    const { backend, runtime, getCurrentAuth } = setup();
    Reflect.deleteProperty(runtime, "internalRpc");
    expect((await backend.getAccountQuota()).primary?.used).toBe(20);
    getCurrentAuth.mockRejectedValueOnce(new Error("No account details"));
    expect(await backend.getAccountQuota()).toMatchObject({ identity: null, primary: { used: 20 } });
  });

  it("never requests github.com quota for another host", async () => {
    const { backend, api } = setup("https://git.example.com");
    expect((await backend.getAccountQuota()).primary?.usedIsPrecise).toBe(false);
    expect(api.request).not.toHaveBeenCalled();
  });

  it("cancels a stalled exact lookup and recovers on the next read", async () => {
    vi.useFakeTimers();
    try {
      const { backend, api } = setup();
      let finish!: (value: ReturnType<typeof reply>) => void;
      api.request.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      const pending = backend.getAccountQuota();
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await pending).primary?.usedIsPrecise).toBe(false);
      expect(api.cancel).toHaveBeenCalledWith({ requestId: 7 });
      finish(reply({ quota_remaining: 60 }));
      expect((await backend.getAccountQuota()).primary?.used).toBe(19.9);
    } finally {
      vi.useRealTimers();
    }
  });
});
