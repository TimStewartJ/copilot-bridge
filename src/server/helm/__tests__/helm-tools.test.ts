import { createTestApp } from "../../__tests__/test-app.js";
import { createTaskToolDefinitions } from "../../tools/task-tools.js";
import { createActionToolDefinitions } from "../../tools/action-tools.js";
import { createNativeBridgeTools } from "../../bridge-native-tools.js";
import { HelmThinker } from "../thinker/thinker.js";
import { createHelmThinkerStore } from "../thinker/store.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AppContext } from "../../app-context.js";
import { createSearchIndex } from "../../search-index.js";
import { createSessionMetaStore } from "../../session-meta-store.js";
import { createSessionTitlesStore } from "../../session-titles.js";
import { createTaskStore } from "../../task-store.js";
import { createTaskStartersStore } from "../../task-starters-store.js";
import { createTestBus, makeTestDir, setupTestDb } from "../../__tests__/helpers.js";
import {
  boundToolResult,
  countBridgeSessions,
  createHelmToolDefinitions,
  createReadSessionTool,
  describeProgress,
  isHelmBridgeToolName,
  resolveSession,
  type HelmBridgeFacade,
  type HelmSessionSummary,
  type HelmToolRuntime,
} from "../helm-tools.js";

const now = Date.parse("2026-09-17T06:00:00.000Z");

function session(overrides: Partial<HelmSessionSummary>): HelmSessionSummary {
  return {
    sessionId: "00000000-0000-4000-8000-000000000000",
    title: "Untitled",
    runState: "idle",
    needsUserInput: false,
    unread: false,
    archived: false,
    linkedTaskIds: [],
    ...overrides,
  };
}

const sessions: HelmSessionSummary[] = [
  session({ sessionId: "aaaaaaaa-1111-4000-8000-000000000001", title: "Tellus worldgen transition fix", unread: true, lastActivityAt: "2026-09-17T05:57:00.000Z", linkedTaskIds: ["task-1"] }),
  session({ sessionId: "bbbbbbbb-2222-4000-8000-000000000002", title: "Focus protection preview", runState: "busy", intentText: "Running tests" }),
  session({ sessionId: "cccccccc-3333-4000-8000-000000000003", title: "Deploy check", needsUserInput: true }),
  session({ sessionId: "dddddddd-4444-4000-8000-000000000004", title: "Old archived chat", archived: true, unread: true, triggeredBy: "schedule", scheduleName: "docs-maintenance" }),
];

function createContext() {
  const submitUserInputResponse = vi.fn(async () => ({ requestId: "req-1", answer: "Yes, deploy", wasFreeform: false, timestamp: "" }));
  const ctx = {
    taskStore: {
      getTask: (id: string) => (id === "task-1" ? { id: "task-1", title: "Tellus Expeditions" } : undefined),
      listTasks: () => [{ id: "task-1", title: "Tellus Expeditions", status: "active", muted: false, priority: 1, updatedAt: "2026-09-16T00:00:00.000Z", nextAction: "Review biome blend" }],
    },
    eventBusRegistry: {
      getBus: (id: string) => (id === "cccccccc-3333-4000-8000-000000000003"
        ? {
          getPendingInteractionIndex: () => ({
            pendingUserInputs: [{ requestId: "req-1", question: "Deploy now?", choices: ["Yes, deploy", "Not yet"], allowFreeform: false }],
            pendingElicitations: [],
          }),
          getLastAssistantSegment: () => undefined,
        }
        : undefined),
    },
    sessionManager: {
      submitUserInputResponse,
      getPendingUserInputCount: vi.fn(() => 0),
      readMessagesFromDisk: vi.fn(async () => ({
        messages: [
          { type: "message", role: "user", content: "Fix the transition bands" },
          { type: "message", role: "assistant", content: "Fixed the quantization bug and added tests." },
        ],
        total: 2,
      })),
      abortSession: vi.fn(async () => true),
      listModels: vi.fn(async () => []),
    },
    settingsStore: { getSettings: () => ({ model: "claude-opus-5" }) },
  } as unknown as AppContext;
  return { ctx, submitUserInputResponse };
}

function createFacade(): HelmBridgeFacade & { sent: Array<[string, string]>; marked: string[][] } {
  const sent: Array<[string, string]> = [];
  const marked: string[][] = [];
  return {
    sent,
    marked,
    listSessions: async (options) => (options?.includeArchived ? sessions : sessions.filter((entry) => !entry.archived)),
    listArchiveCandidateIds: async () => new Set(sessions.map((entry) => entry.sessionId)),
    markRead: (ids) => marked.push(ids),
    sendMessage: async (sessionId, prompt) => {
      sent.push([sessionId, prompt]);
      return "started";
    },
    createSession: async () => ({ sessionId: "eeeeeeee-5555-4000-8000-000000000005" }),
  };
}

