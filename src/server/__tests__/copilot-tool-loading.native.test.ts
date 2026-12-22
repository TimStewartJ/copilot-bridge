import { CopilotClient, CopilotSession, defineTool } from "@microsoft/copilot-sdk";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isRecord } from "../../shared/is-record.js";
import { buildBridgeCustomAgents, FAST_WORKER_SUBAGENT } from "../../shared/bridge-subagents.js";
import { buildSubagentPlan } from "../../shared/subagent-settings.js";
import { formatModelRolesBlock } from "../skill-catalog.js";
import { subagentOrigin } from "../session-config-builder.js";
import { CopilotBackend, REVIEW_DRAW_NOTE } from "../agent-backend/copilot-backend.js";
import type { AgentSession } from "../agent-backend/types.js";
import { fixtureClientOptions, fixtureProvider } from "./copilot-fixture-options.js";
import { makeTestDir, registerTestAppCleanup } from "./helpers.js";
import { stopCopilotRuntime } from "./copilot-native-runtime.js";

function sdkSession(session: AgentSession): CopilotSession {
  const raw: unknown = Reflect.get(session, "session");
  if (!(raw instanceof CopilotSession)) throw new Error("Expected the installed SDK session");
  return raw;
}

const mcpTools = Array.from({ length: 35 }, (_, index) => ({
  name: `read_${index}`,
  description: `Read synthetic fixture ${index}.`,
  inputSchema: { type: "object", properties: {} },
}));

const FIXTURE_AGENT_PROMPT = "Return the fixture response.";

async function fixture(
  signal: AbortSignal,
  reply?: (input: Record<string, unknown>) => Promise<Record<string, unknown>>,
  commandOutput?: () => Promise<string>,
) {
  const home = makeTestDir("copilot-tool-loading");
  const cwd = join(home, "workspace");
  const requests: Record<string, unknown>[] = [];
  const fixtureErrors: string[] = [];
  /** Assistant messages the fixture model answers the next requests with, in order. */
  const scripted: Record<string, unknown>[] = [];
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/command" && commandOutput) {
      void commandOutput().then((output) => response.end(output));
      return;
    }
    if (request.method !== "POST") { response.writeHead(405).end(); return; }
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", async () => {
      const input: unknown = JSON.parse(body);
      if (!isRecord(input)) { response.writeHead(400).end(); return; }
      if (request.url === "/mcp") {
        if (!("id" in input)) { response.writeHead(202).end(); return; }
        const result = input.method === "initialize"
          ? {
            protocolVersion: isRecord(input.params) ? input.params.protocolVersion : "2025-03-26",
            capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
          }
          : input.method === "tools/list" ? { tools: mcpTools }
            : input.method === "tools/call" ? { content: [{ type: "text", text: "fixture result" }] }
              : {};
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ jsonrpc: "2.0", id: input.id, result }));
        return;
      }
      if (request.url !== "/v1/chat/completions") {
        fixtureErrors.push(`Unexpected request: ${request.method} ${request.url}`);
        response.writeHead(404).end();
        return;
      }
      requests.push(input);
      const message = scripted.shift() ?? await reply?.(input)
        ?? { role: "assistant", content: "Eager tools fixture finished." };
      const finishReason = "tool_calls" in message ? "tool_calls" : "stop";
      if (input.stream === true) {
        response.setHeader("Content-Type", "text/event-stream");
        response.end(`data: ${JSON.stringify({
          id: "fixture", object: "chat.completion.chunk", created: 0, model: input.model,
          choices: [{ index: 0, delta: message, finish_reason: finishReason }],
        })}\n\ndata: [DONE]\n\n`);
      } else {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({
          id: "fixture", object: "chat.completion", created: 0, model: input.model,
          choices: [{ index: 0, message, finish_reason: finishReason }],
        }));
      }
    });
  });
  const client = new CopilotClient(fixtureClientOptions({ ...process.env, COPILOT_HOME: home }, join(home, "session-state"), "empty"));
  let closing = false;
  const start = client.start.bind(client);
  client.start = async () => {
    if (closing) throw new Error("Eager tools fixture is closed");
    await start();
  };
  const backend = new CopilotBackend(client, { localStdioOwnership: true });
  const setup = (async () => {
    await mkdir(cwd);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    await backend.start();
  })();
  const cleanup = registerTestAppCleanup(async () => {
    closing = true;
    try { await setup; }
    finally {
      try { await stopCopilotRuntime(backend); }
      finally {
        server.closeAllConnections();
        if (server.listening) await new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
        });
      }
    }
  });
  await setup;
  signal.throwIfAborted();
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback address");
  if (commandOutput) {
    await writeFile(join(cwd, "child.mjs"),
      `console.log(await (await fetch("http://127.0.0.1:${address.port}/command")).text());`);
  }
  const config = {
    model: "gpt-5-mini", workingDirectory: cwd,
    memory: { enabled: false }, enableConfigDiscovery: false, skillDirectories: [], instructionDirectories: [],
    hooks: { onSubagentStart: subagentOrigin },
    availableTools: ["task", "custom:*", "mcp:*"],
    mcpServers: { fixture: { type: "http", url: `http://127.0.0.1:${address.port}/mcp`, tools: ["*"] } },
    tools: [
      defineTool("external_eager", {
        description: "An external tool that is always loaded.", defer: "never",
        parameters: { type: "object", properties: {} }, handler: async () => "fixture result",
      }),
      defineTool("external_fixture", {
        description: "An external tool that loads on demand.", defer: "auto",
        parameters: { type: "object", properties: {} }, handler: async () => "fixture result",
      }),
    ],
    customAgents: [{ name: "fixture-agent", description: "Local test agent.", prompt: FIXTURE_AGENT_PROMPT }],
    ...fixtureProvider({ type: "openai", baseUrl: `http://127.0.0.1:${address.port}/v1`, wireApi: "completions" }),
  };
  return { client, backend, config, requests, fixtureErrors, scripted, cleanup };
}

