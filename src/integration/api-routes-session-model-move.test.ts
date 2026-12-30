import { describe, expect, it, vi } from "vitest";
import { createMockSessionManager, createTestApp, makeTestDir, request } from "../test-support/api-routes.js";

const OLD = "model-old";
const NEW = "model-new";
const SESSIONS = {
  first: "11111111-1111-4111-8111-111111111111",
  second: "22222222-2222-4222-8222-222222222222",
  other: "33333333-3333-4333-8333-333333333333",
  archived: "44444444-4444-4444-8444-444444444444",
};

function createMoveApp(overrides: Record<string, unknown> = {}) {
  const models = new Map<string, string>([
    [SESSIONS.first, OLD],
    [SESSIONS.second, OLD],
    [SESSIONS.other, "model-other"],
    [SESSIONS.archived, OLD],
  ]);
  const setSessionModel = vi.fn(async (sessionId: string, model: string) => {
    models.set(sessionId, model);
    return { status: "applied" as const, model };
  });
  const unloadIdleSession = vi.fn(async (_sessionId: string, _reason: string) => true);
  const sessionManager = {
    ...createMockSessionManager(),
    listSessionsFromDisk: async (opts?: { includeArchived?: boolean }) => Object.entries(SESSIONS)
      .filter(([name]) => opts?.includeArchived || name !== "archived")
      .map(([name, sessionId]) => ({ sessionId, summary: `Chat ${name}` })),
    getSessionModelState: async (sessionId: string) => ({ model: models.get(sessionId), source: "events" as const }),
    listModels: async () => [{ id: NEW, name: "New" }],
    setSessionModel,
    unloadIdleSession,
    ...overrides,
  } as any;
  const testApp = createTestApp({ copilotHome: makeTestDir("model-move-api"), sessionManager });
  testApp.ctx.sessionMetaStore.setArchived(SESSIONS.archived, true);
  return { ...testApp, models, setSessionModel, unloadIdleSession };
}

async function waitForMoveToFinish(app: ReturnType<typeof createMoveApp>["app"]) {
  return vi.waitFor(async () => {
    const res = await request(app).get("/api/session-model-move");
    expect(res.body.job?.status).not.toBe("running");
    return res.body.job;
  });
}

