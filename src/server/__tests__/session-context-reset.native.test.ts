import { CopilotClient } from "@microsoft/copilot-sdk";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTestApp } from "./test-app.js";
import { createSessionManager } from "../session-manager.js";
import { CopilotBackend } from "../agent-backend/copilot-backend.js";
import { BridgeToolsMcpServer } from "../agent-tools-mcp/server.js";
import { defineSessionBridgeTool } from "../agent-tools-mcp/adapter.js";
import { transformEventsToMessages } from "../event-transform.js";
import { readImageBudgetFromEvents } from "../image-budget.js";
import { isRecord } from "../../shared/is-record.js";
import { fixtureClientOptions, fixtureProvider } from "./copilot-fixture-options.js";
import { makeTestDir, registerTestAppCleanup } from "./helpers.js";
import { stopCopilotRuntime } from "./copilot-native-runtime.js";

const MODEL = "gpt-5-mini";
// Minimal valid 1x1 PNG so image-budget counts an attached image before context clear.
const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: unknown) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
    .join("");
}

function systemPromptOf(request: Record<string, unknown> | undefined): string {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  const system = messages.find((message: unknown) => isRecord(message) && message.role === "system");
  return isRecord(system) ? messageText(system.content) : "";
}

function userMessagesOf(request: Record<string, unknown> | undefined): string[] {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages
    .filter((message: unknown) => isRecord(message) && message.role === "user")
    .map((message: unknown) => messageText((message as Record<string, unknown>).content));
}

function allNonSystemText(request: Record<string, unknown> | undefined): string {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages
    .filter((message: unknown) => isRecord(message) && message.role !== "system")
    .map((message: unknown) => JSON.stringify((message as Record<string, unknown>).content ?? ""))
    .join("\n");
}

async function createNativeFixture(
  signal: AbortSignal,
  responder: (input: Record<string, unknown>, index: number) => {
    content?: string | null;
    tool_calls?: Array<{
      index: number;
      id: string;
      type: "function";
      function: { name: string; arguments: string };
    }>;
  },
) {
  const home = makeTestDir("context-reset-native");
  const workspace = join(home, "bridge-workspace");
  const requests: Record<string, unknown>[] = [];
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
      requests.push(input);
      const reply = responder(input, requests.length);
      const toolCalls = reply.tool_calls;
      const message = {
        role: "assistant",
        content: toolCalls ? null : (reply.content ?? "Fixture reply."),
        ...(toolCalls ? { tool_calls: toolCalls } : {}),
      };
      const finishReason = toolCalls ? "tool_calls" : "stop";
      const usage = { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280 };
      if (input.stream === true) {
        response.setHeader("Content-Type", "text/event-stream");
        response.end(`data: ${JSON.stringify({
          id: `fixture-${requests.length}`,
          object: "chat.completion.chunk",
          created: 0,
          model: input.model,
          choices: [{ index: 0, delta: message, finish_reason: finishReason }],
          usage,
        })}\n\ndata: [DONE]\n\n`);
      } else {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({
          id: `fixture-${requests.length}`,
          object: "chat.completion",
          created: 0,
          model: input.model,
          choices: [{ index: 0, message, finish_reason: finishReason }],
          usage,
        }));
      }
    });
  });

  const client = new CopilotClient(fixtureClientOptions(
    { ...process.env, COPILOT_HOME: home, BRIDGE_WORKSPACE_DIR: workspace },
    home,
  ));
  const backend = new CopilotBackend(client, { localStdioOwnership: true });
  const setup = (async () => {
    await mkdir(workspace, { recursive: true });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    await backend.start();
  })();

  const { ctx } = createTestApp({ copilotHome: home });
  ctx.runtimePaths!.workspaceDir = workspace;
  const bridgeToolsMcpServer = new BridgeToolsMcpServer(ctx);
  ctx.bridgeToolsMcpServer = bridgeToolsMcpServer;

  const manager = createSessionManager(ctx, {
    config: { sessionMcpServers: {} },
    copilotHome: home,
    runtimePaths: ctx.runtimePaths,
    createBackend: () => backend,
  });
  ctx.sessionManager = manager;

  const cleanup = registerTestAppCleanup(async () => {
    try { await setup; }
    finally {
      try { await manager.gracefulShutdown(); } catch { /* best-effort */ }
      try { await stopCopilotRuntime(backend); }
      finally {
        server.closeAllConnections();
        if (server.listening) {
          await new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
          });
        }
      }
    }
  });

  await setup;
  signal.throwIfAborted();
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback address");

  const providerConfig = fixtureProvider(
    { type: "openai", baseUrl: `http://127.0.0.1:${address.port}/v1`, wireApi: "completions" },
    MODEL,
  );
  const rawCreate = backend.createSession.bind(backend);
  const rawResume = backend.resumeSession.bind(backend);
  vi.spyOn(backend, "listModels").mockResolvedValue([]);
  vi.spyOn(backend, "createSession").mockImplementation((config) => rawCreate({
    ...config,
    model: MODEL,
    ...providerConfig,
    githubMcpToolConfig: undefined,
    mcpServers: {},
    skillDirectories: [],
  }));
  vi.spyOn(backend, "resumeSession").mockImplementation((sessionId, config) => rawResume(sessionId, {
    ...config,
    ...providerConfig,
    githubMcpToolConfig: undefined,
    mcpServers: {},
    skillDirectories: [],
  }));

  await manager.initialize();
  return { home, workspace, ctx, manager, backend, bridgeToolsMcpServer, requests, cleanup };
}