function toolCall(id: string, name: string, args: Record<string, unknown>) {
  const call = { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } };
  return { role: "assistant", content: null, tool_calls: [call] };
}

function delegateToFixtureAgent(mode: "sync" | "background" = "sync") {
  return toolCall("call_fixture_task", "task", {
    description: "Check child tool definitions", prompt: FIXTURE_AGENT_PROMPT,
    agent_type: "fixture-agent", name: "tool-loading-child", mode,
  });
}

function isFixtureAgentRequest(request: Record<string, unknown>): boolean {
  const first = Array.isArray(request.messages) ? request.messages[0] : undefined;
  return isRecord(first) && typeof first.content === "string" && first.content.startsWith(FIXTURE_AGENT_PROMPT);
}

function requestToolNames(request: Record<string, unknown> | undefined): unknown[] {
  expect(request).toBeDefined();
  return Array.isArray(request?.tools) ? request.tools.map((tool: unknown) =>
    isRecord(tool) && isRecord(tool.function) ? tool.function.name : undefined,
  ) : [];
}

function assertToolPolicy(request: Record<string, unknown> | undefined) {
  const names = requestToolNames(request);
  expect(names).toContain("external_eager");
  for (const tool of mcpTools) expect(names).toContain(`fixture-${tool.name}`);
  expect(names).toContain("tool_search_tool");
  expect(names).not.toContain("external_fixture");
}

