import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SYSTEM_MESSAGE_SECTIONS } from "@microsoft/copilot-sdk";
import { describe, expect, it, vi } from "vitest";
import { GITHUB_MCP_SERVER_ID, type PromptCapture } from "../../shared/prompt-inspector.js";
import * as backends from "../agent-backend/index.js";
import type { AgentBackend, AgentSessionConfig } from "../agent-backend/index.js";
import type { CopilotBackend } from "../agent-backend/copilot-backend.js";
import { BridgeToolsMcpServer } from "../agent-tools-mcp/server.js";
import { defineBridgeTool } from "../agent-tools-mcp/adapter.js";
import { DEFERRED_BRIDGE_TOOL_NAMES } from "../bridge-tool-catalog.js";
import { BRIDGE_EXCLUDED_TOOLS } from "../session-instructions.js";
import { parseCapturedBody, wireFormatOf } from "../prompt-capture-body.js";
import { PromptInspector } from "../prompt-inspector.js";
import { getProcessHost } from "../process-host.js";
import { createSessionManager } from "../session-manager.js";
import { createTestApp } from "./test-app.js";
import { makeTestDir, makeTestRuntimePaths, registerTestAppCleanup } from "./helpers.js";
import { stopCopilotRuntime } from "./copilot-native-runtime.js";
import { normalizePath } from "./test-paths.js";

// The CLI defers on-demand tools only once a chat has enough of them.
const DEFERRED_TOOLS = [...DEFERRED_BRIDGE_TOOL_NAMES].filter((name) => !BRIDGE_EXCLUDED_TOOLS.includes(name)).slice(0, 12);
const HTTP_MODEL = "gpt-5-mini";
const WS_MODEL = "gpt-5.4";
const INFERENCE_PATH = /\/(?:chat\/completions|responses|messages)$/;

function catalogModel(id: string, endpoints: string[]) {
  return {
    id, name: id, object: "model", vendor: "fixture", version: id, model_picker_enabled: true, preview: false,
    capabilities: {
      family: id, object: "model_capabilities", type: "chat", tokenizer: "o200k_base",
      limits: { max_context_window_tokens: 200_000, max_output_tokens: 32_000, max_prompt_tokens: 128_000 },
      supports: { streaming: true, tool_calls: true, parallel_tool_calls: true },
    },
    policy: { state: "enabled", terms: "" }, supported_endpoints: endpoints,
  };
}

async function readBody(request: IncomingMessage): Promise<string> {
  let body = "";
  request.setEncoding("utf8");
  for await (const chunk of request) body += chunk;
  return body;
}

const MCP_SERVER_SOURCE = `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(process.argv[2], String(process.pid));
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const result = method === "initialize"
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
    : method === "tools/list" ? { tools: [{ name: "lookup", description: "Fixture lookup.", inputSchema: { type: "object", properties: {} } }] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
`;

