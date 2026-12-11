import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createTeamRunService } from "../team-run-service.js";
import { createTestApp } from "./test-app.js";
import { createSessionWatchStore } from "../session-watch-store.js";
import { teamOutcomeTool } from "../tools/team-outcome-tool.js";
import { NATIVE_INVOCATION } from "../agent-tools-mcp/adapter.js";
import { isolateStagingRuntimeState } from "../staging-seed-state.js";
import { teamUsage } from "../../shared/team-run.js";

function fixture(goal = "Start the team now and test the parser.") {
  const { db, ctx } = createTestApp();
  const taskId = ctx.taskStore.createTask("Parser").id;
  const lead = randomUUID(), worker = randomUUID(), messageId = randomUUID();
  for (const id of [lead, worker]) ctx.taskStore.linkSession(taskId, id);
  ctx.teamOutcomeStore!.configure(taskId, lead, 0);
  ctx.sessionWatchStore = createSessionWatchStore(db);
  const busy = new Set<string>();
  const m = ctx.sessionManager;
  Object.assign(m, {
    getEffectiveSessionCwd: () => process.cwd(), getSessionRunState: (id: string) => busy.has(id) ? "busy" : "idle",
    getSessionCreationState: async () => "present", getRuntimeWake: async () => "idle",
    getDeferDeliveryReadiness: () => ({ ready: true }), getExternalSessionUse: async () => ({ status: "available", inUse: [] }),
    getSessionContinuationState: () => ({ runningAgentCount: 0, runningCommandCount: 0, held: false }),
    canRequestElicitation: () => true,
  });
  m.askDecision = async () => [];
  m.requestElicitation = async () => ({ action: "accept", content: { teamPermission: "allow" } });
  const runs = ctx.teamRuns = createTeamRunService(db, ctx);
  const msg = runs.directMessage(lead, messageId, goal)!;
  busy.add(lead);
  msg.bind(() => busy.has(lead));
  msg.accepted();
  const token = runs.requestId(lead, taskId)!;
  const start = () => runs.start(lead, taskId, token, [worker], 0);
  const release = () => { msg.released(true); busy.delete(lead); };
  const done = new Promise<void>(resolve => {
    const unsubscribe = ctx.globalBus.subscribe(event => {
      if (event.taskId === taskId && runs.get(token)?.report) { unsubscribe(); resolve(); }
    });
  });
  return { runs, ctx, db, taskId, lead, worker, m, goal, messageId, token, busy, start, release, done };
}

it("binds a single bounded claim to the native lead, user message, task and eligible chats", async () => {
  const { runs, ctx, taskId, lead, worker, token, start, release, messageId, goal, m } = fixture();
  const other = ctx.taskStore.createTask("Other");
  const tool = teamOutcomeTool(ctx);
  const args = { action: "start", taskId, requestId: token, owners: [worker] };
  for (const caller of [{ sessionId: worker, [NATIVE_INVOCATION]: true }, { sessionId: lead },
    { sessionId: lead, [NATIVE_INVOCATION]: true, agentId: "delegated" }]) {
    await tool.handler(args, caller);
    expect(runs.latest(taskId)).toBeUndefined();
  }
  expect(runs.directMessage(worker, randomUUID(), goal)).toBeUndefined();
  await expect(runs.start(lead, other.id, token, [worker], 0)).rejects.toThrow();
  await expect(runs.start(lead, taskId, "stale", [worker], 0)).rejects.toThrow();
  await expect(runs.start(lead, taskId, token, [worker], 4)).rejects.toThrow();
  ctx.taskStore.linkSession(other.id, worker);
  await expect(start()).rejects.toThrow();
  ctx.taskStore.unlinkSession(other.id, worker);
  expect((await Promise.allSettled([start(), start()])).map(r => r.status)).toEqual(["fulfilled", "rejected"]);
  const send = m.runIdleTeamTurn = vi.fn(async () => false);
  runs.stop(taskId, token);
  release();
  await Promise.resolve();
  expect(send).not.toHaveBeenCalled();
  expect(runs.directMessage(lead, messageId, goal)).toBeUndefined();
  expect(ctx.taskHistoryStore!.countEntries(other.id)).toBe(0);
});