describe("session model move routes", () => {

  it("previews a model move without edits, then moves only those chats and unloads them", async () => {
    const { app, models, setSessionModel, unloadIdleSession } = createMoveApp();

    const all = await request(app).get("/api/session-model-move/models?includeArchived=true").expect(200);
    expect(all.body.models[0]).toMatchObject({ model: OLD, sessionCount: 3 });
    const open = await request(app).get("/api/session-model-move/models").expect(200);
    expect(open.body.models[0]).toMatchObject({ model: OLD, sessionCount: 2 });

    const res = await request(app).post("/api/session-model-move").send({ fromModel: OLD, toModel: NEW, dryRun: true });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      dryRun: true,
      fromModel: OLD,
      toModel: NEW,
      sessions: [
        { sessionId: SESSIONS.first, title: "Chat first", busy: false },
        { sessionId: SESSIONS.second, title: "Chat second", busy: false },
      ],
    });
    expect(setSessionModel).not.toHaveBeenCalled();

    const started = await request(app).post("/api/session-model-move").send({ fromModel: OLD, toModel: NEW });
    expect(started.status).toBe(202);
    expect(started.body.job).toMatchObject({ status: "running", fromModel: OLD, toModel: NEW, total: 2 });

    const job = await waitForMoveToFinish(app);

    expect(job).toMatchObject({ status: "completed", processed: 2, counts: { moved: 2, failed: 0 } });
    expect(setSessionModel.mock.calls.map(([sessionId, model]) => [sessionId, model])).toEqual([
      [SESSIONS.first, NEW],
      [SESSIONS.second, NEW],
    ]);
    expect(unloadIdleSession.mock.calls.map(([sessionId]) => sessionId)).toEqual([SESSIONS.first, SESSIONS.second]);
    expect(models.get(SESSIONS.archived)).toBe(OLD);
    expect(models.get(SESSIONS.other)).toBe("model-other");

    const after = await request(app).get("/api/session-model-move/models").expect(200);
    expect(after.body).toMatchObject({ sessionCount: 3, unknownCount: 0 });
    expect(after.body.models).toEqual([
      { model: NEW, sessionCount: 2, busyCount: 0 },
      { model: "model-other", sessionCount: 1, busyCount: 0 },
    ]);

    const withArchived = { fromModel: OLD, toModel: NEW, includeArchived: true };
    const plan = await request(app).post("/api/session-model-move").send({ ...withArchived, dryRun: true }).expect(200);
    expect(plan.body.sessions).toMatchObject([{ sessionId: SESSIONS.archived }]);
    const inclusive = await request(app).post("/api/session-model-move").send(withArchived).expect(202);
    expect(inclusive.body.job).toMatchObject({ includeArchived: true, total: 1 });
    expect(await waitForMoveToFinish(app)).toMatchObject({ counts: { moved: 1 } });
    expect(models.get(SESSIONS.archived)).toBe(NEW);
    const stillOpen = await request(app).get("/api/session-model-move/models").expect(200);
    expect(stillOpen.body.models[0]).toMatchObject({ model: NEW, sessionCount: 2 });
  });

  it("excludes chats whose linked tasks are all archived by default, and includes them with includeArchived", async () => {
    const { app, ctx, models, setSessionModel } = createMoveApp();
    const activeTask = ctx.taskStore.createTask("Active work");
    const archivedTask = ctx.taskStore.createTask("Closed work");
    ctx.taskStore.updateTask(archivedTask.id, { status: "archived" });
    // Shared with an active task stays in the default scope; archived-task-only moves out of it.
    ctx.taskStore.linkSession(activeTask.id, SESSIONS.first);
    ctx.taskStore.linkSession(archivedTask.id, SESSIONS.first);
    ctx.taskStore.linkSession(archivedTask.id, SESSIONS.second);

    const open = await request(app).get("/api/session-model-move/models").expect(200);
    expect(open.body.models[0]).toMatchObject({ model: OLD, sessionCount: 1 });
    const all = await request(app).get("/api/session-model-move/models?includeArchived=true").expect(200);
    expect(all.body.models[0]).toMatchObject({ model: OLD, sessionCount: 3 });

    const plan = await request(app)
      .post("/api/session-model-move")
      .send({ fromModel: OLD, toModel: NEW, sessionIds: [SESSIONS.first, SESSIONS.second, SESSIONS.archived], dryRun: true })
      .expect(200);
    expect(plan.body.sessions).toMatchObject([{ sessionId: SESSIONS.first }]);

    await request(app).post("/api/session-model-move").send({ fromModel: OLD, toModel: NEW }).expect(202);
    expect(await waitForMoveToFinish(app)).toMatchObject({ counts: { moved: 1 } });
    expect(models.get(SESSIONS.first)).toBe(NEW);
    expect(models.get(SESSIONS.second)).toBe(OLD);
    expect(models.get(SESSIONS.archived)).toBe(OLD);

    await request(app).post("/api/session-model-move").send({ fromModel: OLD, toModel: NEW, includeArchived: true }).expect(202);
    expect(await waitForMoveToFinish(app)).toMatchObject({ includeArchived: true, total: 2, counts: { moved: 2 } });
    expect(setSessionModel.mock.calls.map(([id]) => id)).toEqual([SESSIONS.first, SESSIONS.second, SESSIONS.archived]);
    expect(models.get(SESSIONS.second)).toBe(NEW);
    expect(models.get(SESSIONS.archived)).toBe(NEW);
  });

  it("skips a chat whose task is archived after the move starts", async () => {
    let releaseFirst!: () => void;
    const firstSwitch = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const setSessionModel = vi.fn(async (_sessionId: string, model: string) => {
      await firstSwitch;
      return { status: "applied" as const, model };
    });
    const { app, ctx } = createMoveApp({ setSessionModel });
    const closingTask = ctx.taskStore.createTask("Closing work");
    ctx.taskStore.linkSession(closingTask.id, SESSIONS.second);

    await request(app).post("/api/session-model-move").send({ fromModel: OLD, toModel: NEW }).expect(202);
    await vi.waitFor(() => expect(setSessionModel).toHaveBeenCalledTimes(1));
    ctx.taskStore.updateTask(closingTask.id, { status: "archived" });
    releaseFirst();

    const job = await waitForMoveToFinish(app);
    expect(setSessionModel.mock.calls.map(([id]) => id)).toEqual([SESSIONS.first]);
    expect(job).toMatchObject({
      status: "completed",
      counts: { moved: 1, changed: 1 },
      results: [
        { sessionId: SESSIONS.first, outcome: "moved" },
        { sessionId: SESSIONS.second, outcome: "changed", detail: "Archived since the count" },
      ],
    });
  });

  it("includes Helm conversations, newest first, and leaves archived ones to includeArchived", async () => {
    const helmNew = "55555555-5555-4555-8555-555555555555";
    const helmArchived = "66666666-6666-4666-8666-666666666666";
    const { app, ctx, models, setSessionModel } = createMoveApp({
      listSessionsFromDisk: async () => [
        { sessionId: SESSIONS.first, summary: "Chat first", modifiedTime: "2026-01-03T00:00:00.000Z" },
        { sessionId: SESSIONS.second, summary: "Chat second", modifiedTime: "2026-01-01T00:00:00.000Z" },
        { sessionId: helmNew, modifiedTime: "2026-01-02T00:00:00.000Z" },
        { sessionId: helmArchived, modifiedTime: "2026-01-04T00:00:00.000Z" },
      ],
    });
    // An untitled Helm chat with no turns yet is still listed, and already on a model.
    ctx.helmStore!.create(helmNew, "2026-01-02T00:00:00.000Z");
    ctx.helmStore!.create(helmArchived, "2026-01-04T00:00:00.000Z");
    ctx.sessionMetaStore.setArchived(helmArchived, true);
    models.set(helmNew, OLD);
    models.set(helmArchived, OLD);

    const plan = await request(app).post("/api/session-model-move").send({ fromModel: OLD, toModel: NEW, dryRun: true }).expect(200);
    expect(plan.body.sessions.map((session: { sessionId: string }) => session.sessionId))
      .toEqual([SESSIONS.first, helmNew, SESSIONS.second]);

    await request(app).post("/api/session-model-move").send({ fromModel: OLD, toModel: NEW }).expect(202);
    expect(await waitForMoveToFinish(app)).toMatchObject({ counts: { moved: 3 } });
    expect(models.get(helmNew)).toBe(NEW);
    expect(models.get(helmArchived)).toBe(OLD);

    await request(app).post("/api/session-model-move").send({ fromModel: OLD, toModel: NEW, includeArchived: true }).expect(202);
    expect(await waitForMoveToFinish(app)).toMatchObject({ counts: { moved: 1 } });
    expect(setSessionModel.mock.calls.at(-1)?.[0]).toBe(helmArchived);
  });

  it("refuses a second move while one runs, and stops the running one on cancel", async () => {
    let releaseFirst!: () => void;
    const firstSwitch = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const setSessionModel = vi.fn(async (_sessionId: string, model: string) => {
      await firstSwitch;
      return { status: "applied" as const, model };
    });
    const { app } = createMoveApp({ setSessionModel });

    const started = await request(app).post("/api/session-model-move").send({ fromModels: [OLD, "model-other"], toModel: NEW });
    expect(started.status).toBe(202);
    await vi.waitFor(() => expect(setSessionModel).toHaveBeenCalledTimes(1));

    const second = await request(app).post("/api/session-model-move").send({ fromModel: "model-other", toModel: NEW });
    expect(second.status).toBe(409);
    expect(second.body.error).toMatch(/already running/);
    expect(second.body.job).toMatchObject({ id: started.body.job.id, status: "running" });

    await request(app).post("/api/session-model-move/cancel").send({ jobId: "older-job" }).expect(409);
    const cancelled = await request(app).post("/api/session-model-move/cancel").send({ jobId: started.body.job.id });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.job).toMatchObject({ status: "running", cancelRequested: true });

    releaseFirst();
    const job = await waitForMoveToFinish(app);
    expect(job).toMatchObject({ status: "cancelled", total: 3, processed: 1, counts: { moved: 1 } });
    const resume = { retryJobId: job.id, compact: false };
    await request(app).post("/api/session-model-move").send(resume).expect(202);
    expect(await waitForMoveToFinish(app)).toMatchObject({ fromModels: [OLD, "model-other"], counts: { moved: 3 } });
    await request(app).post("/api/session-model-move").send(resume).expect(400);
    expect(setSessionModel.mock.calls.map(([id]) => id)).toEqual([SESSIONS.first, SESSIONS.second, SESSIONS.other]);
  });

  it("rejects a request body it cannot use", async () => {
    const { app, setSessionModel } = createMoveApp();

    const missing = await request(app).post("/api/session-model-move").send({ fromModel: OLD });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toMatch(/toModel/);

    const same = await request(app).post("/api/session-model-move").send({ fromModel: OLD, toModel: OLD });
    expect(same.status).toBe(400);
    expect(same.body.error).toMatch(/must differ/);
    expect(setSessionModel).not.toHaveBeenCalled();
  });

  it("rejects a new model the runtime does not offer before touching any chat", async () => {
    const validateModelSelection = vi.fn(async () => ({ ok: false as const, error: `Model is not available: ${NEW}` }));
    const { app, setSessionModel } = createMoveApp({ validateModelSelection });

    const res = await request(app)
      .post("/api/session-model-move")
      .send({ fromModel: OLD, toModel: NEW, reasoningEffort: "high" });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe(`Model is not available: ${NEW}`);
    expect(validateModelSelection).toHaveBeenCalledWith({ model: NEW, reasoningEffort: "high" });
    expect(setSessionModel).not.toHaveBeenCalled();
    expect((await request(app).get("/api/session-model-move").expect(200)).body).toEqual({ job: null });
  });

  it("refuses to start or stop a move for another site's page", async () => {
    const { app, setSessionModel } = createMoveApp();

    const start = await request(app)
      .post("/api/session-model-move")
      .set("Sec-Fetch-Site", "cross-site")
      .send({ fromModel: OLD, toModel: NEW });
    const cancel = await request(app).post("/api/session-model-move/cancel").set("Sec-Fetch-Site", "cross-site");

    expect(start.status).toBe(403);
    expect(cancel.status).toBe(403);
    expect(setSessionModel).not.toHaveBeenCalled();
  });
});