/** A stand-in for GitHub and the Copilot API that notes every request it gets. */
async function fakeCopilotService() {
  const requests: Array<{ method: string; path: string; body: string }> = [];
  const catalog = { object: "list", data: [
    catalogModel(HTTP_MODEL, ["/chat/completions"]), catalogModel(WS_MODEL, ["/responses", "ws:/responses"]),
  ] };
  const server = createServer((request, response) => {
    void readBody(request).then((body) => {
      const path = new URL(request.url ?? "/", "http://fixture").pathname;
      requests.push({ method: request.method ?? "", path, body });
      const reply = (status: number, value: unknown) => {
        response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
      };
      if (path === "/copilot_internal/user") {
        reply(200, { login: "alex-example", copilot_plan: "individual", chat_enabled: true, cli_enabled: true, is_mcp_enabled: true, copilotignore_enabled: true, endpoints: { api: origin, telemetry: origin } });
      } else if (path === "/models") reply(200, catalog);
      else if (path === "/meta") reply(200, { models: catalog });
      else reply(INFERENCE_PATH.test(path) ? 400 : 404, { error: { message: "fixture", code: "fixture" } });
    });
  });
  server.on("upgrade", (request, socket) => {
    requests.push({ method: "UPGRADE", path: request.url ?? "", body: "" });
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback address");
  const origin = `http://127.0.0.1:${address.port}`;
  registerTestAppCleanup(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  });
  return { origin, requests, inference: () => requests.filter(({ method, path }) => method !== "GET" && INFERENCE_PATH.test(path)) };
}

async function fixture() {
  const service = await fakeCopilotService();
  const copilotHome = makeTestDir("prompt-inspector-home");
  const project = makeTestDir("prompt-inspector-project");
  await getProcessHost().execFile("git", ["init", "--quiet", project]);
  await writeFile(join(project, "AGENTS.md"), "# Fixture rules\n\n<rule>Keep fixtures small.</rule>\n");
  await writeFile(join(copilotHome, "copilot-instructions.md"), "Fixture home instructions.\n");
  // The CLI adds its content-exclusion block only with this and copilotignore_enabled.
  await writeFile(join(copilotHome, "config.json"), JSON.stringify({ staff: true }));
  await mkdir(join(copilotHome, "skills", "fixture-skill"), { recursive: true });
  await writeFile(join(copilotHome, "skills", "fixture-skill", "SKILL.md"), "---\nname: fixture-skill\ndescription: Fixture skill.\n---\nBody.\n");
  const base = makeTestRuntimePaths("prompt-inspector", { copilotHome });
  const env = {
    ...base.env, COPILOT_HOME: copilotHome, BRIDGE_COPILOT_GITHUB_TOKEN: "fixture-token",
    COPILOT_API_URL: service.origin, COPILOT_DEBUG_GITHUB_API_URL: service.origin,
  };
  const { ctx } = createTestApp({ copilotHome });
  ctx.runtimePaths = { ...ctx.runtimePaths!, env: { ...ctx.runtimePaths!.env, ...env } };
  ctx.bridgeToolsMcpServer = new BridgeToolsMcpServer(ctx);
  for (const name of ["fixture_tool", "fixture_off", ...DEFERRED_TOOLS]) {
    ctx.bridgeToolsMcpServer.registerTool(defineBridgeTool(name, { description: `Fixture ${name}.`, handler: async () => "ran" }));
  }
  const mcpPidFile = join(project, "mcp.pid");
  await writeFile(join(project, "mcp.mjs"), MCP_SERVER_SOURCE);
  const mcp = ctx.mcpServerStore!.createMcpServer({
    name: "fixture-mcp", config: { type: "local", tools: ["*"], command: process.execPath, args: [join(project, "mcp.mjs"), mcpPidFile] },
  });
  ctx.sessionManager = createSessionManager(ctx, {
    config: { sessionMcpServers: {} }, copilotHome,
    createBackend: () => { throw new Error("The main runtime must not start for a capture"); },
  });
  const task = ctx.taskStore.createTask("Fixture task");
  ctx.taskStore.updateTask(task.id, { cwd: project, instructions: "Fixture task instructions." });
  return { service, ctx, task, mcp, mcpPidFile, inspector: new PromptInspector(ctx), captureDirs: async () =>
    (await readdir(tmpdir())).filter((name) => name.startsWith("copilot-bridge-prompt-")) };
}

/** Everything that legitimately differs between two runs of the same chat. */
function comparable(text: string, ids: readonly string[]): string {
  // The CLI prints Windows paths with either separator, and escapes them inside JSON.
  const forms = ids.flatMap((id) => [JSON.stringify(id).slice(1, -1), id, normalizePath(id)]);
  return forms.reduce((value, form) => value.replaceAll(form, "<volatile>"), text)
    .replace(/copilot-bridge-prompt-[\w-]+/g, "<root>").replace(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/g, "<id>")
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})?/g, "<time>");
}

function expectFullCover({ systemPrompt, parts }: PromptCapture) {
  let at = 0;
  for (const part of parts) {
    expect(part.start).toBe(at);
    expect(part.end).toBeGreaterThan(part.start);
    at = part.end;
  }
  expect(at).toBe(systemPrompt.length);
}

