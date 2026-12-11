import { describe, expect, it, vi } from "vitest";
import { createTestApp, request } from "../test-support/api-routes.js";

const sessionId = "22222222-2222-4222-8222-222222222222";

describe("completion report routes", () => {
  it("opts in a linked coordinator explicitly and refuses concurrent setup edits", async () => {
    const { app, ctx } = createTestApp();
    const { id } = ctx.taskStore.createTask("Review");
    const url = `/api/tasks/${id}/team-outcomes`;
    const enable = { coordinatorId: sessionId, version: 0 };
    await request(app).put(url).send({}).expect(400);
    await request(app).put(url).send(enable).expect(409);
    ctx.taskStore.linkSession(id, sessionId);
    expect((await request(app).get(url).expect(200)).body.coordinatorId).toBeNull();
    await request(app).put(url).send(enable).expect(200);
    await request(app).put(url).send({ coordinatorId: null, version: 0 }).expect(409);
    const snapshot = (await request(app).get(url).expect(200)).body;
    expect(snapshot).toMatchObject({ coordinatorId: sessionId, outcomes: [] });
    await request(app).put(url).send({ coordinatorId: null, version: snapshot.version }).expect(200);
    expect(ctx.teamOutcomeStore?.context(sessionId)).toEqual([]);
  });

  it("keeps review decisions across reads, retries and later reports without altering the evidence", async () => {
    const { app, ctx } = createTestApp();
    vi.spyOn(ctx.sessionManager, "listSessionsFromDisk").mockResolvedValue([{ sessionId, summary: "Weekend run" }]);
    const task = ctx.taskStore.createTask("Release check");
    ctx.taskStore.linkSession(task.id, sessionId);
    const store = ctx.completionReportStore!;
    const report = store.add({
      sessionId, taskId: task.id, status: "failed", summary: "Independent review", unverified: [],
      evidence: [
        { kind: "reviewed", claim: "Check omitted", ref: "history 12", result: "fail", reviewDecision: "Recheck?" },
        { kind: "reviewed", claim: "Output stale", ref: "history 17", result: "fail", reviewDecision: "Retry?" },
        { kind: "tested", claim: "Build passed", result: "pass" },
      ],
    });
    const url = "/api/home/review-findings";
    const findings = async () => (await request(app).get(url).expect(200)).body.findings;
    ctx.readStateStore.markRead(sessionId);
    store.add({ sessionId, status: "verified", summary: "Later work", unverified: [],
      evidence: [{ kind: "reviewed", claim: "Checked", result: "pass" }] });
    ctx.taskStore.updateTask(task.id, { muted: true });
    expect(await findings()).toEqual([]);
    ctx.taskStore.updateTask(task.id, { muted: false });
    expect(await findings()).toMatchObject([{ ...report.evidence[0], reportId: report.id, evidenceIndex: 0, taskId: task.id },
      { ...report.evidence[1], reportId: report.id, evidenceIndex: 1, sessionId }]);
    const acknowledge = (index: string) => request(app).post(`${url}/${report.id}/${index}/acknowledge`);
    await acknowledge("bad").expect(400);
    await acknowledge("2").expect(404);
    await acknowledge("0").expect(200);
    await acknowledge("0").expect(200);
    expect(await findings()).toMatchObject([{ evidenceIndex: 1 }]);
    await acknowledge("1").expect(200);
    expect(await findings()).toEqual([]);
    expect(store.listForTask(task.id)[0]).toEqual(report);
  });

  it("lists a chat's and a task's reports newest first", async () => {
    const { app, ctx } = createTestApp();
    const task = ctx.taskStore.createTask("Report host");
    const store = ctx.completionReportStore!;
    const report = (summary: string, createdAt: string) => store.add({
      sessionId, taskId: task.id, status: "verified", summary, createdAt,
      evidence: [{ kind: "tested", claim: "unit tests pass", result: "pass" }], unverified: [],
    });
    report("first", "2026-01-01T00:00:00.000Z");
    report("second", "2026-01-02T00:00:00.000Z");

    const bySession = await request(app).get(`/api/sessions/${sessionId}/completion-reports`).expect(200);
    expect(bySession.body.reports.map((entry: { summary: string }) => entry.summary)).toEqual(["second", "first"]);
    expect(bySession.body.reports[0].evidence).toEqual([{ kind: "tested", claim: "unit tests pass", result: "pass" }]);

    const byTask = await request(app).get(`/api/tasks/${task.id}/completion-reports`).expect(200);
    expect(byTask.body.reports).toHaveLength(2);
    expect((await request(app).get("/api/sessions/not-a-uuid/completion-reports")).status).toBe(400);
    expect((await request(app).get("/api/tasks/missing/completion-reports")).status).toBe(404);
  });
});