const HELM_SESSION_ID = "99999999-9999-4000-8000-000000000009";

function createRuntime() {
  const runtime = { watchSession: vi.fn() } satisfies HelmToolRuntime;
  return { runtime };
}

function tool(ctx: AppContext, facade: HelmBridgeFacade, name: string, runtime: HelmToolRuntime = createRuntime().runtime) {
  const definition = createHelmToolDefinitions(ctx, facade, runtime).find((candidate) => candidate.name === name);
  if (!definition) throw new Error(`missing tool ${name}`);
  return { run: (args: Record<string, unknown>) => definition.handler(args, { sessionId: HELM_SESSION_ID }) as Promise<any>, runtime };
}

describe("resolveSession", () => {
  it("matches ids, refs, links, and spoken titles", () => {
    expect(resolveSession(sessions, "aaaaaaaa").ok).toBe(true);
    const byLink = resolveSession(sessions, "bridge://session/bbbbbbbb");
    expect(byLink.ok && byLink.session.title).toBe("Focus protection preview");
    const byTitle = resolveSession(sessions, "the tellus session");
    expect(byTitle.ok && byTitle.session.title).toBe("Tellus worldgen transition fix");
    expect(resolveSession(sessions, "deploy").ok).toBe(true);
    expect(resolveSession(sessions, "banana").ok).toBe(false);
  });

  it("reports ambiguity with candidates", () => {
    const ambiguous = resolveSession([
      session({ sessionId: "11111111-0000-4000-8000-000000000000", title: "Voice mode plan" }),
      session({ sessionId: "22222222-0000-4000-8000-000000000000", title: "Voice mode build" }),
    ], "voice mode");
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) expect(ambiguous.candidates).toHaveLength(2);
  });
});

