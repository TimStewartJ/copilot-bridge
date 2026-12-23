import { CopilotClient } from "@microsoft/copilot-sdk";
import { mkdtemp, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CopilotBackend } from "../agent-backend/copilot-backend.js";
import type { AgentSession, AgentSessionConfig } from "../agent-backend/types.js";
import { fixtureClientOptions, fixtureProvider } from "./copilot-fixture-options.js";
import { buildSessionConfig } from "../session-config-builder.js";
import { createEventBusRegistry } from "../event-bus.js";
import { SessionAgentRegistry } from "../session-agent-registry.js";
import { SessionRunStateController } from "../session-run-state-controller.js";
import { SessionRunner, type SessionRunnerDeps } from "../session-runner.js";
import { PROVIDER_RETRY_DELAY_MS, PROVIDER_RETRY_PROMPT } from "../session-provider-retry.js";
import {
  CUSTOM_CONTINUATION_PROMPTS,
  CUSTOM_CONTINUATION_SOURCE,
  customContinuationPrompt,
  isCustomContinuationMessage,
} from "../custom-autopilot.js";
import { transformEventsToMessages } from "../event-transform.js";
import { createSessionContextStore } from "../session-context-store.js";
import { createTelemetryStore } from "../telemetry-store.js";
import { isRecord } from "../../shared/is-record.js";
import { createTestBus, makeTestDir, registerTestAppCleanup, setupTestDb } from "./helpers.js";
import { stopCopilotRuntime } from "./copilot-native-runtime.js";

let runtime: { home: string; backend: CopilotBackend } | undefined;

beforeAll(async () => {
  const home = await mkdtemp(join(tmpdir(), "bridge-provider-retry-native-"));
  const client = new CopilotClient(fixtureClientOptions({ ...process.env, COPILOT_HOME: home, BRIDGE_WORKSPACE_DIR: join(home, "workspace") }, home));
  runtime = { home, backend: new CopilotBackend(client, { localStdioOwnership: true }) };
  await runtime.backend.start();
});

afterAll(async () => {
  if (runtime) await stopCopilotRuntime(runtime.backend, runtime.home);
});

type FixtureStatus = 200 | 400 | "missing_finish_reason" | "cut_stream";

