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

it("binds a single claim to the native lead, user message, task and eligible chats", async () => {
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
  await expect(runs.start(lead, taskId, token, [worker, worker], 0)).rejects.toThrow();
  await expect(runs.start(lead, taskId, token, [worker], -1)).rejects.toThrow();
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

it.each(["pending question", "unknown", "held", "busy", "queue", "off", "handoff", "unlink", "defer", "archive", "user stop", "snapshot"])('checks %s after reservation, before actual send', async condition => {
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
  await start();
  release();
  await done;
  expect(send).not.toHaveBeenCalled();
  expect(runs.get(token)?.attempts[1].status).toBe("held");
  if (condition === "pending question") expect(m.getPendingUserInputCount(lead)).toBe(1);
  expect(ctx.taskHistoryStore!.countEntries(taskId)).toBe(1);
});

it("runs a large roster across clock days and available slots, honoring Stop on a later pass", async () => {
  const { runs, ctx, taskId, lead, m, busy, token, release, done } = fixture();
  const owners = Array.from({ length: 6 }, () => randomUUID());
  owners.forEach((ownerId, i) => {
    ctx.taskStore.linkSession(taskId, ownerId);
    ctx.teamOutcomeStore!.change(lead, { action: "assign", taskId, ownerId, key: `job-${i}`, revision: 0,
      next: "Check", kind: "tested", title: "Check parser", build: "v1", method: "parser-test" });
  });
  const activity = m.getRuntimeActivity();
  activity.capacity.contexts.limit = 2;
  m.getRuntimeActivity = () => activity;
  const delivered = new Set<string>();
  let peak = 0, passes = 0;
  m.runIdleTeamTurn = async (id, _prompt, mid, gate) => {
    gate.check();
    busy.add(id);
    gate.claim();
    delivered.add(mid);
    peak = Math.max(peak, busy.size);
    if (id === lead) {
      const more = () => runs.project.act(lead, { action: "continue", taskId, next: "Check receipts", newChats: 1 });
      expect(more).toThrow(/permission/);
      for (let i = 0; i < owners.length; i++) {
        runs.project.act(lead, { action: "dispatch", taskId, key: `job-${i}`, revision: 1, next: "Inspect current checks" });
      }
      if (++passes === 5) runs.stop(taskId, token);
    }
    await Promise.resolve();
    busy.delete(id);
    return true;
  };
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await runs.start(lead, taskId, token, owners, 0);
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    release();
    await done;
    const run = runs.get(token)!;
    expect(run.report?.status).toBe("stopped");
    expect(peak).toBe(2);
    expect(teamUsage(run)).toEqual({ turns: 30, workers: 24 });
    expect(delivered.size).toBe(run.attempts.length - 1);
  } finally { vi.useRealTimers(); }
});

it("returns to an idle lead after an empty handoff without spinning on an unchanged checkpoint", async () => {
  const { runs, start, release, busy, m, token, done } = fixture();
  m.runIdleTeamTurn = async (id, _prompt, _mid, gate) => {
    gate.check(); busy.add(id); gate.claim(); busy.delete(id);
    return true;
  };
  await start();
  release();
  await done;
  expect(runs.get(token)?.report?.status).toBe("attention");
  expect(runs.get(token)?.attempts.map(a => a.id)).toEqual(["request", "plan-1", "review-1"]);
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
      expect(() => runs.project.act(lead, { action: "release", taskId, ownerId: worker })).toThrow();
      if (condition !== "missing") expect(dispatch).toThrow();
      expect(() => runs.project.act(lead, { action: "conclude", taskId, coverage: "complete", summary: "All checked" })).toThrow();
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