describe("native session context switch, fork-to-task, and clearContext", () => {
  it("runs isTerminal clearActiveSessionContext cleanly through SessionRunner and resets context", async ({ signal }) => {
    let triggeredReset = false;
    const fixture = await createNativeFixture(signal, (input) => {
      const users = userMessagesOf(input);
      const lastUser = users.at(-1) ?? "";
      if (!triggeredReset && lastUser.includes("TRIGGER_CONTEXT_RESET_NOW")) {
        triggeredReset = true;
        return {
          tool_calls: [{
            index: 0,
            id: "call_reset_ctx_1",
            type: "function",
            function: {
              name: "session_reset_context",
              arguments: JSON.stringify({
                nextPrompt: "SEED_AFTER_CLEAR_PROMPT",
                carryForward: "Carry forward note: phase 2 active",
              }),
            },
          }],
        };
      }
      if (lastUser.includes("SEED_AFTER_CLEAR_PROMPT")) {
        return { content: "Fresh window response complete." };
      }
      return { content: "Pre-clear turn complete." };
    });

    try {
      fixture.bridgeToolsMcpServer.registerTool(defineSessionBridgeTool<{
        nextPrompt: string;
        carryForward?: string;
      }>("session_reset_context", {
        description: "Clear conversation history and start a fresh window.",
        isTerminal: true,
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            nextPrompt: { type: "string" },
            carryForward: { type: "string" },
          },
          required: ["nextPrompt"],
        },
        handler: async (args, invocation) => {
          const res = await fixture.manager.clearActiveSessionContext(invocation.sessionId, {
            nextPrompt: args.nextPrompt,
            ...(args.carryForward ? { carryForward: args.carryForward } : {}),
          });
          return { success: true, messagesCleared: res.messagesCleared };
        },
      }));

      const cwd = join(fixture.home, "reset-repo");
      await mkdir(cwd, { recursive: true });
      const task = fixture.ctx.taskStore.createTask("Reset Task");
      fixture.ctx.taskStore.updateTask(task.id, {
        cwd,
        notes: "Keep reset state visible in fresh window.",
      });
      const created = await fixture.manager.createTaskSession(
        task.id,
        task.title,
        [],
        "Keep reset state visible in fresh window.",
        cwd,
      );
      fixture.ctx.taskStore.setSessionTask(created.sessionId, task.id);

      await fixture.manager.startWorkAndWaitForDelivery(
        created.sessionId,
        "PRE_CLEAR_SECRET_ALPHA please remember this",
        [{
          type: "blob",
          displayName: "tiny.png",
          mimeType: "image/png",
          data: TINY_PNG_BASE64,
        }],
      );
      await vi.waitFor(() => expect(fixture.manager.isSessionBusy(created.sessionId)).toBe(false));

      const eventsPath = join(fixture.home, "session-state", created.sessionId, "events.jsonl");
      const budgetBefore = await readImageBudgetFromEvents(eventsPath);
      expect(budgetBefore.state.bytes).toBeGreaterThan(0);

      const streamEvents: Array<{ type: string; [key: string]: unknown }> = [];
      const busPromise = fixture.manager.startWorkAndWaitForDelivery(
        created.sessionId,
        "TRIGGER_CONTEXT_RESET_NOW",
      );
      const bus = fixture.ctx.eventBusRegistry.getBus(created.sessionId)!;
      const unsub = bus.subscribe((event) => {
        streamEvents.push(event);
      });
      await busPromise;
      await vi.waitFor(() => expect(fixture.manager.isSessionBusy(created.sessionId)).toBe(false));
      unsub();

      // Single completion for the entire clearContext + seed turn run.
      const doneEvents = streamEvents.filter((event) => event.type === "done");
      expect(doneEvents).toHaveLength(1);
      expect(streamEvents.some((event) => event.type === "context_boundary" && event.kind === "cleared")).toBe(true);
      expect(bus.getSnapshot().liveContextBoundaries).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "cleared" }),
      ]));

      const seedRequest = fixture.requests.find((request) =>
        userMessagesOf(request).some((text) => text.includes("SEED_AFTER_CLEAR_PROMPT")),
      );
      expect(seedRequest).toBeDefined();
      expect(allNonSystemText(seedRequest)).not.toContain("PRE_CLEAR_SECRET_ALPHA");
      const seedUserText = userMessagesOf(seedRequest).join("\n");
      expect(seedUserText).toContain("<bridge_context>");
      expect(seedUserText).toContain("Keep reset state visible in fresh window.");
      expect(seedUserText).toContain("<context_handoff>");
      expect(seedUserText).toContain("Carry forward note: phase 2 active");
      expect(seedUserText).toContain("SEED_AFTER_CLEAR_PROMPT");

      // Full scrollback stays in events.jsonl and transformEvents renders context_boundary.
      const rawEvents = (await readFile(eventsPath, "utf8"))
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(rawEvents.some((event) => event.type === "session.context_cleared")).toBe(true);
      const transformed = transformEventsToMessages(rawEvents, created.sessionId);
      expect(transformed.some((entry) =>
        entry.type === "message" && entry.content?.includes("PRE_CLEAR_SECRET_ALPHA"),
      )).toBe(true);
      expect(transformed.some((entry) =>
        entry.type === "context_boundary" && entry.contextBoundary?.kind === "cleared",
      )).toBe(true);
      expect(transformed.some((entry) =>
        entry.type === "message" && entry.content?.includes("Fresh window response complete."),
      )).toBe(true);

      // Image budget resets to zero and context store records the clear event.
      const budgetAfter = await readImageBudgetFromEvents(eventsPath);
      expect(budgetAfter.state.bytes).toBe(0);
      const contextEvents = fixture.ctx.sessionContextStore!.getSessionContext(created.sessionId).events;
      expect(contextEvents.some((event) => event.type === "context_cleared")).toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it("atomically switches task context via setSessionContext and applies Task B on the very next turn", async ({ signal }) => {
    const fixture = await createNativeFixture(signal, () => ({ content: "Context reply." }));
    try {
      const cwdA = join(fixture.home, "repo-alpha");
      const cwdB = join(fixture.home, "repo-beta");
      await mkdir(cwdA, { recursive: true });
      await mkdir(cwdB, { recursive: true });

      const taskA = fixture.ctx.taskStore.createTask("Task Alpha");
      fixture.ctx.taskStore.updateTask(taskA.id, {
        cwd: cwdA,
        instructions: "RULE_ALPHA_ONLY",
        notes: "Notes for Task Alpha",
      });
      const taskB = fixture.ctx.taskStore.createTask("Task Beta");
      fixture.ctx.taskStore.updateTask(taskB.id, {
        cwd: cwdB,
        instructions: "RULE_BETA_ONLY",
        notes: "Notes for Task Beta",
      });

      const created = await fixture.manager.createTaskSession(
        taskA.id,
        taskA.title,
        [],
        "Notes for Task Alpha",
        cwdA,
      );
      fixture.ctx.taskStore.setSessionTask(created.sessionId, taskA.id);

      await fixture.manager.startWorkAndWaitForDelivery(created.sessionId, "First turn on Task Alpha");
      await vi.waitFor(() => expect(fixture.manager.isSessionBusy(created.sessionId)).toBe(false));
      const firstRequest = fixture.requests.at(-1);
      expect(systemPromptOf(firstRequest)).toContain("RULE_ALPHA_ONLY");
      expect(systemPromptOf(firstRequest)).toContain(cwdA);
      expect(userMessagesOf(firstRequest).join("\n")).toContain("Notes for Task Alpha");

      const switched = await fixture.manager.setSessionContext(created.sessionId, { taskId: taskB.id });
      expect(switched).toEqual({
        sessionId: created.sessionId,
        taskId: taskB.id,
        taskTitle: "Task Beta",
        cwd: cwdB,
        promotedFromHelm: false,
        deferredReload: false,
      });
      expect(fixture.manager.isSessionWarm(created.sessionId)).toBe(false);

      // Send the next turn immediately: it must load Task B's prompt, cwd and notes.
      await fixture.manager.startWorkAndWaitForDelivery(created.sessionId, "Immediate turn on Task Beta");
      await vi.waitFor(() => expect(fixture.manager.isSessionBusy(created.sessionId)).toBe(false));
      const secondRequest = fixture.requests.at(-1);
      expect(systemPromptOf(secondRequest)).toContain("RULE_BETA_ONLY");
      expect(systemPromptOf(secondRequest)).not.toContain("RULE_ALPHA_ONLY");
      expect(systemPromptOf(secondRequest)).toContain(cwdB);
      expect(systemPromptOf(secondRequest)).not.toContain(cwdA);
      const secondUser = userMessagesOf(secondRequest).at(-1) ?? "";
      expect(secondUser).toContain("<bridge_context>");
      expect(secondUser).toContain("Notes for Task Beta");
      expect(secondUser).not.toContain("Notes for Task Alpha");
    } finally {
      await fixture.cleanup();
    }
  });

  it("loads an unloaded source session before forkSession with targetTaskId without wiping source history", async ({ signal }) => {
    const fixture = await createNativeFixture(signal, () => ({ content: "Fork fixture reply." }));
    try {
      const cwdA = join(fixture.home, "fork-source-repo");
      const cwdB = join(fixture.home, "fork-target-repo");
      await mkdir(cwdA, { recursive: true });
      await mkdir(cwdB, { recursive: true });

      const taskA = fixture.ctx.taskStore.createTask("Source Task");
      fixture.ctx.taskStore.updateTask(taskA.id, {
        cwd: cwdA,
        instructions: "SOURCE_RULE_ALPHA",
        notes: "Source task notes",
      });
      const taskB = fixture.ctx.taskStore.createTask("Target Task");
      fixture.ctx.taskStore.updateTask(taskB.id, {
        cwd: cwdB,
        instructions: "TARGET_RULE_BETA",
        notes: "Target task notes",
      });

      const source = await fixture.manager.createTaskSession(
        taskA.id,
        taskA.title,
        [],
        "Source task notes",
        cwdA,
      );
      fixture.ctx.taskStore.setSessionTask(source.sessionId, taskA.id);

      await fixture.manager.startWorkAndWaitForDelivery(source.sessionId, "SOURCE_HISTORY_MARKER_1");
      await vi.waitFor(() => expect(fixture.manager.isSessionBusy(source.sessionId)).toBe(false));

      // Evict the source session so forkSession must load it before invoking backend.forkSession.
      await fixture.manager.evictAllCachedSessions();
      expect(fixture.manager.isSessionWarm(source.sessionId)).toBe(false);

      const sourceEventsPath = join(fixture.home, "session-state", source.sessionId, "events.jsonl");
      const sourceBefore = await readFile(sourceEventsPath, "utf8");
      expect(sourceBefore).toContain("SOURCE_HISTORY_MARKER_1");

      const forked = await fixture.manager.forkSession(source.sessionId, {
        targetTaskId: taskB.id,
        pinInMultiview: true,
      });

      const sourceAfter = await readFile(sourceEventsPath, "utf8");
      expect(sourceAfter).toContain("SOURCE_HISTORY_MARKER_1");
      expect(fixture.ctx.taskStore.listTaskLinksBySession([forked.sessionId]).get(forked.sessionId)?.map((link) => link.id))
        .toEqual([taskB.id]);
      expect(fixture.ctx.helmStore!.listPins()).toContain(forked.sessionId);
      expect(fixture.manager.getEffectiveSessionCwd(forked.sessionId)).toBe(cwdB);

      await fixture.manager.startWorkAndWaitForDelivery(forked.sessionId, "TURN_ON_FORKED_TARGET");
      await vi.waitFor(() => expect(fixture.manager.isSessionBusy(forked.sessionId)).toBe(false));
      const forkRequest = fixture.requests.at(-1);
      expect(systemPromptOf(forkRequest)).toContain("TARGET_RULE_BETA");
      expect(systemPromptOf(forkRequest)).not.toContain("SOURCE_RULE_ALPHA");
      expect(systemPromptOf(forkRequest)).toContain(cwdB);
      expect(systemPromptOf(forkRequest)).not.toContain(cwdA);
      expect(allNonSystemText(forkRequest)).toContain("SOURCE_HISTORY_MARKER_1");
      expect(userMessagesOf(forkRequest).at(-1)).toContain("Target task notes");
    } finally {
      await fixture.cleanup();
    }
  });
});