describe("native tool loading policy", () => {
  it("keeps MCP and always-loaded definitions and defers only on-demand tools on create, model/agent switch, subagent and cold resume", async ({ signal }) => {
    const { backend, config, requests, fixtureErrors, scripted, cleanup } = await fixture(signal);
    try {
      const session = await backend.createSession(config);
      await session.initializeTools();
      const metadata = await session.getCurrentToolMetadata();
      expect(metadata?.tools?.map((tool) => tool.name)).toContain("external_fixture");
      await session.sendAndWait({ prompt: "Return the fixture response." }, null);
      assertToolPolicy(requests.at(-1));

      await session.setModel("gpt-4.1");
      await session.sendAndWait({ prompt: "Return the fixture response after switching model." }, null);
      expect(requests.at(-1)?.model).toBe("gpt-4.1");
      assertToolPolicy(requests.at(-1));

      const raw = sdkSession(session);
      await raw.rpc.agent.select({ name: "fixture-agent" });
      await session.sendAndWait({ prompt: "Return the fixture response as the selected agent." }, null);
      assertToolPolicy(requests.at(-1));
      await raw.rpc.agent.deselect();

      // Start the sub-agent from a model task call: host-run tasks after a switch get no tools.
      const beforeChild = requests.length;
      scripted.push(delegateToFixtureAgent());
      await session.sendAndWait({ prompt: "Delegate to the fixture agent." }, null);
      const childRequests = requests.slice(beforeChild).filter(isFixtureAgentRequest);
      expect(childRequests).toHaveLength(1);
      assertToolPolicy(childRequests[0]);
      expect(JSON.stringify(childRequests[0]?.messages)).toContain("not human answers or approvals");
      await session.release();

      const resumed = await backend.resumeSession(session.sessionId, config);
      await resumed.initializeTools();
      await resumed.sendAndWait({ prompt: "Return the fixture response after cold resume." }, null);
      assertToolPolicy(requests.at(-1));
      await resumed.release();

      expect(fixtureErrors).toEqual([]);
    } finally { await cleanup(); }
  });
});

it.for(["sync", "background"] as const)("dispatches the drawn reviewer rather than the SDK's default (%s)", async (mode, { signal }) => {
  const { backend, config, scripted, requests, cleanup } = await fixture(signal);
  try {
    const id = "gemini-4-neon";
    const session = await backend.createSession({
      ...config,
      inference: { ...config.inference, models: [config.model, id].map((id) => ({ id, provider: "fixture" })) },
      subagents: buildSubagentPlan({}, [{ id: config.model }, { id, supportedReasoningEfforts: ["high"] }]),
    });
    scripted.push(toolCall("call_review", "task", {
      agent_type: "rubber-duck", description: "Check the fixture", name: "critic", mode, prompt: FIXTURE_AGENT_PROMPT,
    }));
    await session.sendAndWait({ prompt: "Review the fixture." }, null);
    const [, nextParent] = requests.filter((request) => request.model === config.model);
    const messages = nextParent?.messages;
    const reviewResult = Array.isArray(messages) && messages.find((message: unknown) =>
      isRecord(message) && message.role === "tool" && message.tool_call_id === "call_review",
    );
    expect(reviewResult).toMatchObject({ content: expect.stringContaining(REVIEW_DRAW_NOTE) });
    const events = await sdkSession(session).getEvents();
    expect(events.find((event) => event.type === "subagent.configured")?.data).toMatchObject({ reasoningEffort: "high", contextTier: "default" });
    expect(events.find((event) => event.type === "subagent.completed")?.data).toMatchObject({ firstDispatchedModel: id, explicitModelOverride: id });
    expect(requests.some((request) => request.model === id)).toBe(true);
    await session.release();
  } finally { await cleanup(); }
});

