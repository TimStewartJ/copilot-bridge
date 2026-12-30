import { createTestApp } from "../../__tests__/test-app.js";
import { createTaskToolDefinitions } from "../../tools/task-tools.js";
import { createSessionToolDefinitions } from "../../tools/session-tools.js";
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
import { createTestBus, makeTestDir, setupTestDb } from "../../__tests__/helpers.js";
import {
  boundToolResult,
  createHelmToolDefinitions,
  createReadSessionTool,
  describeProgress,
  resolveSession,
  type HelmBridgeFacade,
  type HelmSessionSummary,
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

function createFacade(): HelmBridgeFacade & { marked: string[][] } {
  const marked: string[][] = [];
  return {
    marked,
    listSessions: async (options) => (options?.includeArchived ? sessions : sessions.filter((entry) => !entry.archived)),
    listArchiveCandidateIds: async () => new Set(sessions.map((entry) => entry.sessionId)),
    markRead: (ids) => marked.push(ids),
  };
}

const HELM_SESSION_ID = "99999999-9999-4000-8000-000000000009";

function tool(ctx: AppContext, facade: HelmBridgeFacade, name: string) {
  const definition = createHelmToolDefinitions(ctx, facade).find((candidate) => candidate.name === name);
  if (!definition) throw new Error(`missing tool ${name}`);
  return { run: (args: Record<string, unknown>) => definition.handler(args, { sessionId: HELM_SESSION_ID }) as Promise<any> };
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
  it("manages shared pins without closing Helm, restoring archived chats or guessing ambiguous refs", async () => {
    const { ctx } = createTestApp();
    const archived = "99999999-1111-4000-8000-000000000001";
    const missing = "aaaaaaaa-1111-4000-8000-000000000002";
    ctx.helmStore!.create(HELM_SESSION_ID);
    ctx.sessionMetaStore.setArchived(archived, true);
    vi.spyOn(ctx.cliSessionCatalog!, "listSessions").mockResolvedValue([{ sessionId: archived, summary: "Old draft" }]);
    const pins = createSessionToolDefinitions(ctx).find((tool) => tool.name === "helm_pins")!;
    const run = (args: Record<string, unknown>) => pins.handler(args, { sessionId: HELM_SESSION_ID });
    const changes: string[][] = [];
    ctx.globalBus.subscribe((event) => {
      if (event.type === "helm:changed" && event.reason === "pins") changes.push(ctx.helm!.listPins());
    });
    for (const session of ["99999999", "Old draft", "", missing]) {
      expect(await run({ action: "pin", session })).toMatchObject({ resultType: "failure" });
    }
    expect(await run({ action: "pin" })).toMatchObject({ pinnedInMultiview: true, openHelm: true });
    expect(await run({ action: "pin", session: `bridge://session/${archived}` })).toMatchObject({ archived: true });
    await run({ action: "pin" });
    ctx.helm!.setPin(missing, true);
    expect(await run({ action: "list" })).toMatchObject({ pins: [
      { link: `bridge://session/${missing}`, title: null },
      { sessionId: archived, title: "Old draft", archived: true, openHelm: false },
      { sessionId: HELM_SESSION_ID, openHelm: true },
    ] });
    await run({ action: "unpin", session: "aaaaaaaa" });
    expect(await run({ action: "unpin" })).toMatchObject({ pinnedInMultiview: false, openHelm: true, archived: false });
    expect(changes).toEqual([[HELM_SESSION_ID], [archived, HELM_SESSION_ID], [missing, archived, HELM_SESSION_ID], [archived, HELM_SESSION_ID], [archived]]);
  });

  it.each(["schedule", "event"] as const)("scopes inherited task tools in a %s look and stops writes on downgrade", async trigger => {
    const { ctx, db } = createTestApp({ isStaging: true });
    const definitions = [...createTaskToolDefinitions(ctx), ...createActionToolDefinitions(ctx)];
    ctx.bridgeToolsMcpServer = { getToolDefinitions: () => definitions } as AppContext["bridgeToolsMcpServer"];
    const store = ctx.helmThinkerStore = createHelmThinkerStore(db);
    const thinker = new HelmThinker({ ctx, store, facade: createFacade(), readSessions: async () => [], emitReadStateChanged() {} });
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
        summary: "Ready for review", items: [],
      });
      ctx.globalBus.emit({ type: "session:idle", sessionId });
      await vi.waitFor(() => expect(thinker.getRunning()).toBeNull());
      await thinker.dispose();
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

  it.each([
    ["ID", "dddddddd-4444-4000-8000-000000000004"],
    ["link", "bridge://session/dddddddd-4444-4000-8000-000000000004"],
    ["short ref", "dddddddd"],
  ])("reads an archived chat by its exact %s but never marks it read", async (_kind, reference) => {
    const { ctx } = createContext();
    const facade = createFacade();
    const read = tool(ctx, facade, "read_session");
    expect(await read.run({ session: reference })).toMatchObject({
      title: "Old archived chat", archived: true, latestReply: "Fixed the quantization bug and added tests.",
    });
    expect(ctx.sessionManager.readMessagesFromDisk).toHaveBeenCalledWith("dddddddd-4444-4000-8000-000000000004", expect.anything());
    expect(await read.run({ session: reference, markRead: true })).toMatchObject({ resultType: "failure" });
    expect(facade.marked).toEqual([]);
  });

  it("keeps archived chats out of title reads, reports shared archived refs, and lists them only when needed", async () => {
    const { ctx } = createContext();
    const facade = createFacade();
    const twin = session({ sessionId: "dddddddd-5555-4000-8000-000000000005", title: "Older archived chat", archived: true });
    const listSessions = vi.spyOn(facade, "listSessions")
      .mockImplementation(async (options) => [...sessions, twin].filter((entry) => options?.includeArchived || !entry.archived));
    const read = tool(ctx, facade, "read_session");
    expect(await read.run({ session: "tellus" })).toMatchObject({ title: "Tellus worldgen transition fix" });
    expect(listSessions).not.toHaveBeenCalledWith(expect.objectContaining({ includeArchived: true }));
    expect(await read.run({ session: "Old archived chat" })).toMatchObject({
      resultType: "failure", error: 'No session matches "Old archived chat".',
    });
    const ambiguous = await read.run({ session: "dddddddd" });
    expect(ambiguous).toMatchObject({ resultType: "failure" });
    expect(JSON.stringify(ambiguous)).toContain(twin.sessionId);
  });

  it("exposes attachment disk paths on lastPromptAttachments, recentMessages, and paged history", async () => {
    const { ctx } = createContext();
    const copilotHome = makeTestDir("helm-read-session");
    ctx.copilotHome = copilotHome;
    const sessionId = "aaaaaaaa-1111-4000-8000-000000000001";
    const expectedPath = join(copilotHome, "session-state", sessionId, "files", "screen.png");
    ctx.sessionManager.readMessagesFromDisk = vi.fn(async () => ({
      messages: [
        { id: "m1", type: "message", role: "user", content: "", attachments: [{ type: "blob", mimeType: "image/png", displayName: "screen.png" }] },
        { id: "m2", type: "message", role: "assistant", content: "Looks aligned." },
      ],
      total: 2,
    })) as any;

    const result = await tool(ctx, createFacade(), "read_session").run({ session: "aaaaaaaa", history: 5, limit: 5 });
    expect(result.lastPrompt).toBeUndefined();
    expect(result.lastPromptAttachments).toEqual([{ displayName: "screen.png", mimeType: "image/png", path: expectedPath }]);
    expect(result.recentMessages).toEqual([
      { role: "user", content: "", attachments: [{ displayName: "screen.png", mimeType: "image/png", path: expectedPath }] },
      { role: "assistant", content: "Looks aligned." },
    ]);
    expect(result.items[0]).toMatchObject({
      role: "user",
      content: "",
      attachments: [{ displayName: "screen.png", mimeType: "image/png", path: expectedPath }],
    });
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

  it("reads only the caller's reviewers and never counts a dispatch as a response", async () => {
    const { ctx } = createContext();
    const sessionId = HELM_SESSION_ID;
    const reader = createReadSessionTool(ctx, { getFacade: () => createFacade() });
    const base = { status: "finished" as const, activeMs: 0, toolCount: 0, failedToolCount: 0 };
    const history = await ctx.sessionManager.readMessagesFromDisk(sessionId);
    vi.mocked(ctx.sessionManager.readMessagesFromDisk).mockResolvedValue({ ...history, agents: [
      { ...base, name: "orphan", toolCallId: "lost-launch", model: "unrelated" },
      { ...base, name: "one", agentId: "a", toolCallId: "first", mainChatLaunch: true, model: "observed", requestedModel: "preferred" },
      { ...base, name: "two", agentId: "b", toolCallId: "second", parentToolCallId: "first", dispatchedModel: "only" },
    ] });
    ctx.sessionManager.getReportedModelVendor = (id) => id === "observed" ? "Example" : undefined;
    const args = { agentModels: true };
    expect(await reader.handler(args, { sessionId })).toEqual({ agents: [
      { name: "one", agentId: "a", status: "finished", observedModel: "observed", reportedVendor: "Example", requestedModel: "preferred" },
    ] });
    expect(await reader.handler(args, { sessionId, agentId: "a" })).toEqual({ agents: [
      { name: "two", agentId: "b", status: "finished", observedModel: null, reportedVendor: null, dispatchedModel: "only" },
    ] });
    expect(await reader.handler({ ...args, session: "another" }, { sessionId })).toMatchObject({ resultType: "failure" });
    expect(await reader.handler(args, { sessionId, agentId: "unknown" })).toMatchObject({ resultType: "failure" });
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
    expect(search.mock.calls[0]![0]).toMatchObject({ q: "standalone copilot app apple integration", scope: "global", kind: "all" });
    expect(result.matchedAnyWord).toBe(true);
    expect(result.tasks[0]).toMatchObject({ title: "Helm Task Stats and Talk", link: "bridge://task/task-1", matched: "the standalone iPhone app" });
    expect(result.sessions[0]).toMatchObject({ ref: "aaaaaaaa", task: "Helm Task Stats and Talk", matched: "Apple integration", matchCount: 3 });
  });

  it("find still retries for tasks and notes when the chats have only some of the words", async () => {
    const { ctx } = createContext();
    const empty = { items: [], total: 0 };
    const chat = { sessionId: "aaaaaaaa-1111-4000-8000-000000000001", title: "Porch", archived: false, matchCount: 1, matches: [], missingWords: ["lantern"] };
    const search = vi.fn(async (request: { anyWord?: boolean }) => ({
      tasks: request.anyWord ? { items: [{ taskId: "task-1", title: "Lanterns", snippet: "", archived: false }], total: 1 } : empty,
      chats: { items: [chat], total: 1 }, docs: empty, coverage: { state: "ready" as const, indexedSessions: 1, totalSessions: 1, errors: [] },
    }));
    (ctx as { searchIndex?: unknown }).searchIndex = { search };
    const result = await tool(ctx, createFacade(), "find").run({ query: "porch lantern" });
    expect(result).toMatchObject({ matchedAnyWord: true, tasks: [{ taskId: "task-1" }], sessions: [{ missingWords: ["lantern"] }] });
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
      listSessionIds: async () => [sessionId],
      readSessionTitle: async () => "Weekly check-in",
    });
    try {
      await searchIndex.refreshAll();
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

  it("reports when a session is waiting on a form it cannot fill", async () => {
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
    expect(JSON.stringify(result)).toContain("waiting on a form");
  });

  it("requires confirmation before stopping a session", async () => {
    const { ctx } = createContext();
    const unconfirmed = await tool(ctx, createFacade(), "stop_session").run({ session: "bbbbbbbb", confirmed: false });
    expect(unconfirmed.resultType).toBe("failure");
    const confirmed = await tool(ctx, createFacade(), "stop_session").run({ session: "bbbbbbbb", confirmed: true });
    expect(confirmed).toMatchObject({ success: true });
  });

  it("reports a never-opened chat as unread only once it holds a message", async () => {
    const { ctx } = createTestApp();
    const [fresh, replied] = ["aaaaaaaa-1111-4000-8000-000000000001", "bbbbbbbb-2222-4000-8000-000000000002"];
    const at = new Date(now).toISOString();
    vi.spyOn(ctx.cliSessionCatalog!, "listSessions").mockResolvedValue(
      [fresh, replied].map((sessionId) => ({ sessionId, summary: "Chat", startTime: at, modifiedTime: at })));
    ctx.sessionMetaStore.setLastVisibleActivityAt(replied, at);
    const chats = await ctx.sessionFacade!.listSessions();
    expect(Object.fromEntries(chats.map((chat) => [chat.sessionId, chat.unread]))).toEqual({ [fresh]: false, [replied]: true });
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

  it("reuses only explicitly requested Bridge tools and bounds their results", async () => {
    const { ctx: app } = createTestApp();
    const task = app.taskStore.createTask("Long notes");
    const notes = "Keep this context. ".repeat(1000);
    app.taskStore.updateTask(task.id, { notes });
    const reusing = { ...app, bridgeToolsMcpServer: { getToolDefinitions: () => createTaskToolDefinitions(app) } } as unknown as AppContext;
    expect(createHelmToolDefinitions(reusing, createFacade()).some((tool) => tool.name === "task_get_info")).toBe(false);
    const definitions = createHelmToolDefinitions(reusing, createFacade(), {
      reuseToolNames: new Set(["task_get_info"]),
    });
    expect(definitions.some((tool) => tool.name === "task_create")).toBe(false);
    const info = definitions.find((candidate) => candidate.name === "task_get_info")!;
    const page = await info.handler({ taskId: task.id, notesSource: "task" }, {}) as { text: string; nextOffset: number };
    expect(page.text).toBe(notes.slice(0, page.nextOffset));
    const full = await info.handler({ taskId: task.id }, {}) as { notes: string };
    expect(full.notes.endsWith("… (truncated)")).toBe(true);
  });

  it("bounds long reused tool results", () => {
    const bounded = boundToolResult({ notes: "x".repeat(5_000), items: Array.from({ length: 70 }, (_, index) => index) }) as { notes: string; items: unknown[] };
    expect(bounded.notes.endsWith("… (truncated)")).toBe(true);
    expect(bounded.items).toHaveLength(61);
    expect(bounded.items.at(-1)).toBe("… 10 more");
  });
});
