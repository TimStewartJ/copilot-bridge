import { CopilotClient } from "@microsoft/copilot-sdk";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CopilotBackend } from "../agent-backend/copilot-backend.js";
import type { AgentSession, AgentSessionConfig } from "../agent-backend/types.js";
import { createEventBusRegistry } from "../event-bus.js";
import { createDeferredPromptStore } from "../deferred-prompt-store.js";
import { directPeerId, peerDelivery, readCoordination } from "../peer-message.js";
import { createDeferredPromptRunner } from "../deferred-prompt-runner.js";
import { openDatabase } from "../db.js";
import { SessionManager } from "../session-manager.js";
import { createSessionTitlesStore } from "../session-titles.js";
import { createTaskStore } from "../task-store.js";
import { fixtureClientOptions, fixtureProvider } from "./copilot-fixture-options.js";
import { createTestBus, makeTestRuntimePaths } from "./helpers.js";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

it.for(["live", "forced restart"])("records native peers once on idle and busy runs (%s)", async (scenario, { signal }) => {
  vi.stubEnv("BRIDGE_DEFER_STARTUP_HOLD_MS", "0");
  const runtimePaths = makeTestRuntimePaths("native-peers");
  const home = runtimePaths.copilotHome!;
  let source = "";
  const requests: { tools: string[]; body: string }[] = [];
  const firstRequest = gate();
  const busy = gate();
  signal.addEventListener("abort", () => busy.resolve());
  const server = createServer(async (request, response) => {
    if (request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return; }
    let body = "";
    for await (const chunk of request) body += chunk;
    const { model, tools = [] } = JSON.parse(body);
    const first = requests.length === 1;
    requests.push({ body, tools: tools.map((tool: { function: { name: string } }) => tool.function.name) });
    if (first) {
      firstRequest.resolve();
      await busy.promise;
    }
    const choice = first ? {
      delta: { role: "assistant", tool_calls: [{ index: 0, type: "function", id: "forbidden", function: {
        name: "send_session_message", arguments: JSON.stringify({ session_id: source, message: "Unmanaged message." }),
      } }] }, finish_reason: "tool_calls",
    } : { delta: { role: "assistant", content: "Fixture done." }, finish_reason: "stop" };
    response.setHeader("Content-Type", "text/event-stream");
    response.end(`data: ${JSON.stringify({
      id: `fixture-${requests.length}`, object: "chat.completion.chunk", created: 0, model,
      choices: [{ index: 0, ...choice }],
    })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected loopback address");
  const provider = fixtureProvider({ type: "openai", baseUrl: `http://127.0.0.1:${address.port}/v1`, wireApi: "completions" });
  const fixture = (config: AgentSessionConfig) => ({
    ...config, ...provider, model: "gpt-5-mini", githubMcpToolConfig: undefined, mcpServers: {}, skillDirectories: [],
  });
  const handles = new Map<string, AgentSession>();
  function track(session: AgentSession): AgentSession {
    handles.set(session.sessionId, session);
    return session;
  }
  class FixtureBackend extends CopilotBackend {
    override listModels() { return Promise.resolve([]); }
    override createSession(config: AgentSessionConfig) { return super.createSession(fixture(config)).then(track); }
    override resumeSession(id: string, config: AgentSessionConfig) { return super.resumeSession(id, fixture(config)).then(track); }
  }
  const onUserPrompt = vi.fn();
  function boot() {
    const db = openDatabase(runtimePaths.dataDir);
    const globalBus = createTestBus();
    const eventBusRegistry = createEventBusRegistry();
    const store = createDeferredPromptStore(db);
    const client = new CopilotClient(fixtureClientOptions(runtimePaths.env, home));
    const manager = new SessionManager({
      deferredPromptStore: store, globalBus, eventBusRegistry, runtimePaths, copilotHome: home, clientEnv: runtimePaths.env,
      config: { sessionMcpServers: {} }, sessionTitles: createSessionTitlesStore(db),
      taskStore: createTaskStore(db, globalBus, { runtimePaths }), onUserPrompt,
      createBackend: () => new FixtureBackend(client, { localStdioOwnership: true }),
    });
    const runner = createDeferredPromptRunner(store, manager, globalBus);
    return { db, store, client, manager, runner, eventBusRegistry };
  }
  let runtime = boot();
  let { manager } = runtime;
  const events = async (id: string) => (await readFile(join(home, "session-state", id, "events.jsonl"), "utf8"))
    .split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  try {
    await manager.initialize();
    source = (await manager.createSession()).sessionId;
    const target = (await manager.createSession()).sessionId;
    const bus = runtime.eventBusRegistry.getOrCreateBus(target);
    const observed: string[] = [];
    bus.subscribe((event) => observed.push(event.type));
    const sender = { kind: "agent" as const, sessionId: source };
    const idle = peerDelivery(sender, "request");
    const steer = peerDelivery(sender, "update");
    await manager.startWorkAndWaitForDelivery(source, "/review scheduled", undefined, { promptSource: "automation-schedule" });
    await vi.waitFor(() => expect(manager.isSessionBusy(source)).toBe(false));
    expect(requests[0]?.body).toContain("not a human answer or approval");
    expect(await manager.unloadIdleSession(target, "exercise cold recipient")).toBe(true);
    await manager.startWorkAndWaitForDelivery(target, "/review fixture", undefined, { peer: idle });
    await firstRequest.promise;
    expect(manager.getSessionRunState(target)).toBe("busy");
    await vi.waitFor(() => expect(manager.isSessionBusy(source)).toBe(false));
    expect(await manager.unloadIdleSession(source, "exercise enrolled sender resume")).toBe(true);
    await manager.steerSession(target, "/review addendum", undefined, undefined, { sender, peer: steer });
    const receipt = directPeerId(steer.deliveryId);
    expect(runtime.store.get(receipt)?.status).toBe("pending");
    if (scenario === "forced restart") {
      await vi.waitFor(async () => expect(await manager.hasPersistedPeerMessage(target, idle)).toBe(true));
      expect(await manager.hasPersistedPeerMessage(target, steer)).toBe(false);
      // Drop the CLI's busy queue and reopen Bridge's database before either receipt retires.
      await runtime.client.forceStop();
      busy.resolve();
      await manager.shutdown();
      runtime.db.close();
      runtime = boot();
      manager = runtime.manager;
      await manager.initialize();
    }
    runtime.runner.start();
    busy.resolve();
    await vi.waitFor(() => expect(runtime.store.get(receipt)).toMatchObject({
      status: "completed", attempts: scenario === "live" ? 1 : 2,
    }));
    expect(runtime.store.get(directPeerId(idle.deliveryId))).toMatchObject({ status: "completed", attempts: 1 });
    await vi.waitFor(() => expect(manager.isSessionBusy(target)).toBe(false));
    if (scenario === "live") expect(bus.getTerminalState().terminalType).toBe("done");
    const received = await events(target);
    expect(received.map(readCoordination).filter(Boolean)).toMatchObject([
      { coordination: idle, content: "/review fixture" }, { coordination: steer, content: "/review addendum" },
    ]);
    expect(received.some((e) => e.type === "user.message")).toBe(false);
    expect(observed).toContain("history_advanced");
    expect(observed).not.toContain("user_message");
    expect(onUserPrompt).not.toHaveBeenCalled();
    expect(requests.at(-1)?.body).toContain("/review addendum");
    expect(requests.flatMap((r) => r.tools)).not.toContain("send_session_message");
    if (scenario === "forced restart") return;
    for (const handle of handles.values()) {
      await handle.setSendMode({ mode: "autopilot" });
      await handle.initializeTools();
      const tools = (await handle.getCurrentToolMetadata())?.tools?.map((tool) => tool.name);
      expect(tools).not.toContain("send_session_message");
      expect(tools).not.toContain("message_session");
    }
    expect(received.find((e) => e.type === "tool.execution_complete" && e.data.toolCallId === "forbidden")?.data)
      .toMatchObject({ success: false, toolTelemetry: { properties: { failure_reason: "not_found" } } });
    expect((await events(source)).map(readCoordination).filter(Boolean)).toMatchObject([
      { coordination: { kind: "request", sender: { kind: "automation", name: "schedule" } }, content: "Review: scheduled" },
    ]);
  } finally {
    busy.resolve();
    runtime.runner.shutdown();
    await manager.shutdown();
    runtime.db.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
