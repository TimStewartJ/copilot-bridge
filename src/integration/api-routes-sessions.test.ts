import { describe, expect, it, vi } from "vitest";
import type { ApiRouteTestState } from "../test-support/api-routes.js";
import {
  createMockSessionManager,
  createTestApp,
  installApiRouteTestHooks,
  request,
} from "../test-support/api-routes.js";
import { BRIDGE_RESTARTING_MESSAGE } from "../server/backend-availability.js";
import { SessionCapacityError, SessionResetError } from "../server/session-manager.js";

installApiRouteTestHooks();

async function waitForForkJob(app: ApiRouteTestState["app"], jobId: string) {
  return vi.waitFor(async () => {
    const response = await request(app).get(`/api/session-forks/${jobId}`);
    expect(response.body.status, `Session fork job ${jobId} did not finish`).toMatch(/^(succeeded|failed)$/);
    return response;
  });
}

describe("Session routes (mocked)", () => {
  it("POST /api/sessions/external-use passes valid IDs to the session manager", async () => {
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const result = { status: "available" as const, inUse: [sessionId], checkedAt: "2026-08-26T20:00:00.000Z" };
    const sessionManager = createMockSessionManager();
    sessionManager.getExternalSessionUse = vi.fn(async () => result);
    const { app } = createTestApp({ sessionManager });

    const res = await request(app).post("/api/sessions/external-use").send({ sessionIds: [sessionId] });

    expect(res.status).toBe(200);
    expect(sessionManager.getExternalSessionUse).toHaveBeenCalledWith([sessionId]);
    expect(res.body).toEqual(result);
  });

  it("POST /api/sessions/external-use rejects invalid session IDs", async () => {
    const { app } = createTestApp();
    const res = await request(app)
      .post("/api/sessions/external-use")
      .send({ sessionIds: ["not-a-session-id"] });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/valid session IDs/);
  });

  it("GET /api/sessions keeps the warm cache when an untitled session becomes busy", async () => {
    const sessionManager = createMockSessionManager();
    let runState = "idle";
    sessionManager.getSessionRunState = vi.fn(() => runState);
    sessionManager.listSessionsFromDisk = vi.fn().mockResolvedValue([
      {
        sessionId: "untitled-session",
        modifiedTime: "2026-04-16T12:00:00.000Z",
        lastVisibleActivityAt: "2026-04-16T12:00:00.000Z",
      },
    ]);
    const { app, ctx } = createTestApp({ sessionManager });

    const idleRes = await request(app).get("/api/sessions");
    expect(idleRes.status).toBe(200);
    expect(idleRes.body.sessions).toEqual([]);

    runState = "busy";
    ctx.globalBus.emit({ type: "session:busy", sessionId: "untitled-session" });
    const busyRes = await request(app).get("/api/sessions");

    expect(busyRes.status).toBe(200);
    expect(busyRes.body.sessions).toEqual([
      expect.objectContaining({
        sessionId: "untitled-session",
        summary: "New session",
        runState: "busy",
      }),
    ]);
    expect(sessionManager.listSessionsFromDisk).toHaveBeenCalledTimes(1);
  });

  it("GET /api/sessions/:id/agents/:agentId returns one agent's brief and report in full", async () => {
    const sessionManager = createMockSessionManager();
    // Far more than the list carries of each agent, and well short of the bound on a single one.
    const report = "r".repeat(20_000);
    const prompt = "p".repeat(12_000);
    sessionManager.listSessionAgents = vi.fn(async () => ({
      tasks: [
        { id: "agent-docs", status: "idle" as const, executionMode: "background" as const, latestResponse: "Docs updated." },
        { id: "agent-moves", status: "running" as const, executionMode: "background" as const, name: "moves-agent", latestResponse: report, result: report, prompt },
      ],
      source: "live" as const,
      refreshedAt: "2026-04-16T12:00:00.000Z",
    }));
    sessionManager.getBackgroundAgentsSummary = vi.fn(() => ({ running: 1, idle: 1, failed: 0, total: 2, source: "live" as const }));
    const { app } = createTestApp({ sessionManager });

    const list = await request(app).get("/api/sessions/agents-host/agents").expect(200);
    expect(list.body).toMatchObject({ source: "live", backgroundAgents: { running: 1, source: "live" } });
    expect(list.body.tasks.map((task: { id: string }) => task.id)).toEqual(["agent-docs", "agent-moves"]);
    const selected = list.body.tasks[1];
    expect(selected.result.length).toBeLessThan(report.length);
    expect(selected.result).toContain("(truncated)");
    expect(selected.latestResponse.length).toBeLessThan(report.length);
    const res = await request(app).get(`/api/sessions/agents-host/agents/${selected.id}`);

    expect(res.status).toBe(200);
    expect(sessionManager.listSessionAgents).toHaveBeenCalledWith("agents-host");
    expect(res.body).toMatchObject({ source: "live", refreshedAt: "2026-04-16T12:00:00.000Z", task: { id: "agent-moves", name: "moves-agent" } });
    expect(res.body.task.latestResponse).toBe(report);
    expect(res.body.task.prompt).toBe(prompt);

    expect(res.body.task.result).toBe(report);
  });

  it("GET /api/sessions/:id/agents/:agentId says when the runtime no longer tracks the agent", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.listSessionAgents = vi.fn(async () => ({ tasks: [], source: "unknown" as const }));
    const { app } = createTestApp({ sessionManager });

    const res = await request(app).get("/api/sessions/agents-host/agents/agent-gone");

    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/no longer tracked/);
  });

  it("POST /api/sessions/:id/agents/:agentId/cancel returns 409 when unavailable", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.cancelSessionAgent = vi.fn(async () => undefined);
    const { app } = createTestApp({ sessionManager });

    const res = await request(app).post("/api/sessions/s1/agents/explore-docs/cancel").send({});
    expect(res.status).toBe(409);
  });

  it("POST /api/sessions/:id/agents/:agentId/cancel delegates to the session manager", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.cancelSessionAgent = vi.fn(async () => ({ cancelled: true }));
    const { app } = createTestApp({ sessionManager });

    const res = await request(app).post("/api/sessions/s1/agents/explore-docs/cancel").send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ cancelled: true });
    expect(sessionManager.cancelSessionAgent).toHaveBeenCalledWith("s1", "explore-docs");
  });

  it("POST /api/sessions/:id/agents/:agentId/dismiss dismisses through the session manager", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.dismissSessionAgent = vi.fn(async () => ({ dismissed: true as const }));
    const { app } = createTestApp({ sessionManager });

    const res = await request(app).post("/api/sessions/s1/agents/explore-docs/dismiss").send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ dismissed: true });
    expect(sessionManager.dismissSessionAgent).toHaveBeenCalledWith("s1", "explore-docs");
  });

  it("POST /api/sessions/:id/agents/:agentId/dismiss says why an agent was not dismissed", async () => {
    const cases = [
      ["unavailable", 409, /not loaded/],
      ["not-found", 404, /no longer tracked/],
      ["running", 409, /Stop it first/],
      ["refused", 409, /did not remove/],
    ] as const;
    let reason: (typeof cases)[number][0] = "unavailable";
    const sessionManager = createMockSessionManager();
    sessionManager.dismissSessionAgent = vi.fn(async () => ({ dismissed: false as const, reason }));
    const { app } = createTestApp({ sessionManager });

    for (const [refusal, status, message] of cases) {
      reason = refusal;
      const res = await request(app).post("/api/sessions/s1/agents/explore-docs/dismiss").send({});
      expect(res.status, reason).toBe(status);
      expect(res.body.reason).toBe(reason);
      expect(res.body.error).toMatch(message);
    }
  });

  it("GET /api/sessions includes unarchived sessions linked only to archived tasks", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.listSessionsFromDisk = vi.fn().mockResolvedValue([
      {
        sessionId: "archived-task-session",
        summary: "Archived task session",
        modifiedTime: "2026-04-16T12:00:00.000Z",
        lastVisibleActivityAt: "2026-04-16T12:00:00.000Z",
      },
      {
        sessionId: "unlinked-session",
        summary: "Unlinked session",
        modifiedTime: "2026-04-16T13:00:00.000Z",
        lastVisibleActivityAt: "2026-04-16T13:00:00.000Z",
      },
    ]);
    const { app, ctx } = createTestApp({ sessionManager });
    const archivedTask = ctx.taskStore.createTask("Archived parent task");
    ctx.taskStore.linkSession(archivedTask.id, "archived-task-session");
    ctx.taskStore.updateTask(archivedTask.id, { status: "archived" });

    const activeRes = await request(app).get("/api/sessions");
    const allRes = await request(app).get("/api/sessions?includeArchived=true");

    expect(activeRes.status).toBe(200);
    expect(activeRes.body.sessions.map((session: any) => session.sessionId)).toEqual([
      "unlinked-session",
      "archived-task-session",
    ]);
    expect(activeRes.body.sessions.find((session: any) => session.sessionId === "archived-task-session"))
      .toMatchObject({ linkedTaskIds: [archivedTask.id], archived: false });
    expect(allRes.status).toBe(200);
    expect(allRes.body.sessions.map((session: any) => session.sessionId)).toEqual([
      "unlinked-session",
      "archived-task-session",
    ]);
  });

  it("GET /api/tasks/:id/archived-sessions pages only that task's archived sessions, newest first", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.listSessionsFromDisk = vi.fn().mockResolvedValue([
      { sessionId: "active-linked", summary: "Active", modifiedTime: "2026-04-16T15:00:00.000Z" },
      { sessionId: "archived-old", summary: "Old", modifiedTime: "2026-04-16T10:00:00.000Z" },
      { sessionId: "archived-mid", summary: "Mid", modifiedTime: "2026-04-16T12:00:00.000Z" },
      { sessionId: "archived-new", summary: "New", modifiedTime: "2026-04-16T14:00:00.000Z" },
      { sessionId: "archived-elsewhere", summary: "Other task", modifiedTime: "2026-04-16T16:00:00.000Z" },
    ]);
    const { app, ctx } = createTestApp({ sessionManager });
    const task = ctx.taskStore.createTask("Busy task");
    const other = ctx.taskStore.createTask("Other task");
    for (const id of ["active-linked", "archived-old", "archived-mid", "archived-new"]) ctx.taskStore.linkSession(task.id, id);
    ctx.taskStore.linkSession(other.id, "archived-elsewhere");
    for (const id of ["archived-old", "archived-mid", "archived-new", "archived-elsewhere"]) {
      expect((await request(app).patch(`/api/sessions/${id}`).send({ archived: true })).status).toBe(200);
    }

    const first = await request(app).get(`/api/tasks/${task.id}/archived-sessions?limit=2`);
    expect(first.status).toBe(200);
    expect(first.body.total).toBe(3);
    expect(first.body.offset).toBe(0);
    expect(first.body.sessions.map((session: any) => session.sessionId)).toEqual(["archived-new", "archived-mid"]);
    expect(first.body.sessions.every((session: any) => session.archived === true)).toBe(true);

    const second = await request(app).get(`/api/tasks/${task.id}/archived-sessions?limit=2&offset=2`);
    expect(second.body.sessions.map((session: any) => session.sessionId)).toEqual(["archived-old"]);
    expect(second.body.total).toBe(3);

    expect((await request(app).get("/api/tasks/missing-task/archived-sessions")).status).toBe(404);
    expect((await request(app).get(`/api/tasks/${task.id}/archived-sessions?limit=0`)).status).toBe(400);
  });

  it("task routes send active session IDs and counts, never the full link list", async () => {
    const { app, ctx } = createTestApp();
    const task = ctx.taskStore.createTask("Scheduled task");
    ctx.taskStore.createTask("Empty task");
    for (const id of ["run-1", "run-2", "run-3"]) ctx.taskStore.linkSession(task.id, id);
    for (const id of ["run-1", "run-2"]) {
      expect((await request(app).patch(`/api/sessions/${id}`).send({ archived: true })).status).toBe(200);
    }

    const list = await request(app).get("/api/tasks");
    expect(list.status).toBe(200);
    const listed = list.body.tasks.find((candidate: any) => candidate.id === task.id);
    expect(listed).toMatchObject({ activeSessionIds: ["run-3"], sessionCount: 3, archivedSessionCount: 2 });
    expect(listed).not.toHaveProperty("sessionIds");
    expect(list.body.tasks.find((candidate: any) => candidate.title === "Empty task"))
      .toMatchObject({ activeSessionIds: [], sessionCount: 0, archivedSessionCount: 0 });

    const single = await request(app).get(`/api/tasks/${task.id}`);
    expect(single.body.task).toMatchObject({ activeSessionIds: ["run-3"], sessionCount: 3, sessionLinksRevision: listed.sessionLinksRevision });
    expect(single.body.task).not.toHaveProperty("sessionIds");

    // Swapping one link for another keeps the count but must change the revision.
    const invalidate = vi.spyOn(ctx.sessionManager, "invalidateSessionConfig");
    const awaitRefresh = vi.spyOn(ctx.sessionManager, "awaitPendingConfigRefresh");
    vi.spyOn(ctx.sessionManager, "requireAgentsSettled").mockImplementationOnce(() => { throw new Error("Agent running"); });
    await request(app).delete(`/api/tasks/${task.id}/link`).send({ type: "session", sessionId: "run-1" }).expect(400);
    expect(ctx.taskStore.getTask(task.id)?.sessionIds).toContain("run-1");
    await request(app).delete(`/api/tasks/${task.id}/link`).send({ type: "session", sessionId: "run-1" }).expect(200);
    expect(invalidate).toHaveBeenLastCalledWith("run-1", "task link changed");
    expect(awaitRefresh).toHaveBeenLastCalledWith("run-1");
    const linked = await request(app).post(`/api/tasks/${task.id}/link`).send({ type: "session", sessionId: "run-4" });
    expect(linked.status).toBe(200);
    expect(invalidate).toHaveBeenLastCalledWith("run-4", "task link changed");
    expect(awaitRefresh).toHaveBeenLastCalledWith("run-4");
    expect(linked.body.task).toMatchObject({ activeSessionIds: ["run-3", "run-4"], sessionCount: 3, archivedSessionCount: 1 });
    expect(linked.body.task.sessionLinksRevision).not.toBe(listed.sessionLinksRevision);
    expect(linked.body.task).not.toHaveProperty("sessionIds");
  });

  it("GET /api/sessions orders attention and visible activity and reports each chat’s runtime status", async () => {
    const { app, ctx, db } = createTestApp();
    ctx.sessionManager.listSessionsFromDisk = vi.fn().mockResolvedValue([
      {
        sessionId: "attention-session",
        modifiedTime: "2026-04-16T12:00:00.000Z",
      },
      {
        sessionId: "visible-session",
        summary: "Visible session",
        modifiedTime: "2026-04-16T11:00:00.000Z",
        lastVisibleActivityAt: "2026-04-16T12:30:00.000Z",
      },
      { sessionId: "waiting", startTime: "2026-04-16T10:00:00.000Z" },
      { sessionId: "stalled", startTime: "2026-04-16T09:00:00.000Z" },
    ]);
    ctx.sessionManager.getSessionRunState = (id) => id === "stalled" ? "stalled" : id === "waiting" ? "busy" : "idle";
    ctx.sessionManager.isSessionBusy = (id) => id === "waiting" || id === "stalled";
    ctx.sessionManager.getPendingUserInputCount = (id) => id === "waiting" ? 1 : 0;
    ctx.sessionManager.getBackgroundAgentsSummary = (id) => id === "waiting"
      ? { running: 1, idle: 1, failed: 0, total: 2, source: "live" }
      : { running: 0, idle: 0, failed: 0, total: 0, source: "live" };
    ctx.sessionMetaStore.setLastAttentionAt("attention-session", "2026-04-16T13:00:00.000Z");
    db.prepare("INSERT INTO read_state (sessionId, lastReadAt) VALUES (?, ?)")
      .run("attention-session", "2026-04-16T12:59:00.000Z");

    const res = await request(app).get("/api/sessions");

    expect(res.status).toBe(200);
    expect(res.body.sessions).toMatchObject([
      {
        sessionId: "attention-session", runState: "idle", pendingUserInputCount: 0, needsUserInput: false,
        lastAttentionAt: "2026-04-16T13:00:00.000Z", lastActivityAt: "2026-04-16T13:00:00.000Z",
        modifiedTime: "2026-04-16T13:00:00.000Z", backgroundAgents: { total: 0 },
      },
      { sessionId: "visible-session", runState: "idle" },
      {
        sessionId: "waiting", runState: "busy", pendingUserInputCount: 1, needsUserInput: true,
        backgroundAgents: { running: 1, idle: 1, failed: 0, total: 2, source: "live" },
      },
      { sessionId: "stalled", runState: "stalled", pendingUserInputCount: 0, needsUserInput: false },
    ]);
  });

  it("POST /api/sessions reports saturated weighted capacity as retryable", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.createSession = vi.fn().mockRejectedValue(
      new SessionCapacityError("weighted-capacity", {
        contexts: 12,
        contextLimit: 16,
        localMcpInstances: 80,
        capacityUnits: 32,
        capacityLimit: 32,
      }),
    );
    const { app } = createTestApp({ sessionManager });

    const res = await request(app).post("/api/sessions");

    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("2");
    expect(res.body).toEqual({
      error: "Live Copilot capacity is full at 32/32 units across 12 contexts and 80 estimated local MCP slots. Wait for work to finish, or stop a running chat or agent, then try again.",
      code: "session_capacity",
      details: {
        reason: "weighted-capacity",
        retryAfterSeconds: 2,
        contexts: 12,
        contextLimit: 16,
        localMcpInstances: 80,
        capacityUnits: 32,
        capacityLimit: 32,
      },
    });
  });

  it("POST /api/sessions rejects unavailable and disabled models before creation", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.validateModelSelection = vi.fn(async ({ model }: { model: string }) => ({
      ok: false as const,
      error: model === "disabled-model"
        ? "Model is disabled by policy: disabled-model"
        : `Model is not available: ${model}`,
    }));
    sessionManager.createSession = vi.fn();
    sessionManager.createTaskSession = vi.fn();
    const { app, ctx } = createTestApp({ sessionManager });
    const task = ctx.taskStore.createTask("Invalid model task");

    const unavailable = await request(app)
      .post("/api/sessions")
      .send({ model: "missing-model" });
    const disabled = await request(app)
      .post("/api/sessions")
      .send({ model: "disabled-model" });
    const taskUnavailable = await request(app)
      .post(`/api/tasks/${task.id}/session`)
      .send({ model: "missing-model" });

    expect(unavailable.status).toBe(400);
    expect(unavailable.body.error).toContain("not available");
    expect(disabled.status).toBe(400);
    expect(disabled.body.error).toContain("disabled by policy");
    expect(taskUnavailable.status).toBe(400);
    expect(taskUnavailable.body.error).toContain("not available");
    expect(sessionManager.createSession).not.toHaveBeenCalled();
    expect(sessionManager.createTaskSession).not.toHaveBeenCalled();
  });

  it("POST /api/sessions validates effort and context against the configured default model", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.validateModelSelection = vi.fn().mockResolvedValue({ ok: true });
    sessionManager.createSession = vi.fn().mockResolvedValue({ sessionId: "new-session" });
    const { app, ctx } = createTestApp({ sessionManager });
    ctx.settingsStore.updateSettings({ model: "default-model" });

    const res = await request(app)
      .post("/api/sessions")
      .set("X-Bridge-Client", "web")
      .send({ reasoningEffort: "medium", contextTier: "long_context" });

    expect(res.status).toBe(200);
    expect(sessionManager.createSession).toHaveBeenCalledWith({
      background: true,
      reasoningEffort: "medium",
      contextTier: "long_context",
    });
    expect(sessionManager.validateModelSelection).toHaveBeenCalledWith({
      model: "default-model",
      reasoningEffort: "medium",
      contextTier: "long_context",
    });
  });

  it.each([
    ["tidy", "tidy", "Tidy the standing instructions"],
    ["page/start", "page", "task_page_publish"],
  ])("POST /api/tasks/:id/%s starts a linked chat with its prompt and keeps it when the prompt isn't confirmed", async (route, kind, promptPart) => {
    const sessionManager = createMockSessionManager();
    sessionManager.createTaskSession = vi.fn()
      .mockResolvedValueOnce({ sessionId: `${kind}-1` })
      .mockResolvedValueOnce({ sessionId: `${kind}-2` });
    sessionManager.startWorkAndWaitForDelivery = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("offline"));
    const { app, ctx } = createTestApp({ sessionManager });
    const task = ctx.taskStore.createTask("Selling");

    const started = await request(app).post(`/api/tasks/${task.id}/${route}`);
    expect(started.status).toBe(200);
    expect(started.body).toEqual({ sessionId: `${kind}-1` });
    expect(ctx.taskStore.getTask(task.id)?.sessionIds).toContain(`${kind}-1`);
    const prompt = vi.mocked(sessionManager.startWorkAndWaitForDelivery).mock.calls[0]?.[1];
    expect(prompt).toContain(`(taskId: ${task.id})`);
    expect(prompt).toContain(promptPart);

    const unconfirmed = await request(app).post(`/api/tasks/${task.id}/${route}`);
    expect(unconfirmed.status).toBe(200);
    expect(unconfirmed.body).toEqual({ sessionId: `${kind}-2`, error: expect.stringMatching(/wasn't confirmed/) });
    expect((await request(app).post(`/api/tasks/missing/${route}`)).status).toBe(404);
  });

  const senderSessionId = "11111111-1111-4111-8111-111111111111";
  const recipient = "22222222-2222-4222-8222-222222222222";
  const peerUrl = `/api/sessions/${recipient}/peer-messages`;

  it("queues an attributed HTTP peer once, without user engagement, and refuses conflicting retries", async () => {
    const { app, ctx } = createTestApp();
    ctx.sessionManager.getSessionCreationState = async () => "present";
    ctx.sessionManager.getBackendUnavailableReason = () => "Recovering";
    ctx.sessionTitles.setTitle(senderSessionId, "Review");
    const record = vi.spyOn(ctx.taskStore, "recordUserMessage");
    const body = { senderSessionId, kind: "result", message: "Reviewed.", requestId: "review-1" };
    const res = await request(app).post(peerUrl).send(body).expect(202);
    expect(res.body).toMatchObject({ sessionId: recipient, delivery: "queued", watching: false });
    const previous = ctx.deferredPromptStore!.get(res.body.deliveryId)!;
    expect(JSON.parse(previous.peerJson!)).toEqual({
      kind: "result", deliveryId: res.body.peerId,
      sender: { kind: "agent", sessionId: senderSessionId, name: "Review" },
    });
    ctx.sessionManager.getBackendUnavailableReason = () => undefined;
    expect((await request(app).post(peerUrl).send(body).expect(202)).body).toEqual(res.body);
    await request(app).post(peerUrl).send({ ...body, kind: "request" }).expect(409);
    expect(ctx.deferredPromptStore!.listDeliveriesForSession(recipient)).toHaveLength(1);
    expect(record).not.toHaveBeenCalled();
  });

  it("refuses invalid HTTP peers before restoring the target or dispatching", async () => {
    const { app, ctx } = createTestApp();
    ctx.sessionMetaStore.setArchived(recipient, true);
    const body = { senderSessionId, message: "Check the links" };
    ctx.sessionManager.getSessionCreationState = async id => id === recipient ? "present" : "absent";
    await request(app).post(peerUrl).send(body).expect(404);
    ctx.sessionManager.getSessionCreationState = async () => "present";
    await request(app).post(peerUrl).set("Sec-Fetch-Site", "cross-site").send(body).expect(403);
    for (const invalid of [
      { senderSessionId: recipient }, { senderSessionId: [senderSessionId] }, { sender: { kind: "user" } },
      { kind: "question" }, { watch: true }, { watch: "false" }, { message: "/compact" }, { message: "x".repeat(16 * 1024) },
    ]) {
      await request(app).post(peerUrl).send({ ...body, ...invalid }).expect(400);
    }
    expect(ctx.sessionMetaStore.isArchived(recipient)).toBe(true);
    expect(ctx.deferredPromptStore!.listDeliveriesForSession(recipient)).toHaveLength(0);
  });

  it("reports an uncertain HTTP peer acknowledgment without claiming a refusal or retrying", async () => {
    const { app, ctx } = createTestApp();
    ctx.sessionManager.getSessionCreationState = async () => "present";
    ctx.sessionManager.startWorkAndWaitForDelivery = vi.fn(async (id, content, _attachments, options) => {
      ctx.deferredPromptStore!.beginPeerSend(id, { content, peer: options.peer }, "runtime");
      throw new Error("Disconnected");
    });
    const body = { senderSessionId, message: "Check", requestId: "check-1" };
    const res = await request(app).post(peerUrl).send(body).expect(500);
    expect(res.body.code).toBe("unconfirmed");
    expect((await request(app).post(peerUrl).send(body).expect(202)).body.delivery).toBe("confirming");
    expect(ctx.sessionManager.startWorkAndWaitForDelivery).toHaveBeenCalledOnce();
  });

  it("POST /api/chat requires sessionId and prompt", async () => {
    const { app } = createTestApp();
    const res = await request(app)
      .post("/api/chat")
      .send({});
    expect(res.status).toBe(400);
  });

  it("POST /api/chat records the user's message for task states only once delivery is accepted", async () => {
    const { app, ctx } = createTestApp();
    const task = ctx.taskStore.createTask("Linked");
    ctx.taskStore.linkSession(task.id, "test-session");
    ctx.sessionManager.startWork = vi.fn(() => { throw new Error("offline"); });
    expect((await request(app).post("/api/chat").send({ sessionId: "test-session", prompt: "hello" })).status).not.toBe(202);
    expect(ctx.taskStore.listMomentumSignals().get(task.id)?.lastMessageAt).toBeUndefined();
    ctx.sessionManager.startWork = vi.fn();
    expect((await request(app).post("/api/chat").send({ sessionId: "test-session", prompt: "hello" })).status).toBe(202);
    expect(ctx.taskStore.listMomentumSignals().get(task.id)?.lastMessageAt).toEqual(expect.any(String));
  });

  it("POST /api/chat keeps a first message that was stopped before the agent got it", async () => {
    const { app, ctx } = createTestApp();
    ctx.sessionManager.startWorkAndWaitForDelivery = vi.fn().mockRejectedValue(
      new Error("Session was aborted before the prompt was accepted"),
    );

    const res = await request(app)
      .post("/api/chat")
      .send({ sessionId: "test-session", prompt: "hello", clientMessageId: "client-stopped", waitForDelivery: true });

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: "accepted", mode: "stopped" });
  });

  it("resends a not-sent message once, from whichever device asks first", async () => {
    const { app, ctx } = createTestApp();
    const store = ctx.unsentMessageStore!;
    store.recordPending({ sessionId: "test-session", id: "client-old", content: "hello again" });
    store.markUndelivered("test-session", "client-old", "stopped");
    ctx.sessionManager.startWork = vi.fn();

    const first = await request(app)
      .post("/api/sessions/test-session/unsent-messages/client-old/resend")
      .send({ clientMessageId: "client-new" });
    const second = await request(app)
      .post("/api/sessions/test-session/unsent-messages/client-old/resend")
      .send({ clientMessageId: "client-newer" });

    expect(first.status).toBe(202);
    expect(second.status).toBe(409);
    expect(ctx.sessionManager.startWork).toHaveBeenCalledTimes(1);
    expect(ctx.sessionManager.startWork).toHaveBeenCalledWith("test-session", "hello again", undefined, {
      clientMessageId: "client-new",
      keepUndelivered: true,
    });
    expect(store.list("test-session")).toEqual([]);
    expect((await request(app).delete("/api/sessions/test-session/unsent-messages/client-old")).status).toBe(404);
  });

  it.each(["autopilot", { kind: "persistent" }, { kind: "custom-autopilot", minAiCredits: 250 }])("POST /api/chat waits for delivery in mode %j", async (mode) => {
    const { app, ctx } = createTestApp();
    ctx.sessionManager.startWork = vi.fn();
    ctx.sessionManager.startWorkAndWaitForDelivery = vi.fn().mockResolvedValue(undefined);

    const res = await request(app)
      .post("/api/chat")
      .send({
        sessionId: "test-session",
        prompt: "hello",
        mode,
        waitForDelivery: true,
      });

    expect(res.status).toBe(202);
    expect(ctx.sessionManager.startWorkAndWaitForDelivery).toHaveBeenCalledWith(
      "test-session",
      "hello",
      undefined,
      { mode },
    );
    expect(ctx.sessionManager.startWork).not.toHaveBeenCalled();
  });

  it.each(["plan", { kind: "persistent", minMinutes: 10 }, { kind: "custom-autopilot" }, { kind: "custom-autopilot", minMinutes: 9 },
    { kind: "custom-autopilot", minMinutes: 30.5 }, { kind: "custom-autopilot", minAiCredits: 99 },
    { kind: "custom-autopilot", minAiCredits: 100_001 }, { kind: "custom-autopilot", minAiCredits: "1000" }])("POST /api/chat rejects invalid mode %j", async (mode) => {
    const { app, ctx } = createTestApp();
    ctx.sessionManager.startWork = vi.fn();

    const res = await request(app)
      .post("/api/chat")
      .send({ sessionId: "test-session", prompt: "hello", mode });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("mode must be one of");
    expect(ctx.sessionManager.startWork).not.toHaveBeenCalled();
  });

  it("POST /api/chat passes the client message id to busy-session steering", async () => {
    const { app, ctx } = createTestApp();
    ctx.sessionManager.isSessionBusy = vi.fn().mockReturnValue(true);
    ctx.sessionManager.steerSession = vi.fn().mockResolvedValue(undefined);
    const start = vi.spyOn(ctx.sessionManager, "startWork");

    const res = await request(app)
      .post("/api/chat")
      .send({
        sessionId: "busy-session",
        prompt: "adjust course",
        mode: "autopilot",
        clientMessageId: "client-message-2",
      });

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: "accepted", mode: "steered" });
    expect(start).not.toHaveBeenCalled();
    expect(ctx.sessionManager.steerSession).toHaveBeenCalledWith(
      "busy-session",
      "adjust course",
      undefined,
      "client-message-2",
      { sender: { kind: "user" } },
    );
  });

  it("POST /api/chat routes busy slash commands through command steering", async () => {
    const { app, ctx } = createTestApp();
    ctx.sessionManager.isSessionBusy = vi.fn().mockReturnValue(true);
    ctx.sessionManager.startWork = vi.fn();
    ctx.sessionManager.steerSession = vi.fn().mockResolvedValue(undefined);

    const res = await request(app)
      .post("/api/chat")
      .send({ sessionId: "busy-session", prompt: "/goal finish the migration" });

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: "accepted", mode: "command" });
    expect(ctx.sessionManager.steerSession).toHaveBeenCalledWith("busy-session", "/goal finish the migration", undefined);
    expect(ctx.sessionManager.startWork).not.toHaveBeenCalled();
  });

  it("POST /api/chat keeps a message a busy session cannot take yet and sends it later", async () => {
    const { app, ctx } = createTestApp();
    ctx.sessionManager.isSessionBusy = vi.fn().mockReturnValue(true);
    ctx.sessionManager.steerSession = vi.fn().mockRejectedValue(new Error("Session is still reconnecting; try again shortly"));
    const poke = vi.fn();
    ctx.deferredPromptRunner = { poke } as any;

    const send = () => request(app)
      .post("/api/chat")
      .send({ sessionId: "busy-session", prompt: "adjust course", clientMessageId: "client-1" });
    const res = await send();

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: "accepted", mode: "queued" });
    expect(ctx.deferredPromptStore?.get("chat-message:client-1")).toMatchObject({
      sessionId: "busy-session",
      prompt: "adjust course",
      purpose: "delivery",
      status: "pending",
    });
    expect(poke).toHaveBeenCalled();

    // A retry of the same message does not queue it twice.
    expect((await send()).status).toBe(202);
    expect(ctx.deferredPromptStore?.listDeliveriesForSession("busy-session")).toHaveLength(1);
  });

  it("holds messages with files and any mode for a compacting chat, lists them, and gives one back until it starts", async () => {
    const { app, ctx } = createTestApp();
    const saved = [{ type: "uploaded" as const, displayName: "notes.txt", mimeType: "text/plain" }];
    ctx.sessionManager.isSessionBusy = vi.fn().mockReturnValue(true);
    ctx.sessionManager.getSessionHold = vi.fn(() => "context-compact" as const);
    ctx.sessionManager.saveAttachments = vi.fn(() => saved);
    ctx.sessionManager.steerSession = vi.fn();
    const send = (body: object) => request(app).post("/api/chat").send({ sessionId: "test-session", ...body });
    const queued = async () => (await request(app).get("/api/sessions/test-session/messages-fast").expect(200)).body.queuedMessages;
    const withdraw = (id: string) => request(app).delete(`/api/sessions/test-session/unsent-messages/${id}`);
    const mode = { kind: "custom-autopilot", minMinutes: 10 };
    const attachments = [{ type: "blob", data: "aGk=", mimeType: "text/plain", displayName: "notes.txt" }];

    for (const body of [
      { prompt: "read this", attachments, mode: "autopilot", clientMessageId: "client-files" },
      { prompt: "keep going", mode, clientMessageId: "client-custom" },
      { prompt: "keep going", mode, clientMessageId: "client-custom" },
    ]) expect((await send(body)).body).toEqual({ status: "accepted", mode: "queued" });
    expect(ctx.sessionManager.steerSession).not.toHaveBeenCalled();
    expect(await queued()).toEqual([
      expect.objectContaining({ id: "client-files", content: "read this", attachments: saved, mode: "autopilot" }),
      expect.objectContaining({ id: "client-custom", content: "keep going", mode }),
    ]);

    expect((await withdraw("client-files")).status).toBe(204);
    expect((await queued()).map((message: { id: string }) => message.id)).toEqual(["client-custom"]);
    // The hold just ended and its turn has not started yet: a later message must not overtake it.
    ctx.sessionManager.isSessionBusy = vi.fn().mockReturnValue(false);
    ctx.sessionManager.getSessionHold = vi.fn(() => undefined);
    ctx.sessionManager.startWork = vi.fn();
    expect((await send({ prompt: "last", clientMessageId: "client-last" })).body.mode).toBe("queued");
    expect(ctx.sessionManager.startWork).not.toHaveBeenCalled();
    // Once its turn is starting it can no longer be taken back.
    ctx.deferredPromptStore!.claimDue("chat-message:client-custom", 60_000);
    ctx.unsentMessageStore!.takeQueued("test-session", "client-custom");
    expect((await withdraw("client-custom")).status).toBe(409);

    // A file that could not be saved is refused rather than dropped from the message.
    ctx.sessionManager.saveAttachments = vi.fn(() => []);
    expect((await send({ prompt: "and this", attachments, clientMessageId: "client-lost" })).status).toBe(500);
  });

  it("POST /api/chat still rejects what it cannot keep for later", async () => {
    const { app, ctx } = createTestApp();
    ctx.sessionManager.isSessionBusy = vi.fn().mockReturnValue(true);
    ctx.sessionManager.steerSession = vi.fn().mockRejectedValue(new Error("Session is still reconnecting; try again shortly"));

    for (const body of [
      { prompt: "adjust course", mode: "autopilot" },
      { prompt: "adjust course", mode: { kind: "custom-autopilot", minMinutes: 10 } },
      { prompt: "adjust course", attachments: [{ type: "file", path: "D:/a.txt" }] },
      { prompt: "/goal finish" },
      { prompt: "adjust course", waitForDelivery: true },
      { prompt: "adjust course", mode: { kind: "custom-autopilot", minMinutes: 10 }, clientMessageId: "client-custom" },
      { prompt: "/goal finish", clientMessageId: "client-command" },
    ]) {
      const res = await request(app).post("/api/chat").send({ sessionId: "busy-session", ...body });
      expect(res.status, JSON.stringify(body)).toBe(409);
    }
    expect(ctx.deferredPromptStore?.listDeliveriesForSession("busy-session")).toEqual([]);
  });

  it("POST /api/chat keeps a message sent while the backend reconnects", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.startWork = vi.fn(() => {
      throw new Error("Agent backend is reconnecting; try again shortly.");
    });
    const { app, ctx } = createTestApp({ sessionManager });

    const res = await request(app)
      .post("/api/chat")
      .send({ sessionId: "test-session", prompt: "hello" });

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: "accepted", mode: "queued" });
    expect(ctx.deferredPromptStore?.listDeliveriesForSession("test-session")).toEqual([
      expect.objectContaining({ prompt: "hello", status: "pending" }),
    ]);
  });

  it("POST /api/chat rejects invalid client message ids", async () => {
    const { app, ctx } = createTestApp();
    ctx.sessionManager.startWork = vi.fn();

    const res = await request(app)
      .post("/api/chat")
      .send({ sessionId: "test-session", prompt: "hello", clientMessageId: " " });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("clientMessageId");
    expect(ctx.sessionManager.startWork).not.toHaveBeenCalled();
  });

  it("POST /api/chat keeps a message that reaches a stopping server for the next one", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.startWork = vi.fn(() => {
      throw new Error(BRIDGE_RESTARTING_MESSAGE);
    });
    const { app } = createTestApp({ sessionManager });

    const res = await request(app)
      .post("/api/chat")
      .send({ sessionId: "test-session", prompt: "hello" });

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: "accepted", mode: "queued" });
  });

  it("POST /api/chat answers 503 once the server is stopping and the message cannot be kept", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.startWork = vi.fn(() => {
      throw new Error(BRIDGE_RESTARTING_MESSAGE);
    });
    const { app } = createTestApp({ sessionManager });

    const res = await request(app)
      .post("/api/chat")
      .send({ sessionId: "test-session", prompt: "hello", mode: "autopilot" });

    expect(res.status).toBe(503);
    expect(res.body.error).toBe(BRIDGE_RESTARTING_MESSAGE);
  });

  it("PUT /api/sessions/:id/context attaches, switches, detaches, and validates errors", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.setSessionContext = vi.fn(async (sessionId, opts) => ({
      sessionId,
      taskId: opts.taskId,
      taskTitle: opts.taskId ? "Target task" : null,
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      promotedFromHelm: opts.taskId !== null,
      deferredReload: false,
    }));
    const { app, ctx } = createTestApp({ sessionManager });
    const taskA = ctx.taskStore.createTask("Task A");
    const taskB = ctx.taskStore.createTask("Task B");

    const attached = await request(app)
      .put("/api/sessions/session-1/context")
      .send({ taskId: taskA.id });
    expect(attached.status).toBe(200);
    expect(attached.body).toEqual({
      sessionId: "session-1",
      taskId: taskA.id,
      taskTitle: "Target task",
      promotedFromHelm: true,
      deferredReload: false,
    });

    const switched = await request(app)
      .put("/api/sessions/session-1/context")
      .send({ taskId: taskB.id, cwd: "/work/project" });
    expect(switched.status).toBe(200);
    expect(sessionManager.setSessionContext).toHaveBeenLastCalledWith("session-1", {
      taskId: taskB.id,
      cwd: "/work/project",
    });

    const detached = await request(app)
      .put("/api/sessions/session-1/context")
      .send({ taskId: null });
    expect(detached.status).toBe(200);
    expect(detached.body).toMatchObject({ sessionId: "session-1", taskId: null, taskTitle: null });

    await request(app).put("/api/sessions/session-1/context").send({ taskId: "missing-task" }).expect(404);
    await request(app).put("/api/sessions/session-1/context").send({ taskId: "   " }).expect(400);
    await request(app).put("/api/sessions/session-1/context").send({ taskId: null, cwd: "" }).expect(400);
    await request(app)
      .put("/api/sessions/session-1/context")
      .set("sec-fetch-site", "cross-site")
      .send({ taskId: null })
      .expect(403);

    sessionManager.setSessionContext.mockClear();
    sessionManager.sessionExists = vi.fn(async () => false);
    const missingSession = await request(app)
      .put("/api/sessions/missing-session/context")
      .send({ taskId: taskA.id });
    expect(missingSession.status).toBe(404);
    expect(missingSession.body).toEqual({ error: "Session not found" });
    expect(sessionManager.setSessionContext).not.toHaveBeenCalled();
  });

  it("POST /api/sessions/:id/reset queues compact and fresh jobs, exposes /session-resets, and maps SessionResetError", async () => {
    const sessionManager = createMockSessionManager();
    sessionManager.resetSession = vi.fn(async (sessionId, opts) => (
      opts.mode === "compact"
        ? { mode: "compact" as const, sessionId, summary: "Compact summary", tokensRemoved: 1200, messagesRemoved: 8 }
        : {
            mode: "fresh" as const,
            previousSessionId: sessionId,
            sessionId: "fresh-session-2",
            taskId: "task-1",
            handoffSummary: "Carried state",
            triggersRemainOnPrevious: false,
          }
    ));
    const { app } = createTestApp({ sessionManager });

    const compacted = await request(app)
      .post("/api/sessions/session-1/reset")
      .send({ mode: "compact", customInstructions: "Keep API decisions." });
    expect(compacted.status).toBe(202);
    expect(compacted.body).toMatchObject({
      reused: false,
      job: { sourceSessionId: "session-1", mode: "compact" },
    });
    const compactJobId = compacted.body.job.id as string;
    await vi.waitFor(async () => {
      const detail = await request(app).get(`/api/session-resets/${compactJobId}`).expect(200);
      expect(detail.body).toMatchObject({
        status: "succeeded",
        mode: "compact",
        tokensRemoved: 1200,
        messagesRemoved: 8,
        summary: "Compact summary",
      });
    });
    expect(sessionManager.resetSession).toHaveBeenCalledWith("session-1", {
      mode: "compact",
      customInstructions: "Keep API decisions.",
    });

    const fresh = await request(app)
      .post("/api/sessions/session-1/reset")
      .send({ mode: "fresh", carryForward: true });
    expect(fresh.status).toBe(202);
    const freshJobId = fresh.body.job.id as string;
    await vi.waitFor(async () => {
      const detail = await request(app).get(`/api/session-resets/${freshJobId}`).expect(200);
      expect(detail.body).toMatchObject({
        status: "succeeded",
        mode: "fresh",
        sourceSessionId: "session-1",
        sessionId: "fresh-session-2",
        handoffSummary: "Carried state",
        hasHandoffSummary: true,
      });
    });

    const listed = await request(app).get("/api/session-resets?sessionId=session-1").expect(200);
    expect(listed.body.jobs).toHaveLength(2);
    expect(listed.body.jobs.every((job: Record<string, unknown>) => !("summary" in job) && !("handoffSummary" in job))).toBe(true);
    await request(app).get("/api/session-resets/missing-job").expect(404);

    sessionManager.beginSessionReset = vi.fn(() => {
      throw new SessionResetError("busy", "Cannot reset context on a busy session");
    });
    const busy = await request(app).post("/api/sessions/session-1/reset").send({ mode: "compact" });
    expect(busy.status).toBe(409);
    expect(busy.body).toMatchObject({ code: "busy" });

    sessionManager.beginSessionReset = vi.fn(() => {
      throw new SessionResetError("unsupported", "History compaction is unavailable for this session.", 501);
    });
    const unsupported = await request(app).post("/api/sessions/session-1/reset").send({ mode: "compact" });
    expect(unsupported.status).toBe(501);
    expect(unsupported.body).toMatchObject({ code: "unsupported" });

    await request(app).post("/api/sessions/session-1/reset").send({ mode: "invalid" }).expect(400);
    await request(app).post("/api/sessions/session-1/reset").send({ mode: "fresh", carryForward: "yes" }).expect(400);
    await request(app)
      .post("/api/sessions/session-1/reset")
      .set("sec-fetch-site", "cross-site")
      .send({ mode: "compact" })
      .expect(403);

    sessionManager.resetSession = vi.fn();
    sessionManager.sessionExists = vi.fn(async () => false);
    const missingSession = await request(app)
      .post("/api/sessions/missing-session/reset")
      .send({ mode: "fresh" });
    expect(missingSession.status).toBe(404);
    expect(missingSession.body).toEqual({ error: "Session not found" });
    expect(sessionManager.resetSession).not.toHaveBeenCalled();

    // Tail messages-fast exposes pendingHandoffSummary; older pages omit it.
    sessionManager.getPendingHandoffSummary = vi.fn(() => "Carry-forward summary text");
    const tail = await request(app).get("/api/sessions/fresh-session-2/messages-fast").expect(200);
    expect(tail.body.pendingHandoffSummary).toBe("Carry-forward summary text");
    const paged = await request(app).get("/api/sessions/fresh-session-2/messages-fast?before=10").expect(200);
    expect(paged.body.pendingHandoffSummary).toBeUndefined();

    // User sends during context-handoff reject with 409 instead of queueing on source.
    sessionManager.getSessionHold = vi.fn(() => "context-handoff" as const);
    const blockedSend = await request(app)
      .post("/api/chat")
      .send({ sessionId: "session-1", prompt: "Do not land on source" });
    expect(blockedSend.status).toBe(409);
  });

  it("POST /api/sessions/:id/fork with targetTaskId forwards options and does not inherit source tasks", async () => {
    const sessionManager = createMockSessionManager();
    const forkSpy = vi.fn(async (_sourceId: string, opts: { targetTaskId?: string | null; pinInMultiview?: boolean }) => ({
      sessionId: opts.targetTaskId === null ? "unlinked-fork" : "target-fork",
    }));
    sessionManager.forkSession = forkSpy;
    sessionManager.warmSession = vi.fn().mockResolvedValue(undefined);
    sessionManager.setSessionName = vi.fn().mockResolvedValue(undefined);
    const { app, ctx } = createTestApp({ sessionManager });
    const sourceTask = ctx.taskStore.createTask("Source task");
    const targetTask = ctx.taskStore.createTask("Target task");
    ctx.taskStore.linkSession(sourceTask.id, "source-1");

    const targeted = await request(app)
      .post("/api/sessions/source-1/fork")
      .send({ targetTaskId: targetTask.id, pinInMultiview: true });
    expect(targeted.status).toBe(202);
    const targetedDone = await waitForForkJob(app, targeted.body.job.id);
    expect(targetedDone.body).toMatchObject({ status: "succeeded", sessionId: "target-fork" });
    expect(forkSpy).toHaveBeenCalledWith("source-1", {
      targetTaskId: targetTask.id,
      pinInMultiview: true,
    });
    expect(ctx.taskStore.getTask(sourceTask.id)?.sessionIds).not.toContain("target-fork");

    const unlinked = await request(app)
      .post("/api/sessions/source-1/fork")
      .send({ targetTaskId: null, pinInMultiview: false });
    expect(unlinked.status).toBe(202);
    const unlinkedDone = await waitForForkJob(app, unlinked.body.job.id);
    expect(unlinkedDone.body).toMatchObject({ status: "succeeded", sessionId: "unlinked-fork" });
    expect(forkSpy).toHaveBeenLastCalledWith("source-1", {
      targetTaskId: null,
      pinInMultiview: false,
    });
    expect(ctx.taskStore.getTask(sourceTask.id)?.sessionIds).not.toContain("unlinked-fork");

    await request(app).post("/api/sessions/source-1/fork").send({ targetTaskId: "missing-task" }).expect(404);
    await request(app).post("/api/sessions/source-1/fork").send({ targetTaskId: "   " }).expect(400);
    await request(app).post("/api/sessions/source-1/fork").send({ pinInMultiview: "yes" }).expect(400);
  });
});