describe("prompt inspector", () => {
  it.each([
    { model: HTTP_MODEL, wireFormat: "chat-completions" },
    { model: WS_MODEL, wireFormat: "responses" },
  ])("shows $wireFormat requests as an ordinary chat sends them, without sending them", async ({ model, wireFormat }) => {
    const { service, ctx, task, mcp, mcpPidFile, inspector, captureDirs } = await fixture();
    const created: Array<{ backend: AgentBackend; sessionId?: string; home?: string }> = [];
    const create = backends.createAgentBackend;
    const spy = vi.spyOn(backends, "createAgentBackend").mockImplementation((options) => {
      const backend = create(options);
      created.push({ backend, home: options.clientEnv?.COPILOT_HOME });
      return backend;
    });
    registerTestAppCleanup(async () => { spy.mockRestore(); });
    const describeChat = vi.spyOn(ctx.sessionManager, "describeNewChat");

    const capture = await inspector.capture({ chatType: "task", taskId: task.id, model, mcpServerIds: [mcp.id], disabledTools: ["fixture_off"] });

    expect(capture).toMatchObject({ model, wireFormat });
    expect(service.inference()).toEqual([]);
    expectFullCover(capture);
    expect(await captureDirs()).toEqual([]);
    const mcpPid = Number(await readFile(mcpPidFile, "utf8"));
    for (const pid of [mcpPid, ...created[0]!.backend.getConnectionStatus!().runtimePids!]) {
      expect(() => process.kill(pid, 0)).toThrow();
    }
    const origins = new Set(capture.parts.map((part) => part.origin));
    expect([...origins]).toEqual(expect.arrayContaining(["cli", "bridge", "task", "skill"]));
    expect(origins).not.toContain("unknown");
    expect(capture.parts.filter((part) => part.original)).not.toHaveLength(0);
    expect(capture.parts.map((part) => part.source)).toEqual(expect.arrayContaining(["Fixture task", expect.stringContaining("AGENTS.md")]));
    expect(capture.tools.find((tool) => tool.name === "fixture_tool")).toMatchObject({ origin: "bridge" });
    expect(capture.tools.map((tool) => tool.name)).not.toContain("fixture_off");
    expect([...capture.deferredTools].sort()).toEqual([...new Set(capture.deferredTools)].sort());
    expect(capture.deferredTools).toEqual(expect.arrayContaining(DEFERRED_TOOLS));
    // Some model families are sent the definitions as well, marked; others are not sent them.
    const marked = capture.tools.filter((tool) => DEFERRED_TOOLS.includes(tool.name));
    expect(marked.map((tool) => tool.deferred)).toEqual(model === WS_MODEL ? DEFERRED_TOOLS.map(() => true) : []);
    expect(capture.tools).toContainEqual(expect.objectContaining({ origin: "mcp", server: "fixture-mcp" }));
    expect(capture.mcpServers).toEqual(expect.arrayContaining([
      { id: mcp.id, name: "fixture-mcp", status: "connected" }, expect.objectContaining({ id: GITHUB_MCP_SERVER_ID, status: "off" }),
    ]));
    expect(capture.messages.some((message) => message.text.includes("<bridge_context>"))).toBe(true);

    // The same chat through the ordinary pipeline: real home, live handlers, no interception.
    const described = describeChat.mock.results[0]!.value;
    const inspected = describeChat.mock.calls[0]![0];
    const home = ctx.copilotHome!;
    const plain = create({ kind: "copilot", clientEnv: ctx.runtimePaths!.env }) as CopilotBackend;
    registerTestAppCleanup(() => stopCopilotRuntime(plain));
    await plain.start();
    const models = await plain.listModels();
    const again = ctx.sessionManager.describeNewChat({ ...inspected, modelMetadata: models });
    const config: AgentSessionConfig = {
      ...again.config, excludedTools: [...again.config.excludedTools, "fixture_off"],
    };
    const session = await plain.createSession(config);
    await session.initializeTools();
    await vi.waitFor(async () => {
      expect((await session.listMcpServers())?.servers).toContainEqual(expect.objectContaining({ name: "fixture-mcp", status: "connected" }));
    });
    await session.setSendMode({ mode: described.mode });
    await session.sendAndWait(again.message, null).catch(() => undefined);
    const sent = service.inference().find(({ method, body }) => method === "POST" && body.includes("bridge_context"));
    expect(sent).toBeDefined();
    const ordinary = parseCapturedBody(wireFormatOf(`${service.origin}${sent!.path}`)!, sent!.body);
    const volatile = [created[0]!.home!, home, inspected.sessionId];
    expect(comparable(capture.systemPrompt, volatile) === comparable(ordinary.systemPrompt, volatile)).toBe(true);
    expect(capture.tools.map((tool) => comparable(tool.definition, volatile)))
      .toEqual(ordinary.tools.map((tool) => comparable(tool.definition, volatile)));
    expect(capture.messages.map(({ role, text }) => ({ role, text: comparable(text, volatile) })))
      .toEqual(ordinary.messages.map(({ role, text }) => ({ role, text: comparable(text, volatile) })));
  });

  it("applies section and piece overrides in the CLI, inner sections over the group around them", async () => {
    const { ctx, inspector } = await fixture();
    const capture = async () => {
      const result = await inspector.capture({ chatType: "task", model: HTTP_MODEL, mcpServerIds: [] });
      expectFullCover(result);
      return result;
    };
    const plain = await capture();
    const find = (result: PromptCapture, key: string) => result.customizable.find((part) => part.key === key)!;
    expect(plain.customizable.map((part) => part.key)).toEqual(expect.arrayContaining(Object.keys(SYSTEM_MESSAGE_SECTIONS).map((id) => `section:${id}`)));
    const keys = new Set(plain.customizable.map((part) => part.key));
    for (const part of plain.parts) if (part.overrideKey) expect(keys).toContain(part.overrideKey);
    expect(plain.systemPrompt).toContain(find(plain, "section:tone").defaultText);
    expect(find(plain, "section:runtime_instructions").cliText).toContain("<content_exclusion_policy>");
    expect(plain.systemPrompt).not.toContain("content_exclusion_policy");
    const identity = find(plain, "section:identity");
    expect(identity.group).toBe(true);
    expect(find(plain, "section:tone").group).toBeUndefined();
    for (const id of ["preamble", "tone", "tool_efficiency"]) {
      expect(identity.defaultText).not.toContain(find(plain, `section:${id}`).defaultText.trim());
      expect(identity.cliText).not.toContain(find(plain, `section:${id}`).cliText!.trim());
    }

    const set = ctx.settingsStore.setPromptOverride;
    set("section:tone", { mode: "cli" });
    set("section:guidelines", { mode: "off" });
    set("section:safety", { mode: "custom", text: "SAFETY_FIXTURE" });
    set("piece:research", { mode: "off" });
    set("piece:home", { mode: "custom", text: "HOME_FIXTURE" });
    set("section:not_a_section", { mode: "custom", text: "UNKNOWN_FIXTURE" });
    const changed = await capture();
    expect(changed.systemPrompt).toContain(find(plain, "section:tone").cliText!.trim());
    expect(changed.systemPrompt).not.toContain(find(plain, "piece:writing").defaultText.trim());
    expect(changed.systemPrompt).not.toContain(find(plain, "section:guidelines").cliText!.trim());
    expect(changed.systemPrompt).not.toContain(find(plain, "piece:working-method").defaultText.trim());
    expect(changed.systemPrompt).not.toContain(find(plain, "section:safety").defaultText.trim());
    expect(changed.systemPrompt).not.toContain(find(plain, "piece:research").defaultText.trim());
    expect(changed.systemPrompt).not.toContain("UNKNOWN_FIXTURE");
    expect(changed.absentOverrides).toEqual(["section:not_a_section"]);
    expect(find(changed, "piece:research")).toMatchObject({ override: { mode: "off" }, defaultText: find(plain, "piece:research").defaultText });
    const textOf = (key: string) => changed.parts.filter((part) => part.overrideKey === key && part.customized)
      .map((part) => changed.systemPrompt.slice(part.start, part.end).trim());
    expect(textOf("section:safety")).toEqual(["SAFETY_FIXTURE"]);
    expect(textOf("piece:home")).toEqual(["HOME_FIXTURE"]);

  });

  it("keeps inner sections as they are when the group's pre-filled text is edited, in either order", async () => {
    const { ctx, inspector } = await fixture();
    const set = ctx.settingsStore.setPromptOverride;
    const capture = () => inspector.capture({ chatType: "task", model: HTTP_MODEL, mcpServerIds: [] });
    const find = (result: PromptCapture, key: string) => result.customizable.find((part) => part.key === key)!;
    const plain = await capture();
    const lineOf = (text: string) => text.split("\n").filter((line) => line.startsWith("* ")).at(-1)!;
    const editGroup = (result: PromptCapture) => {
      const { defaultText } = find(result, "section:identity");
      expect(defaultText).toBe(find(plain, "section:identity").defaultText);
      set("section:identity", { mode: "custom", text: defaultText.replace(lineOf(defaultText), () => "* EDITED_FIXTURE") });
    };
    const tone = find(plain, "section:tone").defaultText.trim();
    const tools = find(plain, "section:tool_efficiency").defaultText.trim();
    const inner = () => {
      set("section:tone", { mode: "off" });
      set("section:tool_efficiency", { mode: "custom", text: "INNER_FIXTURE" });
    };
    // One line of the group and nothing else differs from the prompt without overrides.
    const edited = plain.systemPrompt.replace(lineOf(find(plain, "section:identity").defaultText), () => "* EDITED_FIXTURE");
    const expected = edited.replace(`${tone}\n\n`, "").replace(tools, () => "INNER_FIXTURE");
    const same = (result: PromptCapture, prompt: string) =>
      comparable(result.systemPrompt, []) === comparable(prompt, []);

    editGroup(plain);
    const groupOnly = await capture();
    expect(same(groupOnly, edited)).toBe(true);
    expectFullCover(groupOnly);
    expect(groupOnly.limitations).toHaveLength(plain.limitations.length);
    expect(groupOnly.parts.some((part) => part.overrideKey === "section:identity" && part.customized)).toBe(true);
    inner();
    expect(same(await capture(), expected)).toBe(true);

    set("section:identity", null);
    editGroup(await capture());
    expect(same(await capture(), expected)).toBe(true);

    set("section:identity", { mode: "off" });
    const off = await capture();
    expect(off.systemPrompt).toContain("INNER_FIXTURE");
    expect(off.systemPrompt).toContain(find(plain, "section:preamble").defaultText.trim());
    expect(off.systemPrompt).not.toContain("EDITED_FIXTURE");
    set("section:identity", { mode: "cli" });
    const cli = await capture();
    expect(cli.systemPrompt).toContain("INNER_FIXTURE");
    expect(cli.systemPrompt).not.toContain(tone);
    expect(cli.systemPrompt).toContain(find(plain, "section:identity").cliText!.split("\n")[0]);
  });

  it("stops the runtime and removes its folder when the caller leaves, then takes the next capture", async () => {
    const { ctx, inspector, service, captureDirs } = await fixture();
    const left = new AbortController();
    const describeChat = vi.spyOn(ctx.sessionManager, "describeNewChat");
    describeChat.mockImplementationOnce(() => { left.abort(); throw new Error("fixture stop"); });
    const first = inspector.capture({ chatType: "task", model: HTTP_MODEL, mcpServerIds: [] }, left.signal);
    await expect(inspector.capture({ chatType: "task" })).rejects.toMatchObject({ code: "busy" });
    await expect(first).rejects.toMatchObject({ code: "failed" });
    expect(await captureDirs()).toEqual([]);

    const helm = await inspector.capture({ chatType: "helm", model: HTTP_MODEL, mcpServerIds: [] });
    expectFullCover(helm);
    expect(helm.parts.map((part) => part.origin)).toContain("helm");
    expect(helm.tools.some((tool) => tool.origin === "helm")).toBe(true);
    expect(service.inference()).toEqual([]);
    expect(ctx.helmStore!.list()).toEqual([]);

    Object.assign(ctx.runtimePaths!.env, { BRIDGE_COPILOT_GITHUB_TOKEN: "" });
    await expect(inspector.capture({ chatType: "task" })).rejects.toMatchObject({ code: "not_signed_in" });
    expect(await captureDirs()).toEqual([]);
  });
});