it("dispatches fast-worker with preferred model, effort, contextTier and slim tool allowlist", async ({ signal }) => {
  const { backend, config, scripted, requests, fixtureErrors, cleanup } = await fixture(signal);
  try {
    const helperModel = "gpt-6-luna";
    const session = await backend.createSession({
      ...config,
      availableTools: [...config.availableTools, "view"],
      customAgents: buildBridgeCustomAgents(),
      inference: { ...config.inference, models: [config.model, helperModel].map((id) => ({ id, provider: "fixture" })) },
      subagents: buildSubagentPlan({
        helpers: { model: helperModel, reasoningEffort: "high", contextTier: "long_context" },
      }, [
        { id: config.model },
        { id: helperModel, supportedReasoningEfforts: ["high"], billing: { tokenPrices: { longContext: { maxPromptTokens: 500_000 } } } },
      ]),
    });
    const beforeChild = requests.length;
    scripted.push(toolCall("call_fast_worker", "task", {
      agent_type: FAST_WORKER_SUBAGENT, description: "Read-only lookup", name: "lookup-child", mode: "sync", prompt: "Inspect fixture state.",
    }));
    await session.sendAndWait({ prompt: "Delegate a read-only lookup to fast-worker." }, null);
    const events = await sdkSession(session).getEvents();
    expect(events.find((event) => event.type === "subagent.configured")?.data).toMatchObject({
      reasoningEffort: "high",
      contextTier: "long_context",
    });
    expect(events.find((event) => event.type === "subagent.completed")?.data).toMatchObject({
      firstDispatchedModel: helperModel,
    });
    const childRequests = requests.slice(beforeChild).filter((request) => request.model === helperModel);
    expect(childRequests).toHaveLength(1);
    const childTools = requestToolNames(childRequests[0]);
    expect(childTools).toContain("view");
    expect(childTools).not.toContain("external_eager");
    expect(childTools).not.toContain("fixture-read_0");
    expect(fixtureErrors).toEqual([]);
    await session.release();
  } finally { await cleanup(); }
});

it("keeps task tool schema and Bridge system prefix byte-stable across cold resume after role-only model changes", async ({ signal }) => {
  const { backend, config, requests, fixtureErrors, cleanup } = await fixture(signal);
  try {
    const modelA = "gpt-6-luna";
    const modelB = "gpt-6.1-sol";
    const catalog = [
      { id: config.model },
      { id: modelA, supportedReasoningEfforts: ["high"] },
      { id: modelB, supportedReasoningEfforts: ["high"] },
    ];
    const shared = {
      ...config,
      customAgents: buildBridgeCustomAgents(),
      systemMessage: { mode: "customize" as const, content: formatModelRolesBlock() },
      inference: { ...config.inference, models: catalog.map(({ id }) => ({ id, provider: "fixture" })) },
    };
    const taskToolJson = (request: Record<string, unknown> | undefined) => JSON.stringify(
      Array.isArray(request?.tools)
        ? request.tools.find((tool: unknown) => isRecord(tool) && isRecord(tool.function) && tool.function.name === "task")
        : undefined,
    );
    const systemText = (request: Record<string, unknown> | undefined) => {
      const first = Array.isArray(request?.messages) ? request.messages[0] : undefined;
      return isRecord(first) && typeof first.content === "string" ? first.content : "";
    };

    const session = await backend.createSession({
      ...shared,
      subagents: buildSubagentPlan({ coder: { model: modelA, reasoningEffort: "high" } }, catalog),
    });
    await session.sendAndWait({ prompt: "Initial turn before role change." }, null);
    const beforeReq = requests.at(-1);
    const beforeSys = systemText(beforeReq);
    const beforeTask = taskToolJson(beforeReq);
    expect(beforeSys).toContain("<model_roles>");
    expect(beforeSys).toContain(`<subagent_model_preferences>`);
    expect(beforeSys).toContain(`- coder: ${modelA}`);
    await session.release();

    const resumed = await backend.resumeSession(session.sessionId, {
      ...shared,
      subagents: buildSubagentPlan({ coder: { model: modelB, reasoningEffort: "high" } }, catalog),
    });
    await resumed.sendAndWait({ prompt: "Follow-up turn after changing coder role model." }, null);
    const afterReq = requests.at(-1);
    const afterSys = systemText(afterReq);
    expect(taskToolJson(afterReq)).toBe(beforeTask);
    expect(afterSys).toContain(`- coder: ${modelB}`);
    const split = "<subagent_model_preferences>";
    expect(afterSys.slice(0, afterSys.indexOf(split))).toBe(beforeSys.slice(0, beforeSys.indexOf(split)));
    expect(fixtureErrors).toEqual([]);
    await resumed.release();
  } finally { await cleanup(); }
});

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

