import { describe, expect, it } from "vitest";
import type { ApiRouteTestState } from "../test-support/api-routes.js";
import { installApiRouteTestHooks, request } from "../test-support/api-routes.js";
import { createTriggerResultDelivery } from "../server/triggers/messages.js";

let app: ApiRouteTestState["app"];
let ctx: ApiRouteTestState["ctx"];

installApiRouteTestHooks((state) => {
  ({ app, ctx } = state);
});

const CHAT = "11111111-2222-4333-8444-555555555555";

describe("Trigger routes", () => {
  it("creates, lists, pauses, runs, cancels and deletes a task trigger", async () => {
    const task = ctx.taskStore.createTask("Ops");
    const created = await request(app).post("/api/triggers").send({
      name: "Daily review", prompt: "Review builds", then: "new_chat", taskId: task.id,
      cron: "0 8 * * 1-5", timezone: "UTC", modelTier: "preset2", keepChats: 3,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      name: "Daily review", then: "new_chat", taskId: task.id, status: "active",
      when: { kind: "cron", cron: "0 8 * * 1-5", timezone: "UTC" }, modelTier: "preset2", keepChats: 3,
      canRun: true, canPause: true,
    });
    const id = created.body.id;

    const listed = await request(app).get(`/api/triggers?taskId=${task.id}`);
    expect(listed.status).toBe(200);
    expect(listed.body.triggers.map((trigger: { id: string }) => trigger.id)).toEqual([id]);

    expect((await request(app).patch(`/api/triggers/${id}`).send({ active: false })).body).toMatchObject({ status: "paused", canResume: true });
    expect((await request(app).post(`/api/triggers/${id}/run`)).status).toBe(409);
    expect((await request(app).patch(`/api/triggers/${id}`).send({ active: true })).body).toMatchObject({ status: "active" });
    expect((await request(app).post(`/api/triggers/${id}/run`)).body).toMatchObject({ runNow: true, canRun: false });
    expect((await request(app).post(`/api/triggers/${id}/cancel`)).body).toMatchObject({ status: "cancelled", canReactivate: true });

    const chats = await request(app).get(`/api/triggers/${id}/chats`);
    expect(chats.body).toMatchObject({ sessions: [], total: 0 });

    expect((await request(app).delete(`/api/triggers/${id}`)).body).toEqual({ ok: true, id });
    expect((await request(app).get(`/api/triggers/${id}`)).status).toBe(404);
  });

  it("shows withheld results only in the owning chat without offering to replay them", async () => {
    const { body } = await request(app).post("/api/triggers").send({ prompt: "Watch", sessionId: CHAT, intervalSeconds: 600 }).expect(201);
    const outbox = ctx.deferredPromptStore!;
    const text = "Build passed.\nDetails: <sample>";
    const result = outbox.enqueueDelivery(createTriggerResultDelivery(
      { triggerId: body.id, parentSessionId: CHAT }, text, { continues: true },
    ));
    const peer = outbox.enqueueDelivery({ sessionId: CHAT, id: "peer:1", sourceId: "peer:1", prompt: "Update" });
    const path = `/api/sessions/${CHAT}`;
    await request(app).patch(path).send({ archived: true }).expect(200);
    const history = await request(app).get(`/api/triggers?sessionId=${CHAT}`).expect(200);
    expect(history.body.triggers[0]).toMatchObject({ status: "cancelled", canReactivate: false });
    expect(history.body.recentDeliveries).toMatchObject([
      { id: result.id, status: "cancelled", retirementReason: "archived", unconfirmed: false },
    ]);
    expect(outbox.get(peer.id)?.status).toBe("pending");
    await request(app).get(`${path}/trigger-deliveries/${peer.id}`).expect(404);
    await request(app).get(`/api/sessions/other/trigger-deliveries/${result.id}`).expect(404);
    await request(app).post(`/api/triggers/${body.id}/reactivate`).expect(409);
    await request(app).patch(path).send({ archived: false }).expect(200);
    expect((await request(app).get(`/api/triggers/${body.id}`)).body).toMatchObject({ status: "cancelled", canReactivate: true });
    await request(app).delete(`/api/triggers/${body.id}`).expect(200);
    await request(app).get(`${path}/trigger-deliveries/${result.id}`).expect(200, { text });
  });

  it("lists a chat's triggers with their runs and messages, and accepts an id the trigger had as a defer", async () => {
    const decision = { question: "Is a review requested?", notifyMessage: "Review needed." };
    const created = await request(app).post("/api/triggers").send({
      prompt: "Check the PR", then: "worker", sessionId: CHAT, intervalSeconds: 60, check: { command: ["status-cli"], fireOn: "exit_code" }, decision,
    });
    expect(created.status).toBe(201);
    const listed = await request(app).get(`/api/triggers?sessionId=${CHAT}`);
    expect(listed.body).toMatchObject({
      sessionId: CHAT,
      triggers: [{ id: created.body.id, then: "worker", check: { command: ["status-cli"], fireOn: "exit_code" }, decision }],
      recentRuns: [],
      recentDeliveries: [],
    });
    const url = `/api/triggers/interval_${created.body.id}`;
    expect((await request(app).patch(url).send({ name: "PR watch" })).body).toMatchObject({ name: "PR watch", decision });
    const replacement = { ...decision, question: "Did the requested change get accepted?" };
    expect((await request(app).patch(url).send({ decision: replacement })).body.decision).toEqual(replacement);
    expect((await request(app).patch(url).send({ intervalSeconds: 600, check: null })).status).toBe(400);
    const removed = await request(app).patch(url).send({ intervalSeconds: 600, check: null, decision: null });
    expect(removed.status).toBe(200);
    expect(removed.body).not.toHaveProperty("decision");
  });

  it.each([
    { name: "an unknown field", body: { prompt: "x", then: "worker", sessionId: CHAT, delaySeconds: 60, enabled: true }, error: /Unknown field/ },
    { name: "a rule the service enforces", body: { prompt: "x", then: "worker", sessionId: CHAT, delaySeconds: 60, check: { command: ["a"] } }, error: /cannot have a check/ },
  ])("rejects $name with 400", async ({ body, error }) => {
    const res = await request(app).post("/api/triggers").send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(error);
  });

  it("requires a chat or a task to list", async () => {
    expect((await request(app).get("/api/triggers")).status).toBe(400);
  });
});