it.each(["plan", "declined", "late stop"])('cannot convert %s into dispatch permission', async condition => {
  const { start, runs, m, taskId, lead } = fixture("How would you test the parser?");
  if (condition === "plan") m.askDecision = async () => [{ name: "intent", kind: "choice", value: "passive", confidence: 1, tied: false, probabilities: [] }];
  if (condition === "declined") m.requestElicitation = async () => ({ action: "accept", content: { teamPermission: "automatic" } });
  const pending = start();
  if (condition === "late stop") runs.stopForSession(lead);
  await expect(pending).rejects.toThrow();
  await expect(start()).rejects.toThrow();
  expect(runs.latest(taskId)).toBeUndefined();
});

it.each(["pending question", "unknown", "held", "busy", "queue", "off", "handoff", "unlink", "defer", "archive", "expiry", "user stop", "snapshot"])('checks %s after reservation, before actual send', async condition => {
  const send = vi.fn(async () => null);
  const { runs, ctx, db, taskId, m, token, lead, start, release, busy, done } = fixture();
  m.runIdleTeamTurn = async (id, _prompt, _mid, gate) => {
    switch (condition) {
      case "pending question": m.getPendingUserInputCount = () => 1; break;
      case "unknown": m.getRuntimeWake = async () => "unknown"; break;
      case "held": m.getSessionContinuationState = () => ({ held: true, runningAgentCount: 0, runningCommandCount: 0 }); break;
      case "busy": m.isSessionBusy = () => true; break;
      case "queue": ctx.sessionWatchStore!.arm(id, "child", "session_watch"); break;
      case "off": ctx.teamOutcomeStore!.configure(taskId, null, 1); break;
      case "handoff":
        ctx.taskStore.linkSession(taskId, "replacement");
        ctx.teamOutcomeStore!.configure(taskId, "replacement", 1);
        ctx.teamOutcomeStore!.configure(taskId, id, 2); break;
      case "unlink": ctx.taskStore.unlinkSession(taskId, id); break;
      case "defer": ctx.taskStore.updateTask(taskId, { deferred: true }); break;
      case "archive": ctx.taskStore.updateTask(taskId, { status: "archived" }); break;
      case "expiry": vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(runs.get(token)!.expiresAt); break;
      case "user stop": runs.stopForSession(id); break;
      case "snapshot":
        db.exec("BEGIN IMMEDIATE");
        isolateStagingRuntimeState(db);
        db.exec("COMMIT");
        createTeamRunService(db, ctx);
        break;
    }
    await gate.probe();
    gate.check();
    busy.add(id);
    gate.claim();
    await send();
    return true;
  };
  try {
    await start();
    release();
    await done;
    expect(send).not.toHaveBeenCalled();
    expect(runs.get(token)?.attempts[1].status).toBe("held");
    if (condition === "pending question") expect(m.getPendingUserInputCount(lead)).toBe(1);
    expect(ctx.taskHistoryStore!.countEntries(taskId)).toBe(1);
  } finally { vi.useRealTimers(); }
});

it.each(["unknown", "withdrawn", "revised", "missing"])('preserves a gap after %s proof', async condition => {
  const { runs, ctx, taskId, m, token, lead, worker, start, release, busy, done } = fixture();
  const brief = { action: "assign", taskId, ownerId: worker, revision: 0, key: "parser", title: "Check parsing",
    kind: "tested", build: "parser-v1", method: "parser test", next: "Test quoting" } as const;
  ctx.teamOutcomeStore!.change(lead, brief);
  const dispatch = () => runs.project.act(lead, { action: "dispatch", taskId, key: "parser", revision: 1, next: "Test quoting" });
  m.runIdleTeamTurn = async (id, _prompt, _mid, gate) => {
    gate.check();
    busy.add(id);
    gate.claim();
    const a = runs.get(token)!.attempts.at(-1)!;
    if (a.role === "plan" || (a.id === "review-1" && condition === "missing")) dispatch();
    else if (id === lead) {
      expect(dispatch).toThrow();
      runs.project.act(lead, { action: "conclude", taskId, coverage: "gap", summary: "Missing parser test" });
    }
    if (id === worker && condition === "withdrawn") runs.stop(taskId, token, "parser");
    if (id === worker && condition === "revised") ctx.teamOutcomeStore!.change(lead, { ...brief, revision: 1, build: "parser-v2" });
    busy.delete(id);
    return id !== worker || condition !== "unknown";
  };
  await start();
  release();
  await done;
  const run = runs.get(token)!;
  expect(run.report).toMatchObject({ status: "attention", summary: "Missing parser test" });
  expect(run.items[0].state).toBe("gap");
  expect(teamUsage(run)).toEqual(condition === "missing" ? { workers: 2, turns: 6 } : { workers: 1, turns: 4 });
});