/** `completeTasks`: the fake model calls task_complete whenever it has the tool. */
async function fixture(
  signal: AbortSignal,
  responseStatus: (index: number) => FixtureStatus = (index) => index === 0 ? 400 : 200,
  completeTasks = false,
  stepsBeforeCompletion = 0,
) {
  if (!runtime) throw new Error("CLI runtime did not start");
  const { home, backend } = runtime;
  let cutStream = () => {};
  const requests: Array<{ at: number; body: string; status: FixtureStatus }> = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404).end();
        return;
      }
      const input: unknown = JSON.parse(body);
      if (!isRecord(input)) { response.writeHead(400).end(); return; }
      const status = responseStatus(requests.length);
      requests.push({ at: Date.now(), body, status });
      if (status === 400) {
        response.writeHead(400, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "internal server error", type: "internal_server_error" } }));
        return;
      }
      response.setHeader("Content-Type", "text/event-stream");
      if (status === "missing_finish_reason" || status === "cut_stream") {
        const partial = `data: ${JSON.stringify({
          id: `fixture-${requests.length}`, object: "chat.completion.chunk", created: 0, model: input.model,
          choices: [{ index: 0, delta: { role: "assistant", content: "Abandoned partial." }, finish_reason: null }],
        })}\n\n`;
        if (status === "cut_stream") {
          cutStream = () => response.destroy();
          response.write(partial);
        } else {
          response.end(`${partial}data: [DONE]\n\n`);
        }
        return;
      }
      const tools = Array.isArray(input.tools) ? input.tools : [];
      const messages = Array.isArray(input.messages) ? input.messages : [];
      const last = messages.at(-1);
      const offersCompletion = tools.some((tool) => isRecord(tool) && isRecord(tool.function) && tool.function.name === "task_complete");
      if (completeTasks && offersCompletion && (stepsBeforeCompletion || !(isRecord(last) && last.role === "tool"))) {
        const chunk = (fields: Record<string, unknown>) => `data: ${JSON.stringify({
          id: `fixture-${requests.length}`, object: "chat.completion.chunk", created: 0, model: input.model, ...fields,
        })}\n\n`;
        response.end(chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "Pass done.", tool_calls: [{
          index: 0, id: `call-${requests.length}`, type: "function",
          function: requests.length <= stepsBeforeCompletion
            ? { name: "view", arguments: JSON.stringify({ path: "." }) }
            : { name: "task_complete", arguments: JSON.stringify({ summary: `Pass ${requests.length} done.` }) },
        }] }, finish_reason: null }] })
          + chunk({
            copilot_usage: { total_nano_aiu: 1_000_000_000 },
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 123, completion_tokens: 7, total_tokens: 130 },
          })
          + "data: [DONE]\n\n");
        return;
      }
      response.end(`data: ${JSON.stringify({
        id: `fixture-${requests.length}`, object: "chat.completion.chunk", created: 0, model: input.model,
        copilot_usage: { total_nano_aiu: 1_000_000_000 },
        choices: [{ index: 0, delta: { role: "assistant", content: "Recovered response." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 123, completion_tokens: 7, total_tokens: 130 },
      })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected loopback address");
  const bridgeConfig = buildSessionConfig({
    deps: { config: { sessionMcpServers: {} }, clientEnv: { BRIDGE_COPILOT_GITHUB_TOKEN: "" } },
    callbacks: {
      resolveEffectiveSessionCwd: () => makeTestDir("provider-retry-cwd"), getCopilotHome: () => home,
      nextPersistentContext: (id, toolId): string | undefined => runner.nextPersistentContext(id, toolId),
    },
  });
  delete bridgeConfig.githubMcpToolConfig;
  const config: AgentSessionConfig = {
    ...bridgeConfig, mcpServers: {}, skillDirectories: [], model: "fake-retry",
    ...fixtureProvider({ type: "openai", baseUrl: `http://127.0.0.1:${address.port}/v1`, wireApi: "completions" }),
    modelCapabilities: { limits: { max_prompt_tokens: 900_000, max_context_window_tokens: 1_000_000 } },
  };
  const session = await backend.createSession(config);
  const sessionId = session.sessionId;
  const sessionObjects = new Map<string, AgentSession>([[sessionId, session]]);
  const db = setupTestDb();
  const globalBus = createTestBus();
  const eventBusRegistry = createEventBusRegistry();
  const bus = eventBusRegistry.getOrCreateBus(sessionId);
  const agentRegistry = new SessionAgentRegistry({ globalBus, getLiveSession: (id) => sessionObjects.get(id) });
  const runStateController = new SessionRunStateController({
    globalBus, cancelPendingInteractions: () => {},
    promptDeliveryAbortedMessage: "Stopped", promptDeliveryShutdownMessage: "Shutdown",
    persistTerminalOverlay: () => {}, clearTerminalOverlay: () => {},
  });
  const telemetryStore = createTelemetryStore(db);
  const deps: SessionRunnerDeps = {
    getBackend: () => backend, sessionObjects, mcpStatus: new Map(), activeRunControllers: new Map(),
    runStateController, agentRegistry, eventBusRegistry, globalBus, telemetryStore,
    sessionContextStore: createSessionContextStore(db),
    isSessionBusy: (id) => runStateController.getSessionRunState(id) !== "idle",
    hasPlan: () => false, getSessionStateDir: (id) => join(home, "session-state", id),
    buildSessionConfig: () => config, awaitPendingSessionCreation: async () => undefined,
    beginSessionResume: async (id) => ({ sessionId: id, token: Symbol() }), endSessionResume: () => {},
    resumeSessionWithTimeout: (_backend, _id, resume) => resume,
    notifySessionCapacityChanged: () => {}, findLinkedTask: () => undefined, lookupGroupNotes: () => null,
    persistAndRouteAttachments: () => undefined,
    persistSessionAttachments: () => ({ routed: undefined, saved: [], imageFiles: [] }),
    resumeRuntimeSession: (backend: any, sessionId: string, config: any) => backend.resumeSession(sessionId, config),
    cacheResumedSession: async (_id, resumed: AgentSession) => resumed,
    waitForSessionToolInitialization: () => true, abandonCachedSession: async () => {},
    abortSession: async () => { await session.abort(); return true; },
    markCachedSessionForEviction: () => {}, deferMcpStatusSessionEviction: () => {}, flushPendingSessionEviction: () => {},
    getPendingUserInputCount: () => 0, getPendingInteractionCount: () => 0, autoAnswerOverdueInteractions: async () => {},
    answerQuestionUnshown: () => undefined, answerUnshowableQuestion: () => undefined, recordPendingInteractionEvent: () => {},
    recordSessionAttention: () => {}, maybeAutoNameSession: () => {},
  };
  const runner = new SessionRunner(deps);
  const cleanup = registerTestAppCleanup(async () => {
    runner.cancelProviderRetry(sessionId);
    deps.activeRunControllers.get(sessionId)?.completeAborted("");
    await runner.waitForWatchdogIdle(sessionId);
    runner.detachSession(sessionId, session);
    agentRegistry.dispose();
    await session.abort();
    await session.release();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  signal.throwIfAborted();
  return { runner, session, sessionId, runStateController, bus, requests, telemetryStore, cleanup, home, db, cutStream: () => cutStream() };
}

describe("native provider retry", () => {
  it("switches inside a CLI turn and renews the UTC horizon at the next step, without another send", async ({ signal }) => {
    const f = await fixture(signal, () => 200, true, 3);
    try {
      const anchor = Date.now();
      const hours = 3_600_000;
      const next = f.runner.nextPersistentContext.bind(f.runner);
      const contexts: string[] = [];
      vi.spyOn(f.runner, "nextPersistentContext").mockImplementation((id, toolId) => {
        if (!toolId) return next(id);
        const offset = [0, 12 * hours - 1, 12 * hours][f.requests.length - 1];
        const clock = vi.spyOn(Date, "now").mockReturnValue(anchor + offset);
        try {
          const value = next(id, toolId);
          if (value) contexts.push(value);
          return value;
        } finally { clock.mockRestore(); }
      });
      const started = new Promise<void>(resolve => f.session.on(event => {
        if (event.type === "assistant.turn_start") resolve();
      }));
      const run = f.runner.startWorkRun(f.sessionId, "Review the fixture.", undefined, { mode: "autopilot" });
      await Promise.all([run.promptDelivery, started]);
      await f.runner.applyCustomAutopilot(f.sessionId, f.bus.getSnapshot().runId, { kind: "persistent" });
      await f.runner.steerSession(f.sessionId, "Also check the examples.");
      expect(f.bus.getRunMode()).toEqual({ kind: "persistent" });
      await run.completion;
      expect(f.bus.getTerminalState().terminalType).toBe("done");
      expect(contexts).toHaveLength(2);
      expect(f.requests).toHaveLength(4);
      expect(f.requests[1].body).toContain(new Date(anchor + 24 * hours).toISOString());
      expect(f.requests[3].body).toContain(new Date(anchor + 36 * hours).toISOString());
    } finally {
      await f.cleanup();
    }
  });

  it("scopes Persistent to one native request and keeps the visible prompt intact", async ({ signal }) => {
    const f = await fixture(signal, () => 200, true);
    try {
      const events: Array<{ type: string; data?: unknown }> = [];
      f.session.on((event) => events.push(event));
      await f.runner.startWorkRun(f.sessionId, "Verify the fixture.", undefined, {
        mode: { kind: "persistent" },
      }).completion;
      expect(f.bus.getTerminalState().terminalType).toBe("done");
      expect(f.bus.getSnapshot().customAutopilot).toBeUndefined();
      await vi.waitFor(() => {
        expect(events.some((e) => e.type === "session.autopilot_stopped")).toBe(true);
        expect(f.runStateController.getSessionRunState(f.sessionId)).toBe("idle");
      });
      await f.runner.startWorkRun(f.sessionId, "Next request.").completion;
      const prompts = events.filter((e) => e.type === "user.message");
      expect(prompts).toHaveLength(2);
      expect(prompts[0].data).toMatchObject({
        transformedContent: expect.stringContaining("<bridge_persistent>"), content: "Verify the fixture.",
      });
      const first = prompts[0].data;
      expect(isRecord(first) && first.messageId).toEqual(expect.any(String));
      expect(events.find((e) => e.type === "session.autopilot_stopped")?.data).toMatchObject({
        reason: "task_complete", requestId: isRecord(first) && first.messageId,
      });
      expect(prompts[1].data).toMatchObject({ content: "Next request." });
      expect(f.requests[0].body).toContain("<bridge_persistent>");
      expect(events.some((e) => e.type === "system.message")).toBe(true);
      expect(f.db.prepare(
        "SELECT json_extract(modelUsageJson, '$.inputTokens') AS inputTokens FROM session_context_events WHERE sessionId = ? AND type = 'context_snapshot' AND modelUsageJson IS NOT NULL",
      ).all(f.sessionId)).toContainEqual({ inputTokens: 123 });
    } finally {
      await f.cleanup();
    }
  });

  it("uses the CLI's credit receipts to continue a prompt once in the same Bridge run", async ({ signal }) => {
    const f = await fixture(signal, () => 200, true);
    try {
      const run = f.runner.startWorkRun(f.sessionId, "Review the fixture.", undefined, {
        mode: { kind: "custom-autopilot", minAiCredits: 2 },
      });
      await run.completion;
      expect(f.bus.getTerminalState().terminalType).toBe("done");
      expect(f.requests).toHaveLength(2);
      expect(f.requests[1].body).toContain(CUSTOM_CONTINUATION_PROMPTS[0]);
      const readEvents = async () => (await readFile(join(f.home, "session-state", f.sessionId, "events.jsonl"), "utf8"))
        .split(/\r?\n/).filter(Boolean).map((line): unknown => JSON.parse(line)).filter(isRecord);
      // The CLI flushes its log on its own schedule, after the run may have ended.
      const events = await vi.waitFor(async () => {
        const read = await readEvents();
        expect(read.filter((event) => event.type === "user.message")).toHaveLength(2);
        return read;
      });
      expect(events.filter((event) => event.type === "system.message").length).toBeGreaterThan(0);
      const prompts = events.filter((event) => event.type === "user.message");
      expect(prompts[1].data).toMatchObject({ source: CUSTOM_CONTINUATION_SOURCE, content: customContinuationPrompt(0) });
      expect(isCustomContinuationMessage(prompts[1])).toBe(true);
      expect(transformEventsToMessages(events).filter((entry) => entry.type === "continuation")).toHaveLength(1);
      expect(f.telemetryStore.querySpans({ name: "session.custom_autopilot", sessionId: f.sessionId, limit: 10 })
        .map((span) => span.metadata?.outcome)).toEqual(["continue"]);
      expect(f.db.prepare(
        "SELECT json_extract(modelUsageJson, '$.inputTokens') AS inputTokens FROM session_context_events WHERE sessionId = ? AND type = 'context_snapshot' AND modelUsageJson IS NOT NULL",
      ).all(f.sessionId)).toContainEqual({ inputTokens: 123 });
    } finally { await f.cleanup(); }
  });

  it("recovers from a real CLI terminal 400 with one hidden continuation after the cooldown", async ({ signal }) => {
    const f = await fixture(signal);
    try {
      const run = f.runner.startWorkRun(f.sessionId, "Return the fixture answer.");
      await run.completion;
      await f.runner.waitForWatchdogIdle(f.sessionId);
      expect(f.bus.getTerminalState()).toMatchObject({ terminalType: "done", finalContent: "Recovered response." });
      expect(f.requests.map((r) => r.status)).toEqual([400, 200]);
      expect(f.requests[1].at - f.requests[0].at).toBeGreaterThanOrEqual(PROVIDER_RETRY_DELAY_MS);
      expect(f.requests[1].body).toContain(PROVIDER_RETRY_PROMPT);
      const events = (await readFile(join(f.home, "session-state", f.sessionId, "events.jsonl"), "utf8"))
        .split(/\r?\n/).filter(Boolean).map((line): unknown => JSON.parse(line)).filter(isRecord);
      const prompts = events.filter((event) => event.type === "user.message").map((event) => event.data);
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toMatchObject({ source: "system", content: PROVIDER_RETRY_PROMPT });
      expect(events.filter((event) => event.type === "system.message").length).toBeGreaterThan(0);
      expect(f.db.prepare(
        "SELECT json_extract(modelUsageJson, '$.inputTokens') AS inputTokens FROM session_context_events WHERE sessionId = ? AND type = 'context_snapshot' AND modelUsageJson IS NOT NULL",
      ).all(f.sessionId)).toContainEqual({ inputTokens: 123 });
      expect(f.telemetryStore.querySpans({ name: "session.provider.error", sessionId: f.sessionId })[0]?.metadata)
        .toMatchObject({ statusCode: 400, category: "internal_server_error" });
    } finally { await f.cleanup(); }
  });

  it("recovers from a real CLI missing_finish_reason stream with one continuation and clears partial text", async ({ signal }) => {
    // The CLI retries an incomplete stream once internally before emitting session.error.
    const f = await fixture(signal, (index) => index < 2 ? "missing_finish_reason" : 200);
    let waitingSnapshotStreamingContent: string | undefined;
    const unsubscribe = f.bus.subscribe((event) => {
      if (event.type === "provider_retry" && isRecord(event.providerRetry) && event.providerRetry.phase === "waiting") {
        waitingSnapshotStreamingContent = f.bus.getSnapshot().streamingContent;
      }
    });
    try {
      const run = f.runner.startWorkRun(f.sessionId, "Return the fixture answer.");
      await run.completion;
      await f.runner.waitForWatchdogIdle(f.sessionId);
      expect(waitingSnapshotStreamingContent).toBe("");
      expect(f.bus.getTerminalState()).toMatchObject({ terminalType: "done", finalContent: "Recovered response." });
      expect(f.requests.map((r) => r.status)).toEqual(["missing_finish_reason", "missing_finish_reason", 200]);
      expect(f.requests[2].at - f.requests[1].at).toBeGreaterThanOrEqual(PROVIDER_RETRY_DELAY_MS);
      expect(f.requests[2].body).toContain(PROVIDER_RETRY_PROMPT);
      expect(f.telemetryStore.querySpans({ name: "session.provider.error", sessionId: f.sessionId })[0]?.metadata)
        .toMatchObject({ category: "incomplete_stream", incompleteStreamReason: "missing_finish_reason" });
    } finally { unsubscribe(); await f.cleanup(); }
  });

  it("replaces a cut-off reply with the runtime's retry instead of streaming after it", async ({ signal }) => {
    const f = await fixture(signal, (index) => index === 0 ? "cut_stream" : 200);
    const shown: string[] = [];
    const unsubscribe = f.bus.subscribe((event) => {
      if (event.type !== "delta") return;
      shown.push(f.bus.getSnapshot().streamingContent);
      if (shown.length === 1) f.cutStream();
    });
    try {
      await f.runner.startWorkRun(f.sessionId, "Return the fixture answer.").completion;
      expect(shown).toEqual(["Abandoned partial.", "Recovered response."]);
      expect(f.requests.map((r) => r.status)).toEqual(["cut_stream", 200]);
    } finally { unsubscribe(); await f.cleanup(); }
  });

  it("cancels the real CLI cooldown without making a second provider request", async ({ signal }) => {
    const f = await fixture(signal);
    let cancelled = false;
    const unsubscribe = f.bus.subscribe((event) => {
      if (event.type === "provider_retry" && isRecord(event.providerRetry) && event.providerRetry.phase === "waiting") {
        queueMicrotask(() => { cancelled = f.runner.cancelProviderRetry(f.sessionId); });
      }
    });
    try {
      const run = f.runner.startWorkRun(f.sessionId, "Return the fixture answer.");
      await run.completion;
      expect(cancelled).toBe(true);
      expect(f.bus.getTerminalState().terminalType).toBe("aborted");
      expect(f.requests.map((r) => r.status)).toEqual([400]);
    } finally { unsubscribe(); await f.cleanup(); }
  });
});