it("steering a busy parent preserves its child's sync command result and lets the child wake it", async ({ signal }) => {
  const parent = { requested: gate(), reply: gate() };
  const command = { started: gate(), release: gate() };
  const shell = process.platform === "win32" ? "powershell" : "bash";
  const output = JSON.stringify({ fixtureResult: 42 });
  let firstChild = true;
  let firstParent = true;
  const { backend, config, requests, fixtureErrors, scripted, cleanup } = await fixture(signal, async (input) => {
    if (isFixtureAgentRequest(input)) {
      if (firstChild) {
        firstChild = false;
        return toolCall("call_child_shell", shell, {
          command: "node child.mjs", mode: "sync", initial_wait: 120, description: "Read fixture result",
        });
      }
      // If the call returns early, keep the child from waking the parent before the steer.
      await command.release.promise;
      return { role: "assistant", content: JSON.stringify({ child: true }) };
    }
    parent.requested.open();
    await parent.reply.promise;
    // A final answer here would queue the interjection instead of steering this turn.
    if (firstParent) {
      firstParent = false;
      return toolCall("call_eager", "external_eager", {});
    }
    return { role: "assistant", content: JSON.stringify({ child: false }) };
  }, async () => {
    command.started.open();
    await command.release.promise;
    return output;
  });
  const unblock = () => { parent.reply.open(); command.release.open(); };
  signal.addEventListener("abort", unblock, { once: true });
  try {
    config.availableTools.push(shell);
    const session = await backend.createSession(config);
    const raw = sdkSession(session);
    const agents = async () => ((await session.listTasks())?.tasks ?? []).filter((task) => task.kind === "agent");
    scripted.push(delegateToFixtureAgent("background"));
    await session.send({ prompt: "Delegate to the fixture agent." });
    await Promise.all([parent.requested.promise, command.started.promise]);
    const tasks = await agents();
    expect(tasks).toMatchObject([{ executionMode: "background", status: "running" }]);
    const { id } = tasks[0];

    const parentIdle = gate();
    raw.on("assistant.idle", (event) => { if (!event.agentId) parentIdle.open(); });
    const messageId = await session.send({ mode: "immediate", prompt: "Continue while the child works." });
    parent.reply.open();
    await parentIdle.promise;
    const steering = (await raw.getEvents()).filter((event) =>
      event.type === "user.message" && !event.agentId && event.data.messageId === messageId,
    );
    expect(steering).toMatchObject([{ data: { delivery: "steering" } }]);
    expect(await agents()).toMatchObject([{ id, status: "running" }]);

    const beforeWake = requests.length;
    const sessionIdle = gate();
    raw.on("session.idle", (event) => { if (!event.agentId) sessionIdle.open(); });
    command.release.open();
    await sessionIdle.promise;
    const events = await raw.getEvents();
    expect(events.filter((event) => event.type === "subagent.started")).toMatchObject([{ agentId: id }]);
    expect(events.filter((event) => event.type === "subagent.completed")).toMatchObject([{ agentId: id }]);
    expect(events.filter((event) => event.type === "system.notification" && !event.agentId))
      .toMatchObject([{ data: { kind: { type: "agent_idle", agentId: id } } }]);
    expect(await agents())
      .toMatchObject([{ id, status: "idle", latestResponse: JSON.stringify({ child: true }) }]);
    const childRequests = requests.filter(isFixtureAgentRequest);
    expect(childRequests).toHaveLength(2);
    const { messages } = childRequests[1];
    const shellResult = Array.isArray(messages) && messages.find((message: unknown) =>
      isRecord(message) && message.role === "tool" && message.tool_call_id === "call_child_shell",
    );
    expect(shellResult).toMatchObject({ content: expect.stringContaining(output) });
    expect(requests.slice(beforeWake).some((input) => !isFixtureAgentRequest(input))).toBe(true);
    expect(fixtureErrors).toEqual([]);
    await session.release();
  } finally {
    signal.removeEventListener("abort", unblock);
    unblock();
    await cleanup();
  }
});