describe("Helm tools", () => {
  it.each(["schedule", "event"] as const)("scopes inherited task tools in a %s look and stops writes on downgrade", async trigger => {
    const { ctx, db } = createTestApp({ isStaging: true });
    const definitions = [...createTaskToolDefinitions(ctx), ...createActionToolDefinitions(ctx)];
    ctx.bridgeToolsMcpServer = { getToolDefinitions: () => definitions } as AppContext["bridgeToolsMcpServer"];
    const store = ctx.helmThinkerStore = createHelmThinkerStore(db);
    ctx.taskStartersStore = createTaskStartersStore(db);
    const thinker = new HelmThinker({ ctx, store, facade: createFacade(), runtime: createRuntime().runtime, readSessions: async () => [], emitReadStateChanged() {} });
    const taskId = ctx.taskStore.createTask("Release").id;
    const nextTouchAt = "2030-01-02T00:00:00.000Z";
    ctx.taskStore.updateTask(taskId, { nextTouchAt, waitingOn: "Build and review", notes: "Build pending. Keep review.", instructions: "Do not release" });
    const item = ctx.checklistStore.createChecklistItem(taskId, "Check build", "2030-01-01");
    const start = vi.spyOn(ctx.sessionManager, "startWork");
    const { sessionId } = await thinker.think({ trigger });
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    const profile = () => thinker.getSessionProfile().apply({ tools: createNativeBridgeTools(definitions) }).tools;
    const tools = profile();
    const call = (name: string, args: Record<string, unknown>) => tools.find(t => t.name === name)!.handler!(args, { sessionId, toolName: name, toolCallId: crypto.randomUUID(), arguments: args });
    const change = { taskId, waitingOn: "Review", nextAction: "Prepare release notes", followUp: { mode: "keep" } };
    try {
      await call("task_get_info", { taskId });
      ctx.checklistStore.updateChecklistItem(item.id, { text: "Verify build" });
      await call("task_update_momentum", change);
      expect(ctx.taskStore.getTask(taskId)?.waitingOn).toBe("Build and review");
      await call("task_get_info", { taskId });
      await call("task_update", { taskId, instructions: "Release now" });
      await call("task_update_momentum", { ...change, deferred: true });
      await call("task_update_momentum", { ...change, followUp: { mode: "clear" } });
      await call("action_update", { actionId: item.id, done: true, deadline: null });
      await call("task_update", { taskId, notesEdit: { old_str: "Build pending", new_str: "Build passed" } });
      await call("task_update_momentum", change);
      await call("action_update", { actionId: item.id, done: true });
      const add = { taskId, text: "Prepare release notes", key: "release-notes" };
      await call("action_add", add);
      await call("action_add", add);
      store.updateSettings({ autonomy: "propose" });
      const names = profile().map(t => t.name);
      for (const name of ["task_update", "task_update_momentum", "action_update", "action_add", "action_remove"]) expect(names).not.toContain(name);
      await call("task_update_momentum", { ...change, waitingOn: null });
      expect(ctx.taskStore.getTask(taskId)).toMatchObject({ instructions: "Do not release", deferred: false, nextTouchAt, nextAction: add.text, waitingOn: "Review", notes: "Build passed. Keep review." });
      expect(ctx.checklistStore.listChecklistItems(taskId)).toMatchObject([{ id: item.id, done: true, deadline: "2030-01-01" }, { text: add.text, done: false }]);
      const spans = ctx.telemetryStore!.querySpans({ name: "task.edit", source: "server", sessionId });
      expect(spans.map(span => span.metadata)).toEqual([
        { actor: "helm", taskId, operation: "action.add", itemId: ctx.checklistStore.listChecklistItems(taskId)[1].id },
        { actor: "helm", taskId, operation: "action.update", itemId: item.id, fields: ["done"] },
        { actor: "helm", taskId, operation: "task.update", fields: ["nextAction", "waitingOn"] },
        { actor: "helm", taskId, operation: "task.update", fields: ["notes"] },
      ]);
    } finally {
      await call("helm_publish", trigger === "event" ? { mode: "quiet" } : {
        summary: "Ready for review", items: [], starters: [{ bridge: "local", taskId, chats: [{ label: "Review", prompt: "Review this build" }] }],
      });
      ctx.globalBus.emit({ type: "session:idle", sessionId });
      await vi.waitFor(() => expect(thinker.getRunning()).toBeNull());
      await thinker.dispose();
    }
    if (trigger === "schedule") {
      expect(ctx.telemetryStore!.querySpans({ name: "task.edit", sessionId })[0].metadata)
        .toEqual({ actor: "helm", operation: "starters.replace", taskId });
    }
  });

  it("summarizes attention and links to the most recently active tasks", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    try {
      const { ctx } = createContext();
      const task = (id: string, title: string, updatedAt: string, extra: Record<string, unknown> = {}) =>
        ({ id, title, status: "active", muted: false, priority: 0, updatedAt, ...extra });
      (ctx.taskStore as { listTasks(): unknown }).listTasks = () => [
        task("task-2", "Circles Journaling App", "2026-09-17T05:00:00.000Z"),
        // Its own last edit is the oldest, but its session replied three minutes ago.
        task("task-1", "Tellus Expeditions", "2026-09-16T00:00:00.000Z", { nextAction: "Review biome blend" }),
        task("task-3", "Muted task", "2026-09-17T05:59:00.000Z", { muted: true }),
        task("task-4", "Archived task", "2026-09-17T05:59:30.000Z", { status: "archived" }),
        ...Array.from({ length: 8 }, (_, index) => task(`old-${index}`, `Older task ${index}`, `2026-09-0${index + 1}T00:00:00.000Z`)),
      ];
      (ctx.taskStore as { listMomentumSignals(): unknown }).listMomentumSignals = () => new Map([
        ["task-1", { nextActionSet: { at: "2026-09-12T00:00:00.000Z", source: "agent", sessionId: "aaaaaaaa-1111-4000-8000-000000000001" } }],
      ]);
      const result = await tool(ctx, createFacade(), "bridge_overview").run({});
      expect(result.counts).toEqual({ waitingOnYou: 1, running: 1, unread: 1, activeTasks: 10 });
      expect(result.waitingOnYou[0]).toMatchObject({ title: "Deploy check", questions: ["Deploy now?"], link: "bridge://session/cccccccc-3333-4000-8000-000000000003" });
      expect(result.unreadReplies[0]).toMatchObject({ title: "Tellus worldgen transition fix", task: "Tellus Expeditions", taskLink: "bridge://task/task-1" });
      expect(result.activeTasks[0]).toMatchObject({
        nextAction: "Review biome blend", link: "bridge://task/task-1",
        nextActionSet: "set 5d ago by session aaaaaaaa-1111-4000-8000-000000000001",
      });
      expect(result.activeTasks.slice(0, 3).map((entry: any) => [entry.title, entry.lastActivity])).toEqual([
        ["Tellus Expeditions", "3m ago"],
        ["Circles Journaling App", "1h ago"],
        ["Older task 7", "9d ago"],
      ]);
      // Eight listed; the count gives the real total so a partial list is not taken for all.
      expect(result.activeTasks).toHaveLength(8);

    } finally {
      vi.useRealTimers();
    }
  });

  it("lists archived sessions only when asked", async () => {
    const { ctx } = createContext();
    const recent = await tool(ctx, createFacade(), "list_sessions").run({});
    expect(recent.sessions.map((entry: any) => entry.title)).not.toContain("Old archived chat");
    const archived = await tool(ctx, createFacade(), "list_sessions").run({ filter: "archived" });
    expect(archived.sessions).toEqual([expect.objectContaining({
      title: "Old archived chat", archived: true, startedBy: 'trigger "docs-maintenance"',
    })]);
  });

  it("reads a reply without marking it read, and marks it when Helm tells the user", async () => {
    const { ctx } = createContext();
    const facade = createFacade();
    const unread = await tool(ctx, facade, "list_sessions").run({ filter: "unread" });
    expect(unread.sessions.map((entry: { ref: string }) => entry.ref)).toEqual(["aaaaaaaa"]);
    await tool(ctx, facade, "read_session").run({ session: "tellus" });
    for (const target of [{ session: "tellus" }, { task: "task-1" }]) {
      expect(await tool(ctx, facade, "read_session").run({ ...target, markRead: true })).toMatchObject({ resultType: "failure" });
    }
    expect(facade.marked).toEqual([]);
    const result = await tool(ctx, facade, "read_session").run({ session: unread.sessions[0].ref, history: 5, markRead: true });
    expect(result.latestReply).toBe("Fixed the quantization bug and added tests.");
    expect(result.recentMessages).toEqual([
      { role: "user", content: "Fix the transition bands" },
      { role: "assistant", content: "Fixed the quantization bug and added tests." },
    ]);
    expect(facade.marked).toEqual([["aaaaaaaa-1111-4000-8000-000000000001"]]);
  });

  it("reads the calling chat's history only in the worker chats' read_session", async () => {
    const { ctx } = createContext();
    const workerChat = "aaaaaaaa-1111-4000-8000-000000000001";
    const worker = createReadSessionTool(ctx, { getFacade: () => createFacade(), defaultToCaller: true });
    const result = await worker.handler({ limit: 1 }, { sessionId: workerChat }) as any;
    expect(result).toMatchObject({ title: "Tellus worldgen transition fix", latestReply: "Fixed the quantization bug and added tests." });
    expect(result.items).toEqual([expect.objectContaining({ role: "assistant", content: "Fixed the quantization bug and added tests." })]);
    expect(await tool(ctx, createFacade(), "read_session").run({ limit: 1 })).toMatchObject({ resultType: "failure" });
    expect(await createReadSessionTool(ctx, { getFacade: () => undefined, defaultToCaller: true })
      .handler({}, { sessionId: workerChat })).toMatchObject({ resultType: "failure" });
  });

  it("finds a task by what it is about, and retries with any word when every word misses", async () => {
    const { ctx } = createContext();
    const search = vi.fn(async (request: { anyWord?: boolean }) => (request.anyWord
      ? {
        tasks: { items: [{ taskId: "task-1", title: "Helm Task Stats and Talk", snippet: "the standalone iPhone app", archived: false }], total: 1 },
        chats: { items: [{ sessionId: "aaaaaaaa-1111-4000-8000-000000000001", title: "Access Apple Watch Health Data", taskTitle: "Helm Task Stats and Talk", archived: false, matchCount: 3, matches: [{ sourceEventId: "e", role: "user" as const, snippet: "Apple integration" }] }], total: 1 },
        docs: { items: [], total: 0 },
        coverage: { state: "ready" as const, indexedSessions: 1, totalSessions: 1, errors: [] },
      }
      : {
        tasks: { items: [], total: 0 }, chats: { items: [], total: 0 }, docs: { items: [], total: 0 },
        coverage: { state: "ready" as const, indexedSessions: 1, totalSessions: 1, errors: [] },
      }));
    (ctx as { searchIndex?: unknown }).searchIndex = { search };
    const result = await tool(ctx, createFacade(), "find").run({ query: "standalone copilot app apple integration" });
    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.calls[0]![0]).toMatchObject({ q: "standalone copilot app apple integration", scope: "global", kind: "all", refreshOnly: true });
    expect(result.matchedAnyWord).toBe(true);
    expect(result.tasks[0]).toMatchObject({ title: "Helm Task Stats and Talk", link: "bridge://task/task-1", matched: "the standalone iPhone app" });
    expect(result.sessions[0]).toMatchObject({ ref: "aaaaaaaa", task: "Helm Task Stats and Talk", matched: "Apple integration", matchCount: 3 });
  });

  it("find drops filler words before retrying, so \"car related task\" searches for car", async () => {
    const { ctx } = createContext();
    const empty = { items: [], total: 0 };
    const search = vi.fn(async (_request: { q: string; anyWord?: boolean }) => ({
      tasks: empty, chats: empty, docs: empty, coverage: { state: "ready" as const, indexedSessions: 1, totalSessions: 1, errors: [] },
    }));
    (ctx as { searchIndex?: unknown }).searchIndex = { search };
    await tool(ctx, createFacade(), "find").run({ query: "the car related task" });
    expect(search.mock.calls.map(([request]) => [request.q, request.anyWord ?? false])).toEqual([["the car related task", false], ["car", false]]);
  });

  it("reads a task's most recent session in one step", async () => {
    const { ctx } = createContext();
    const search = vi.fn(async () => ({
      tasks: { items: [{ taskId: "task-1", title: "Tellus Expeditions", snippet: "", archived: false }], total: 1 },
      chats: { items: [], total: 0 }, docs: { items: [], total: 0 },
      coverage: { state: "ready" as const, indexedSessions: 1, totalSessions: 1, errors: [] },
    }));
    (ctx as { searchIndex?: unknown }).searchIndex = { search };
    const result = await tool(ctx, createFacade(), "read_session").run({ task: "the tellus task" });
    expect(search.mock.calls[0]).toEqual([expect.objectContaining({ q: "tellus", kind: "task" })]);
    expect(result).toMatchObject({ task: "Tellus Expeditions", taskLink: "bridge://task/task-1", title: "Tellus worldgen transition fix", latestReply: "Fixed the quantization bug and added tests." });
    expect((await tool(ctx, createFacade(), "read_session").run({ task: "task-1" })).title).toBe("Tellus worldgen transition fix");
  });

  it("find fails clearly when this Bridge has no search index", async () => {
    const { ctx } = createContext();
    const result = await tool(ctx, createFacade(), "find").run({ query: "tellus" });
    expect(result).toMatchObject({ resultType: "failure" });
  });

  it("says what a busy session has been doing, not just that it has not replied yet", () => {
    const progress = describeProgress([
      { type: "message", role: "user", content: "Compare Sonnet 5 and GPT 5.5", timestamp: new Date(now - 4 * 60_000).toISOString() },
      { type: "reasoning", content: "**Comparing pricing pages** I should read both" },
      { type: "tool", toolCall: { name: "web_search", startedAt: "a", completedAt: "b" } },
      { type: "tool", toolCall: { name: "web_fetch", startedAt: "c" } },
    ], now);
    expect(progress).toEqual({ workingFor: "4m", stepsSoFar: 2, recentSteps: ["web_search", "web_fetch (running)"], thinkingAbout: "Comparing pricing pages" });
  });

  it("sends to a session and watches it", async () => {
    const { ctx } = createContext();
    const facade = createFacade();
    const { run, runtime } = tool(ctx, facade, "send_to_session");
    const list = facade.listSessions;
    facade.listSessions = async (options) => [...await list(options), session({
      sessionId: "bbbbbbbb-9999-4000-8000-000000000006", title: "Release checklist", archived: true,
    })];
    for (const reference of ["the lease chat", "bbbbbbbb"]) {
      expect(await run({ session: reference, message: "Must not be delivered" })).toMatchObject({ resultType: "failure" });
    }
    const result = await run({ session: "bridge://session/bbbbbbbb-2222-4000-8000-000000000002", message: "Also run the client tests" });
    expect(result).toMatchObject({ success: true, session: "Focus protection preview", link: "bridge://session/bbbbbbbb-2222-4000-8000-000000000002" });
    expect(facade.sent).toEqual([["bbbbbbbb-2222-4000-8000-000000000002", "Also run the client tests"]]);
    expect(runtime.watchSession).toHaveBeenCalledWith(HELM_SESSION_ID, "bbbbbbbb-2222-4000-8000-000000000002");
  });

  it("says when a send set a waiting question aside, and when the session is still behind one", async () => {
    const { ctx } = createContext();
    const facade = createFacade();
    let waiting = 1;
    vi.mocked(ctx.sessionManager.getPendingUserInputCount).mockImplementation(() => waiting);
    facade.sendMessage = async () => { waiting = 0; return "steered"; };
    const { run } = tool(ctx, facade, "send_to_session");
    expect(await run({ session: "bbbbbbbb", message: "Use the corrected draft" }))
      .toMatchObject({ success: true, delivery: "steered", setAsideQuestion: true });
    facade.sendMessage = async () => "steered";
    waiting = 1;
    expect(await run({ session: "bbbbbbbb", message: "Use the corrected draft" }))
      .toMatchObject({ success: true, delivery: "queued_behind_question" });
  });

  it("starts a session with a prompt", async () => {
    const { ctx } = createContext();
    const facade = createFacade();
    const result = await tool(ctx, facade, "start_session").run({ prompt: "Investigate the flaky test", taskId: "task-1", model: "claude-opus-5" });
    expect(result).toMatchObject({ success: true, ref: "eeeeeeee", link: "bridge://session/eeeeeeee-5555-4000-8000-000000000005", task: "Tellus Expeditions", model: "claude-opus-5" });
    expect(facade.sent[0]).toEqual(["eeeeeeee-5555-4000-8000-000000000005", "Investigate the flaky test"]);
    const missingTask = await tool(ctx, facade, "start_session").run({ prompt: "x", taskId: "nope" });
    expect(missingTask.resultType).toBe("failure");
  });

  it("starts a session only once the caller chose a task or explicitly none, and otherwise suggests live tasks", async () => {
    const { ctx } = createContext();
    const tasks: Record<string, { id: string; title: string; status: string; deferred?: boolean }> = {
      "task-1": { id: "task-1", title: "Tellus Expeditions", status: "active" },
      "task-old": { id: "task-old", title: "Tellus prototype", status: "archived" },
      "task-garden": { id: "task-garden", title: "Garden", status: "active", deferred: true },
    };
    const search = vi.fn(async () => ({
      tasks: { total: 3, items: [{ taskId: "task-old" }, { taskId: "task-1" }, { taskId: "task-garden" }] },
      chats: { total: 0, items: [] },
      docs: { total: 0, items: [] },
      coverage: { state: "ready" },
    }));
    Object.assign(ctx, { taskStore: { getTask: (id: string) => tasks[id] }, searchIndex: { search } });
    const facade = createFacade();
    const start = (args: Record<string, unknown>) => tool(ctx, facade, "start_session").run({ prompt: "Fix the Tellus biome blend", ...args });

    expect(await start({})).toEqual({
      started: false,
      message: expect.stringContaining("No session was started"),
      candidates: [
        { taskId: "task-1", title: "Tellus Expeditions", link: "bridge://task/task-1" },
        { taskId: "task-garden", title: "Garden", link: "bridge://task/task-garden", setAside: true },
      ],
    });
    expect((await start({ noTask: true })).resultType).toBe("failure");
    expect((await start({ noTask: true, reason: "One-off", taskId: "task-1" })).resultType).toBe("failure");
    expect(facade.sent).toEqual([]);

    expect(await start({ noTask: true, reason: "A one-off question, not part of any task" }))
      .toMatchObject({ success: true, noTask: "A one-off question, not part of any task" });
    expect(facade.sent).toHaveLength(1);
  });

  it.each([
    "Bridge calendar feature",
    "bridge management",
  ])("find puts the live task named for %j before archived tasks that only mention it", async (query) => {
    const db = setupTestDb();
    const copilotHome = makeTestDir("helm-find");
    const taskStore = createTaskStore(db, createTestBus());
    const sessionId = "ffffffff-6666-4000-8000-000000000006";
    // A chat that matches every word must not keep find from looking for tasks by any word.
    mkdirSync(join(copilotHome, "session-state", sessionId), { recursive: true });
    writeFileSync(join(copilotHome, "session-state", sessionId, "events.jsonl"), `${JSON.stringify({
      type: "user.message", id: "m1", timestamp: "2026-11-01T10:00:00.000Z", data: { content: `How is the ${query} going?` },
    })}\n`);
    const live = taskStore.createTask("Copilot Bridge");
    taskStore.updateTask(live.id, { kind: "ongoing", notes: `${"Releases, tunnels, prompts and dashboards. ".repeat(60)}Deploys queue management jobs.` });
    for (const [title, notes] of [
      ["Old cleanup", "Removed the bridge management scripts."],
      ["Dashboard refresh", "Moved the dashboard off the bridge."],
    ]) {
      const archived = taskStore.createTask(title);
      taskStore.updateTask(archived.id, { notes, status: "archived" });
    }
    const searchIndex = createSearchIndex(db, {
      copilotHome, taskStore, sessionMetaStore: createSessionMetaStore(db), sessionTitles: createSessionTitlesStore(db),
      listSessions: async () => [{ sessionId, summary: "Weekly check-in" }],
    });
    try {
      await searchIndex.reconcile({ q: query, scope: "global", kind: "all", limit: 5, offset: 0 });
      const result = await tool({ searchIndex } as unknown as AppContext, createFacade(), "find").run({ query });
      expect(result.sessions).toHaveLength(1);
      expect(result.tasks[0]).toMatchObject({ title: "Copilot Bridge", taskId: live.id });
      expect(result.tasks[0].archived).toBeUndefined();
    } finally {
      await searchIndex.shutdown();
      db.close();
    }
  });

  it("answers a waiting question with the matching choice", async () => {
    const { ctx, submitUserInputResponse } = createContext();
    const result = await tool(ctx, createFacade(), "answer_session_question").run({ session: "cccccccc", answer: "yes deploy" });
    expect(result).toMatchObject({ success: true, answer: "Yes, deploy" });
    expect(submitUserInputResponse).toHaveBeenCalledWith("cccccccc-3333-4000-8000-000000000003", "req-1", { answer: "Yes, deploy", wasFreeform: false });
  });

  it("points a form it cannot fill to send_to_session", async () => {
    const { ctx } = createContext();
    Object.assign(ctx, {
      eventBusRegistry: {
        getBus: () => ({
          getPendingInteractionIndex: () => ({ pendingUserInputs: [], pendingElicitations: [{ requestId: "el-1" }] }),
        }),
      },
    });
    const result = await tool(ctx, createFacade(), "answer_session_question").run({ session: "cccccccc", answer: "yes" });
    expect(result.resultType).toBe("failure");
    expect(JSON.stringify(result)).toContain("send_to_session");
  });

  it("requires confirmation before stopping a session", async () => {
    const { ctx } = createContext();
    const unconfirmed = await tool(ctx, createFacade(), "stop_session").run({ session: "bbbbbbbb", confirmed: false });
    expect(unconfirmed.resultType).toBe("failure");
    const confirmed = await tool(ctx, createFacade(), "stop_session").run({ session: "bbbbbbbb", confirmed: true });
    expect(confirmed).toMatchObject({ success: true });
  });

  it("archives the entire batch or rejects overflow before changing any sessions", async () => {
    const { ctx } = createTestApp();
    const ids = Array.from({ length: 280 }, (_, i) => `aaaaaaaa-1111-4000-8000-${String(i).padStart(12, "0")}`);
    vi.spyOn(ctx.cliSessionCatalog!, "listSessions").mockResolvedValue(ids.map((sessionId) => ({ sessionId, summary: "Batch chat" })));
    const { run } = tool(ctx, ctx.sessionFacade!, "archive_sessions");
    const result = await run({ sessions: ids });
    expect(result.success).toBe(true);
    expect(ctx.sessionMetaStore.listArchivedSessionIds()).toHaveLength(ids.length);
    expect(result).toMatchObject({ archived: true, changed: ids.length, updated: ids, skipped: [] });

    expect(await run({ sessions: [...ids, ...ids], archived: false })).toMatchObject({ resultType: "failure" });
    expect(ctx.sessionMetaStore.listArchivedSessionIds()).toHaveLength(ids.length);
  });

  it("archives idle chats even when the list hides a stub or another ref fails", async () => {
    const { ctx } = createTestApp();
    const visible = "aaaaaaaa-1111-4000-8000-000000000001";
    const stub = "bbbbbbbb-2222-4000-8000-000000000002";
    const stateOnly = "aaaaaaaa-3333-4000-8000-000000000003";
    const busy = "cccccccc-4444-4000-8000-000000000004";
    const waiting = "dddddddd-5555-4000-8000-000000000005";
    const missing = "eeeeeeee-6666-4000-8000-000000000006";
    vi.spyOn(ctx.cliSessionCatalog!, "listSessions").mockResolvedValue([
      { sessionId: visible, summary: "Batch chat" }, { sessionId: stub, modifiedTime: new Date(now).toISOString() },
      { sessionId: busy, summary: "Busy" }, { sessionId: waiting, summary: "Waiting" },
    ]);
    ctx.sessionMetaStore.setTerminalOverlay(stub, { type: "aborted", runId: "run-1" });
    ctx.readStateStore.markRead(stub);
    ctx.sessionTitles.setTitle(stateOnly, "State only");
    vi.spyOn(ctx.sessionManager, "isSessionBusy").mockImplementation((id) => id === busy);
    vi.spyOn(ctx.sessionManager, "getPendingUserInputCount").mockImplementation((id) => id === waiting ? 1 : 0);
    const { run } = tool(ctx, ctx.sessionFacade!, "archive_sessions");
    const refs = [visible, stub, missing, `bridge://session/${stateOnly}`, "aaaaaaaa", "cccccccc", waiting, "Batch chat"];
    const mixed = await run({ sessions: refs });
    expect(ctx.sessionMetaStore.listArchivedSessionIds().sort(), mixed.textResultForLlm).toEqual([visible, stateOnly, stub]);
    expect(ctx.bridgeSessionStateStore.getState(missing)).toBeUndefined();
    expect(mixed).toMatchObject({
      success: false, changed: 3,
      skipped: [
        { ref: missing }, { ref: "aaaaaaaa", reason: expect.stringContaining("several chats") },
        { ref: "cccccccc", reason: "running" }, { ref: waiting, reason: "waiting on the user" }, { ref: "Batch chat" },
      ],
    });
    expect(mixed.textResultForLlm).toContain(missing);
    vi.spyOn(ctx.sessionMetaStore, "setArchived").mockImplementationOnce(() => { throw new Error("write failed"); });
    const restored = await run({ sessions: [visible, "bbbbbbbb", stateOnly, stub], archived: false });
    expect(restored).toMatchObject({
      success: false, archived: false, changed: 2, duplicates: 1, updated: [stub, stateOnly],
      skipped: [{ ref: visible, reason: "Error: write failed" }],
    });
    expect(ctx.sessionMetaStore.listArchivedSessionIds()).toEqual([visible]);
    expect(await run({ sessions: [visible, stub], archived: false })).toMatchObject({
      success: true, changed: 1, alreadyInState: [stub], updated: [visible],
    });
  });

  it("reuses Bridge management tools but nothing that does real work", () => {
    for (const name of [
      "task_list", "task_update", "task_group_create", "task_link_pr", "action_add",
      "trigger_create", "trigger_list", "docs_write", "docs_db_query",
      "session_rename", "publish_visual", "tag_list",
    ]) {
      expect(isHelmBridgeToolName(name), name).toBe(true);
    }
    for (const name of ["staging_deploy", "self_restart", "browser_exec", "computer_click", "checklist_add", "feed_save", "report_intent", "git_worktree_release", "decision_save", "alert_save", "event_save", "focus_protection_current"]) {
      expect(isHelmBridgeToolName(name), name).toBe(false);
    }
  });

  it("leaves producer governance and backup administration to ordinary sessions", () => {
    for (const name of [
      "focus_authority_save", "focus_authority_revoke", "focus_authority_list", "focus_coverage_save", "focus_coverage_delete", "focus_audit_save",
      "focus_episode_get", "focus_quality_metrics", "focus_digest_mark_viewed", "docs_snapshot_create", "docs_snapshot_restore", "docs_db_create", "docs_db_delete",
    ]) {
      expect(isHelmBridgeToolName(name), name).toBe(false);
    }
  });

  it("bounds long reused tool results", () => {
    const bounded = boundToolResult({ notes: "x".repeat(5_000), items: Array.from({ length: 70 }, (_, index) => index) }) as { notes: string; items: unknown[] };
    expect(bounded.notes.endsWith("… (truncated)")).toBe(true);
    expect(bounded.items).toHaveLength(61);
    expect(bounded.items.at(-1)).toBe("… 10 more");
  });

  it("keeps a page of notes whole for a read-only Helm look, but still bounds a full read", async () => {
    const { ctx: app } = createTestApp();
    const task = app.taskStore.createTask("Long notes");
    const notes = "Keep this context. ".repeat(1000);
    app.taskStore.updateTask(task.id, { notes });
    const reusing = { ...app, bridgeToolsMcpServer: { getToolDefinitions: () => createTaskToolDefinitions(app) } } as unknown as AppContext;
    const info = createHelmToolDefinitions(reusing, createFacade(), createRuntime().runtime).find((candidate) => candidate.name === "task_get_info")!;
    const page = await info.handler({ taskId: task.id, notesSource: "task" }, {}) as { text: string; nextOffset: number };
    expect(page.text).toBe(notes.slice(0, page.nextOffset));
    const full = await info.handler({ taskId: task.id }, {}) as { notes: string };
    expect(full.notes.endsWith("… (truncated)")).toBe(true);
  });
});

describe("countBridgeSessions", () => {
  it("counts the same groups for the hands-free status pills", () => {
    expect(countBridgeSessions(sessions)).toEqual({ waiting: 1, running: 1, unread: 1 });
  });
});
