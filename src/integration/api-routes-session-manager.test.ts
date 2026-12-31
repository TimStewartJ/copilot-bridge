import { queueChatMessageDelivery } from "../server/chat-message-outbox.js";
import { describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import type { ApiRouteTestState } from "../test-support/api-routes.js";
import {
  createMockSessionManager,
  createTestApp,
  installApiRouteTestHooks,
  join,
  makeTestDir,
  mkdirSync,
  request,
} from "../test-support/api-routes.js";
import { SessionCapacityError, SessionHistoryUndoError } from "../server/session-manager.js";

installApiRouteTestHooks();

async function waitForForkJob(app: ApiRouteTestState["app"], jobId: string) {
  return vi.waitFor(async () => {
    const response = await request(app).get(`/api/session-forks/${jobId}`);
    expect(response.body.status, `Session fork job ${jobId} did not finish`).toMatch(/^(succeeded|failed)$/);
    return response;
  });
}

// ── Session manager routes (mock-based) ──────────────────────────

describe("Session manager routes", () => {
  it("POST /api/sessions/:id/warm identifies passive chat navigation", async () => {
    const { app, ctx } = createTestApp();
    const warm = vi.spyOn(ctx.sessionManager, "warmSession").mockResolvedValue(undefined);

    const res = await request(app).post("/api/sessions/test-id/warm");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ready: true });
    expect(warm).toHaveBeenCalledExactlyOnceWith("test-id", { source: "chat-open" });
  });

  it("GET /api/busy includes background lifecycle work without inventing a session", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.getSessionActivity = vi.fn().mockReturnValue([]);
    sessionManager.getLifecycleBlockingSessionCount = vi.fn().mockReturnValue(1);
    const { app } = createTestApp({ sessionManager });

    const res = await request(app).get("/api/busy");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      busy: true,
      count: 1,
      sessionIds: [],
      sessions: [],
      backgroundOperations: 1,
      jobs: 0,
      operations: 0,
      agentBackend: expect.objectContaining({ state: "ready", connection: "connected" }),
    });
  });

  it("restores a failed run notice from storage without an event bus or runtime resume", async () => {
    const { app, ctx } = createTestApp();
    ctx.sessionMetaStore.setTerminalOverlay("failed-chat", {
      type: "error",
      runId: "failed-run",
      terminalSourceEventId: "saved-error",
      timestamp: "2026-10-09T23:07:43.408Z",
      notice: { kind: "error", message: "400 internal server error" },
    });

    const response = await request(app).get("/api/sessions/failed-chat/messages-fast");
    expect(response.status).toBe(200);
    expect(response.body.runNotice).toEqual({
      kind: "error",
      message: "400 internal server error",
      retryRunId: "failed-run",
    });
    expect(ctx.sessionManager.warmSession).not.toHaveBeenCalled();
    expect(ctx.eventBusRegistry.getBus("failed-chat")).toBeUndefined();

    const stream = await request(app).get("/api/sessions/failed-chat/stream");
    expect(stream.text).toContain('"retryRunId":"failed-run"');
  });

  it("does not restore an obsolete failure while the session is busy", async () => {
    const { app, ctx } = createTestApp();
    ctx.sessionMetaStore.setTerminalOverlay("test-id", {
      type: "error", runId: "old-run", notice: { kind: "error", message: "old error" },
    });
    ctx.sessionManager.isSessionBusy = vi.fn().mockReturnValue(true);
    ctx.sessionManager.getSessionRunState = vi.fn().mockReturnValue("busy");
    const response = await request(app).get("/api/sessions/test-id/messages-fast");
    expect(response.body.runNotice).toBeUndefined();
  });

  it("keeps the saved failure visible while passive warming holds the session", async () => {
    const { app, ctx } = createTestApp();
    ctx.sessionMetaStore.setTerminalOverlay("test-id", {
      type: "error", runId: "failed-run", terminalSourceEventId: "saved-error",
      notice: { kind: "error", message: "upstream failed" },
    });
    ctx.sessionManager.isSessionBusy = vi.fn().mockReturnValue(true);
    const response = await request(app).get("/api/sessions/test-id/messages-fast");
    expect(response.body.runState).toBe("idle");
    expect(response.body.runNotice.retryRunId).toBe("failed-run");
  });

  it.each(["error", "interrupted"] as const)("restarts the saved %s run once in the right mode", async (kind) => {
    const { app, ctx } = createTestApp();
    ctx.sessionMetaStore.setTerminalOverlay("test-id", {
      type: "error", runId: "failed-run",
      ...(kind === "error" ? { terminalSourceEventId: "saved-error" } : {}),
      notice: { kind, message: "Incomplete", retryRunId: "failed-run" },
    });
    const history = await request(app).get("/api/sessions/test-id/messages-fast");
    expect(history.body.runNotice).toMatchObject({ kind, retryRunId: "failed-run" });
    ctx.sessionManager.startWork = vi.fn(() => {
      ctx.sessionMetaStore.clearTerminalOverlay("test-id");
    });
    const response = await request(app).post("/api/sessions/test-id/retry").send({ runId: "failed-run" });
    expect(response.status).toBe(202);
    expect(ctx.sessionManager.startWork).toHaveBeenCalledExactlyOnceWith(
      "test-id",
      expect.stringContaining("Check existing results before repeating"),
      undefined,
      kind === "error" ? { mode: "interactive", promptSource: "system" }
        : { mode: { kind: "persistent" }, promptSource: "automation-bridge-resume", displayPrompt: "Resume interrupted task" },
    );
    const duplicate = await request(app).post("/api/sessions/test-id/retry").send({ runId: "failed-run" });
    expect(duplicate.status).toBe(409);
    expect(ctx.sessionManager.startWork).toHaveBeenCalledOnce();
  });

  it.each(["", 42, "x".repeat(201)])("rejects an invalid failed run ID: %s", async (runId) => {
    const { app, ctx } = createTestApp();
    vi.spyOn(ctx.sessionManager, "startWork");
    const response = await request(app).post("/api/sessions/test-id/retry").send({ runId });
    expect(response.status).toBe(400);
    expect(ctx.sessionManager.startWork).not.toHaveBeenCalled();
  });

  it.each(["newer", "done", "busy", "stalled"])("rejects a %s retry without sending work", async (kind) => {
    const { app, ctx } = createTestApp();
    vi.spyOn(ctx.sessionManager, "startWork");
    ctx.sessionMetaStore.setTerminalOverlay("test-id", {
      type: kind === "done" ? "done" : "error",
      runId: kind === "newer" ? "new-run" : "failed-run",
      terminalSourceEventId: "saved-error",
      notice: { kind: "error", message: "upstream failed" },
    });
    if (kind === "busy") ctx.sessionManager.isSessionBusy = vi.fn().mockReturnValue(true);
    if (kind === "stalled") ctx.sessionManager.getSessionRunState = vi.fn().mockReturnValue("stalled");
    const response = await request(app).post("/api/sessions/test-id/retry").send({ runId: "failed-run" });
    expect(response.status).toBe(409);
    expect(ctx.sessionManager.startWork).not.toHaveBeenCalled();
  });

  it("keeps the failure available if a retry cannot start", async () => {
    const { app, ctx } = createTestApp();
    ctx.sessionMetaStore.setTerminalOverlay("test-id", {
      type: "error", runId: "failed-run", terminalSourceEventId: "saved-error",
      notice: { kind: "error", message: "upstream failed" },
    });
    ctx.sessionManager.startWork = vi.fn(() => { throw new Error("Agent backend is unavailable"); });
    const response = await request(app).post("/api/sessions/test-id/retry").send({ runId: "failed-run" });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.body.error).toBe("Agent backend is unavailable");
    expect(ctx.sessionMetaStore.getTerminalOverlay("test-id")?.runId).toBe("failed-run");
  });

  it("does not offer a response retry when the prompt never reached the runtime", async () => {
    const { app, ctx } = createTestApp();
    vi.spyOn(ctx.sessionManager, "startWork");
    ctx.sessionMetaStore.setTerminalOverlay("test-id", {
      type: "error", runId: "failed-run", notice: { kind: "error", message: "initialization failed" },
    });
    const history = await request(app).get("/api/sessions/test-id/messages-fast");
    expect(history.body.runNotice.message).toBe("initialization failed");
    expect(history.body.runNotice.retryRunId).toBeUndefined();
    const response = await request(app).post("/api/sessions/test-id/retry").send({ runId: "failed-run" });
    expect(response.status).toBe(409);
    expect(ctx.sessionManager.startWork).not.toHaveBeenCalled();
  });

  it("GET /api/sessions/:id/messages-fast carries the session's agents with whichever messages it returns", async () => {
    const { app, ctx } = createTestApp();
    const moves = {
      toolCallId: "task-moves",
      agentId: "agent-moves",
      name: "moves-agent",
      background: true,
      status: "running",
      startedAt: "2026-04-29T12:00:00.000Z",
      activeSince: "2026-04-29T12:00:00.000Z",
      activeMs: 0,
      toolCount: 31,
      failedToolCount: 0,
    };
    ctx.sessionManager.readMessagesFromDisk = vi.fn().mockResolvedValue({
      messages: [],
      total: 0,
      hasMore: false,
      lastVisibleActivityAt: "2026-04-29T12:05:00.000Z",
      coverage: { latestEventId: "event-1" },
      agents: [moves],
    });

    ctx.sessionManager.getSessionRunState = vi.fn().mockReturnValue("stalled");
    ctx.sessionManager.isSessionBusy = vi.fn().mockReturnValue(true);
    const res = await request(app).get("/api/sessions/test-id/messages-fast?limit=50&before=200");

    expect(res.status).toBe(200);
    expect(ctx.sessionManager.readMessagesFromDisk).toHaveBeenCalledWith("test-id", { limit: 50, before: 200 });
    expect(res.body).toMatchObject({
      runState: "stalled", agents: [moves], lastVisibleActivityAt: "2026-04-29T12:05:00.000Z",
      coverage: { latestEventId: "event-1" }, warm: false,
    });
  });

  it("GET /api/sessions/:id/stream returns a complete ephemeral snapshot", async () => {
    const { app, ctx } = createTestApp();
    const bus = ctx.eventBusRegistry.getOrCreateBus("stream-complete");
    bus.reset();
    bus.emit({ type: "thinking", turnId: "provider-turn-1" });
    bus.emit({ type: "done", content: "Done", sourceEventId: "terminal-1" });

    const res = await request(app).get("/api/sessions/stream-complete/stream");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.text).toContain("\"type\":\"snapshot\"");
    expect(res.text).toContain("\"complete\":true");
    expect(res.text).toContain("\"terminalType\":\"done\"");
    // The terminal event is on disk, so the stream carries no transcript projection for it.
    expect(res.text).not.toContain("\"terminalEventId\"");
    expect(res.text).not.toContain("\"finalAssistantEntry\"");
  });

  it("GET /api/sessions/:id/stream restores a persisted synthetic terminal overlay", async () => {
    const { app, ctx } = createTestApp();
    ctx.sessionMetaStore.setTerminalOverlay("synthetic-terminal", {
      type: "aborted",
      runId: "run-synthetic",
      timestamp: "2026-07-21T17:00:00.000Z",
      notice: { kind: "stopped", timestamp: "2026-07-21T17:00:00.000Z" },
    });

    const res = await request(app).get("/api/sessions/synthetic-terminal/stream");

    expect(res.status).toBe(200);
    expect(res.text).toContain("\"runId\":\"run-synthetic\"");
    expect(res.text).toContain("\"terminalType\":\"aborted\"");
    expect(res.text).toContain("\"kind\":\"stopped\"");
  });

  it("GET /api/sessions/:id/stream follows a hold instead of reporting the session finished", async () => {
    const { app, ctx } = createTestApp();
    let hold: "context-compact" | undefined = "context-compact";
    ctx.sessionManager.getSessionHold = vi.fn(() => hold) as any;
    ctx.sessionManager.subscribeSessionHold = vi.fn((_sessionId: string, listener: () => void) => {
      setImmediate(() => {
        hold = undefined;
        listener();
      });
      return () => {};
    });

    const res = await request(app).get("/api/sessions/held-session/stream");

    expect(res.status).toBe(200);
    const snapshots = res.text.split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice("data:".length)))
      .filter((event) => event.type === "snapshot");
    expect(snapshots).toEqual([
      expect.objectContaining({
        complete: false,
        hold: "context-compact",
        intentText: "Compacting context",
      }),
      expect.objectContaining({ complete: true }),
    ]);
  });

  it("GET /api/sessions/:id/stream continues into the turn that starts when a hold ends", async () => {
    const { app, ctx } = createTestApp();
    let hold: "context-compact" | undefined = "context-compact";
    ctx.sessionManager.getSessionHold = vi.fn(() => hold) as any;
    ctx.sessionManager.subscribeSessionHold = vi.fn((sessionId: string, listener: () => void) => {
      setImmediate(() => {
        hold = undefined;
        const bus = ctx.eventBusRegistry.getOrCreateBus(sessionId);
        bus.reset();
        listener();
        setImmediate(() => bus.emit({ type: "done", content: "Continued", sourceEventId: "terminal-1" }));
      });
      return () => {};
    });

    const res = await request(app).get("/api/sessions/held-then-run/stream");

    expect(res.status).toBe(200);
    const events = res.text.split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice("data:".length)));
    expect(events.map((event) => [event.type, event.complete])).toEqual([
      ["snapshot", false],
      ["snapshot", false],
      ["done", undefined],
    ]);
    expect(events[0].hold).toBe("context-compact");
    expect(events[1].hold).toBeUndefined();
  });

  it("GET /api/sessions/:id/stream stays open from a hold until the queued message's turn starts", async () => {
    const { app, ctx } = createTestApp();
    const sessionId = "held-then-queued";
    ctx.unsentMessageStore!.recordQueued({ sessionId, id: "client-1", content: "next" });
    queueChatMessageDelivery(ctx.deferredPromptStore!, sessionId, "next", "client-1");
    let hold: "context-compact" | undefined = "context-compact";
    ctx.sessionManager.getSessionHold = vi.fn(() => hold) as any;
    ctx.sessionManager.subscribeSessionHold = vi.fn((_sessionId: string, listener: () => void) => {
      setImmediate(() => {
        hold = undefined;
        listener();
        ctx.globalBus.emit({ type: "session:hold", sessionId, hold: null, runState: "idle" });
        setImmediate(() => {
          const bus = ctx.eventBusRegistry.getOrCreateBus(sessionId);
          bus.reset();
          ctx.globalBus.emit({ type: "session:busy", sessionId });
          setImmediate(() => bus.emit({ type: "done", content: "Next", sourceEventId: "terminal-1" }));
        });
      });
      return () => {};
    });

    const res = await request(app).get(`/api/sessions/${sessionId}/stream`);

    const events = res.text.split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice("data:".length)));
    expect(events.map((event) => [event.type, event.complete, event.hold])).toEqual([
      ["snapshot", false, "context-compact"],
      ["snapshot", false, undefined],
      ["done", undefined, undefined],
    ]);
  });

  it("POST /api/sessions/:id/fork accepts immediately and passes safe event boundaries to the session manager", async () => {
    let resolveFork: ((result: { sessionId: string }) => void) | undefined;
    const sessionManager = createMockSessionManager();
    sessionManager.forkSession = vi.fn(() => new Promise<{ sessionId: string }>((resolve) => {
      resolveFork = resolve;
    }));
    sessionManager.warmSession = vi.fn().mockResolvedValue(undefined);
    sessionManager.setSessionName = vi.fn().mockResolvedValue(undefined);
    sessionManager.listSessionsFromDisk = vi.fn().mockResolvedValue([
      {
        sessionId: "test-id",
        summary: "Original session",
        modifiedTime: "2026-04-16T12:00:00.000Z",
        lastVisibleActivityAt: "2026-04-16T12:00:00.000Z",
      },
    ]);
    const { app } = createTestApp({ sessionManager });

    const res = await request(app)
      .post("/api/sessions/test-id/fork")
      .send({ toEventId: "next-event" });

    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({
      reused: false,
      job: {
        sourceSessionId: "test-id",
        status: "queued",
        bounded: true,
      },
    });

    resolveFork?.({ sessionId: "bounded-fork" });
    const completed = await waitForForkJob(app, res.body.job.id);

    expect(completed.body).toMatchObject({
      status: "succeeded",
      sessionId: "bounded-fork",
    });
    expect(sessionManager.forkSession).toHaveBeenCalledWith("test-id", { toEventId: "next-event" });
    expect(sessionManager.warmSession).toHaveBeenCalledWith("bounded-fork");
    expect(sessionManager.setSessionName).toHaveBeenCalledWith("bounded-fork", "Fork from Original session");
    expect(sessionManager.warmSession.mock.invocationCallOrder[0]).toBeLessThan(
      sessionManager.setSessionName.mock.invocationCallOrder[0],
    );
  });

  it("POST /api/sessions/:id/fork rejects empty event boundaries", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.forkSession = vi.fn();
    const { app } = createTestApp({ sessionManager });

    const res = await request(app)
      .post("/api/sessions/test-id/fork")
      .send({ toEventId: "   " });

    expect(res.status).toBe(400);
    expect(sessionManager.forkSession).not.toHaveBeenCalled();
  });

  it("POST /api/sessions/:id/fork reports unforkable sessions as a client error", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.forkSession = vi.fn().mockRejectedValue(new Error("Session test-id not found or has no persisted events"));
    const { app } = createTestApp({ sessionManager });

    const res = await request(app).post("/api/sessions/test-id/fork");
    const completed = await waitForForkJob(app, res.body.job.id);

    expect(res.status).toBe(202);
    expect(completed.body).toMatchObject({
      status: "failed",
      error: "Cannot fork a session before it has persisted conversation history.",
    });
  });

  it("POST /api/sessions/:id/fork seeds the forked title from the CLI source summary", async () => {
    const copilotHome = join(makeTestDir("api-fork-cli-catalog"), ".copilot");
    mkdirSync(copilotHome, { recursive: true });
    const cliDb = new DatabaseSync(join(copilotHome, "session-store.db"));
    try {
      cliDb.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          cwd TEXT,
          summary TEXT,
          created_at TEXT,
          updated_at TEXT
        );
      `);
      cliDb.prepare(`
        INSERT INTO sessions (id, cwd, summary, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
      `).run("test-id", "/work", "Original session", "2026-04-16T12:00:00.000Z", "2026-04-16T12:00:00.000Z");
    } finally {
      cliDb.close();
    }
    const sessionManager = createMockSessionManager();
    sessionManager.warmSession = vi.fn().mockResolvedValue(undefined);
    sessionManager.setSessionName = vi.fn().mockResolvedValue(undefined);
    sessionManager.listSessionsFromDisk = vi.fn(async () => {
      throw new Error("source title should come from CLI catalog");
    });
    const { app, ctx } = createTestApp({ copilotHome, sessionManager });

    const taskA = ctx.taskStore.createTask("Task A");
    const taskB = ctx.taskStore.createTask("Task B");
    ctx.taskStore.linkSession(taskA.id, "test-id");
    ctx.taskStore.linkSession(taskB.id, "test-id");
    let linkedAtWarm: string[] = [];
    sessionManager.warmSession.mockImplementation(async (id: string) => {
      linkedAtWarm = (ctx.taskStore.listTaskLinksBySession([id]).get(id) ?? []).map((task) => task.id);
    });

    const res = await request(app).post("/api/sessions/test-id/fork");
    const completed = await waitForForkJob(app, res.body.job.id);

    expect(res.status).toBe(202);
    expect(completed.body).toMatchObject({ status: "succeeded", sessionId: "fork-session" });
    expect(linkedAtWarm.sort()).toEqual([taskA.id, taskB.id].sort());
    expect(ctx.taskStore.getTask(taskA.id)?.sessionIds).toContain(completed.body.sessionId);
    expect(ctx.taskStore.getTask(taskB.id)?.sessionIds).toContain(completed.body.sessionId);
    expect(sessionManager.warmSession).toHaveBeenCalledWith("fork-session");
    expect(sessionManager.setSessionName).toHaveBeenCalledWith("fork-session", "Fork of Original session");
    expect(sessionManager.listSessionsFromDisk).not.toHaveBeenCalled();
    expect(ctx.bridgeSessionStateStore.getState("fork-session")).toMatchObject({
      pendingAutoName: true,
      pendingAutoNameReplaceTitle: "Fork of Original session",
    });
  });

  it("POST /api/sessions/:id/fork still succeeds when fork title seeding fails", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.warmSession = vi.fn().mockResolvedValue(undefined);
    sessionManager.setSessionName = vi.fn().mockRejectedValue(new Error("Session not found: fork-session"));
    sessionManager.listSessionsFromDisk = vi.fn().mockResolvedValue([
      {
        sessionId: "test-id",
        summary: "Original session",
        modifiedTime: "2026-04-16T12:00:00.000Z",
        lastVisibleActivityAt: "2026-04-16T12:00:00.000Z",
      },
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const { app, ctx } = createTestApp({ sessionManager });
      const task = ctx.taskStore.createTask("Linked task");
      ctx.taskStore.linkSession(task.id, "test-id");
      const events: any[] = [];
      const unsubscribe = ctx.globalBus.subscribe((event) => events.push(event));

      try {
        const res = await request(app).post("/api/sessions/test-id/fork");
        const completed = await waitForForkJob(app, res.body.job.id);

        expect(res.status).toBe(202);
        expect(completed.body).toMatchObject({ status: "succeeded", sessionId: "fork-session" });
        expect(sessionManager.warmSession).toHaveBeenCalledWith("fork-session");
        expect(ctx.taskStore.getTask(task.id)?.sessionIds).toContain("fork-session");
        expect(events).toEqual(expect.arrayContaining([
          expect.objectContaining({ type: "sessions:changed", sessionId: "fork-session" }),
        ]));
        expect(warn).toHaveBeenCalledWith(
          "[sessions] Fork fork-ses created but could not be renamed:",
          "Session not found: fork-session",
        );
        expect(ctx.bridgeSessionStateStore.getState("fork-session")).toMatchObject({
          pendingAutoName: true,
          pendingAutoNameReplaceTitle: undefined,
        });
      } finally {
        unsubscribe();
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("POST /api/sessions/:id/fork returns the created fork when immediate warm fails", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.warmSession = vi.fn().mockRejectedValue(new Error("warm failed"));
    sessionManager.setSessionName = vi.fn().mockResolvedValue(undefined);
    sessionManager.listSessionsFromDisk = vi.fn().mockResolvedValue([
      {
        sessionId: "test-id",
        summary: "Original session",
        modifiedTime: "2026-04-16T12:00:00.000Z",
        lastVisibleActivityAt: "2026-04-16T12:00:00.000Z",
      },
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const { app, ctx } = createTestApp({ sessionManager });
      const task = ctx.taskStore.createTask("Linked task");
      ctx.taskStore.linkSession(task.id, "test-id");

      const res = await request(app).post("/api/sessions/test-id/fork");
      const completed = await waitForForkJob(app, res.body.job.id);

      expect(res.status).toBe(202);
      expect(completed.body).toMatchObject({ status: "succeeded", sessionId: "fork-session" });
      expect(ctx.taskStore.getTask(task.id)?.sessionIds).toContain("fork-session");
      expect(sessionManager.warmSession).toHaveBeenCalledWith("fork-session");
      expect(sessionManager.setSessionName).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        "[sessions] Fork fork-ses created but could not be warmed:",
        "warm failed",
      );
      expect(warn).toHaveBeenCalledWith(
        "[sessions] Fork fork-ses rename skipped because warm resume failed",
      );
      expect(ctx.bridgeSessionStateStore.getState("fork-session")).toMatchObject({
        pendingAutoName: true,
        pendingAutoNameReplaceTitle: undefined,
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("GET /api/session-forks/:id returns 404 for an unknown job", async () => {
    const { app } = createTestApp();
    const res = await request(app).get("/api/session-forks/missing-job");

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Session fork job not found");
  });

  it("POST /api/sessions/:id/undo passes a validated turn boundary to the session manager", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.undoSessionTurn = vi.fn().mockResolvedValue({
      eventsRemoved: 4,
      lastVisibleActivityAt: "2026-04-16T12:00:00.000Z",
    });
    const { app } = createTestApp({ sessionManager });

    const res = await request(app)
      .post("/api/sessions/test-id/undo")
      .send({ eventId: " user-event-2 " });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      eventsRemoved: 4,
      lastVisibleActivityAt: "2026-04-16T12:00:00.000Z",
    });
    expect(sessionManager.undoSessionTurn).toHaveBeenCalledWith("test-id", "user-event-2");
  });

  it("POST /api/sessions/:id/undo rejects empty and stale boundaries", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.undoSessionTurn = vi.fn().mockRejectedValue(
      new SessionHistoryUndoError("stale-boundary", "This turn is no longer available to undo."),
    );
    const { app } = createTestApp({ sessionManager });

    const empty = await request(app)
      .post("/api/sessions/test-id/undo")
      .send({ eventId: "   " });
    expect(empty.status).toBe(400);
    expect(sessionManager.undoSessionTurn).not.toHaveBeenCalled();

    const stale = await request(app)
      .post("/api/sessions/test-id/undo")
      .send({ eventId: "user-event-2" });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toContain("no longer available");
    expect(stale.body.code).toBe("stale-boundary");
  });

  it("POST /api/sessions/:id/undo reports unsupported backends clearly", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.undoSessionTurn = vi.fn().mockRejectedValue(
      new SessionHistoryUndoError("unsupported", "Session history undo is not available in this agent backend"),
    );
    const { app } = createTestApp({ sessionManager });

    const res = await request(app)
      .post("/api/sessions/test-id/undo")
      .send({ eventId: "user-event-2" });

    expect(res.status).toBe(501);
    expect(res.body.code).toBe("unsupported");
  });

  it("POST /api/sessions/:id/reload reloads a session", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.reloadSession = vi.fn().mockResolvedValue([
      { name: "demo", status: "connected", source: "settings" },
    ]);
    const { app } = createTestApp({ sessionManager });

    const res = await request(app).post("/api/sessions/test-id/reload");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ready: true,
      servers: [{ name: "demo", status: "connected", source: "settings" }],
    });
    expect(sessionManager.reloadSession).toHaveBeenCalledWith("test-id");
  });

  it("POST /api/sessions/:id/reload rejects busy sessions", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.isSessionBusy = vi.fn().mockReturnValue(true);
    const { app } = createTestApp({ sessionManager });

    const res = await request(app).post("/api/sessions/test-id/reload");

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Cannot reload a busy session");
  });

  it("POST /api/sessions/:id/reload maps late busy errors to 409", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.reloadSession = vi.fn().mockRejectedValue(new Error("Cannot reload a busy session"));
    const { app } = createTestApp({ sessionManager });

    const res = await request(app).post("/api/sessions/test-id/reload");

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Cannot reload a busy session");
  });

  it("POST /api/sessions/:id/mcp-login starts MCP OAuth for a session server", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.loginMcpServer = vi.fn().mockResolvedValue({
      serverName: "ado",
      authorizationUrl: "https://login.example.test",
      servers: [{ name: "ado", status: "needs-auth" }],
    });
    const { app } = createTestApp({ sessionManager });

    const res = await request(app)
      .post("/api/sessions/test-id/mcp-login")
      .send({ serverName: "ado", forceReauth: true });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      serverName: "ado",
      authorizationUrl: "https://login.example.test",
      servers: [{ name: "ado", status: "needs-auth" }],
    });
    expect(sessionManager.loginMcpServer).toHaveBeenCalledWith("test-id", "ado", { forceReauth: true });
  });

  it("POST /api/sessions/:id/mcp-login validates the request body", async () => {
    const { app } = createTestApp();
    const res = await request(app)
      .post("/api/sessions/test-id/mcp-login")
      .send({ forceReauth: true });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("serverName is required");
  });

  it("POST /api/sessions/:id/mcp-login maps busy sessions to 409", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.loginMcpServer = vi.fn().mockRejectedValue(new Error("Cannot authenticate MCP server for a busy session"));
    const { app } = createTestApp({ sessionManager });

    const res = await request(app)
      .post("/api/sessions/test-id/mcp-login")
      .send({ serverName: "ado" });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Cannot authenticate MCP server for a busy session");
  });

  it("POST /api/tasks/:id/session leaves the task unchanged when capacity stays full", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.createTaskSession = vi.fn().mockRejectedValue(
      new SessionCapacityError("context-limit", {
        contexts: 17,
        contextLimit: 16,
        localMcpInstances: 40,
        capacityUnits: 27,
        capacityLimit: 64,
      }),
    );
    const { app, ctx } = createTestApp({ sessionManager });
    const task = (await request(app).post("/api/tasks").send({ title: "Queued task" })).body.task;

    const res = await request(app).post(`/api/tasks/${task.id}/session`);

    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({
      code: "session_capacity",
      details: {
        reason: "context-limit",
        contexts: 17,
        contextLimit: 16,
      },
    });
    expect(ctx.taskStore.getTask(task.id)?.sessionIds).toEqual([]);
  });
});
