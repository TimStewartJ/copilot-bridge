import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createTeamRunService } from "../team-run-service.js";
import { createTestApp } from "./test-app.js";
import { createSessionWatchStore } from "../session-watch-store.js";
import { teamOutcomeTool } from "../tools/team-outcome-tool.js";
import { NATIVE_INVOCATION } from "../agent-tools-mcp/adapter.js";
import { isolateStagingRuntimeState } from "../staging-seed-state.js";
import { teamUsage } from "../../shared/team-run.js";
import { TeamConflict } from "../team-outcome-store.js";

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

it("leaves the start decision to the coordinator without any model check or form", async () => {
  const { start, runs, m, taskId, lead } = fixture("How would you test the parser?");
  const judge = m.askDecision = vi.fn(async () => []);
  const form = m.requestElicitation = vi.fn(async () => ({ action: "accept" as const, content: {} }));
  runs.stopForSession(lead);
  await expect(start()).rejects.toThrow();
  expect(runs.latest(taskId)).toBeUndefined();
  expect(judge).not.toHaveBeenCalled();
  expect(form).not.toHaveBeenCalled();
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
        ctx.isStaging = true;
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
  const waits = ["pending question", "unknown", "held", "busy", "queue"].includes(condition);
  await vi.waitFor(() => expect(runs.get(token)?.attempts[1]?.status).toBe("held"));
  if (waits) {
    // A chat that is only temporarily unavailable pauses the run instead of ending it.
    await vi.waitFor(() => expect(runs.get(token)?.waiting).toBe(lead));
    expect(runs.get(token)?.report).toBeUndefined();
    runs.stop(taskId, token);
  }
  await done;
  expect(send).not.toHaveBeenCalled();
  expect(runs.get(token)?.attempts.slice(1).map(a => a.status)).toEqual(["held"]);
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

async function cutOffDuringWork() {
  const f = fixture();
  const { runs, ctx, taskId, m, lead, worker, busy, start, release } = f;
  ctx.teamOutcomeStore!.change(lead, { action: "assign", taskId, ownerId: worker, revision: 0, key: "parser",
    title: "Check parsing", kind: "tested", build: "v1", method: "parser test", next: "Test quoting" });
  let cut!: () => void;
  const cutOff = new Promise<void>(resolve => { cut = resolve; });
  m.runIdleTeamTurn = async (id, _prompt, _mid, gate) => {
    gate.check(); busy.add(id); gate.claim();
    if (id === worker) { cut(); return new Promise<boolean>(() => {}); }
    runs.project.act(lead, { action: "dispatch", taskId, key: "parser", revision: 1, next: "Test quoting" });
    busy.delete(id);
    return true;
  };
  await start();
  release();
  await cutOff;
  // The old process is gone: its shutdown must leave the run for the next boot.
  runs.shutdown();
  // Graceful shutdown aborts every chat; that must not count as the user taking over.
  runs.stopForSession(f.worker);
  expect(runs.get(f.token)?.report).toBeUndefined();
  busy.clear();
  return f;
}

it("resumes a run after a restart, sending the cut-off job back to the lead instead of replaying it", async () => {
  const { ctx, db, taskId, m, lead, worker, busy, token, done } = await cutOffDuringWork();
  ctx.interruptedRunStore!.markAccepted(lead, "normal");
  const next = ctx.teamRuns = createTeamRunService(db, ctx);
  const seen: string[] = [];
  m.runIdleTeamTurn = async (id, _prompt, _mid, gate) => {
    gate.check(); busy.add(id); gate.claim();
    const run = next.get(token)!;
    seen.push(`${id === lead ? "lead" : "worker"}:${run.items[0].state}`);
    next.project.act(lead, { action: "conclude", taskId, coverage: "gap", summary: "Parser check interrupted" });
    busy.delete(id);
    return true;
  };
  next.resumeAfterRestart();
  await done;
  const run = next.get(token)!;
  expect(seen).toEqual(["lead:retry"]);
  expect(run.attempts.map(a => `${a.id}:${a.status}`))
    .toEqual(["request:returned", "plan-1:returned", "job:parser-1:unknown", "review-1:returned"]);
  expect(run.report).toMatchObject({ status: "attention", summary: "Parser check interrupted" });
  expect(ctx.interruptedRunStore!.list()).toEqual([]);
  expect(ctx.taskHistoryStore!.countEntries(taskId)).toBe(2);
});

it("leaves a run for the user when the Bridge restarts again soon after resuming it", async () => {
  const { ctx, db, m, token, done } = await cutOffDuringWork();
  db.prepare("UPDATE team_runs SET data=json_set(data,'$.resumedAt',?) WHERE id=?").run(Date.now(), token);
  const send = m.runIdleTeamTurn = vi.fn(async () => true);
  createTeamRunService(db, ctx).resumeAfterRestart();
  await done;
  expect(send).not.toHaveBeenCalled();
  expect(createTeamRunService(db, ctx).get(token)?.report?.status).toBe("interrupted");
});

it("waits for busy workers without starving the event loop, then sends each job once", async () => {
  const { runs, ctx, taskId, m, lead, worker, busy, release, token, done } = fixture();
  const second = randomUUID();
  ctx.taskStore.linkSession(taskId, second);
  for (const [key, ownerId] of [["a", worker], ["b", second]]) {
    ctx.teamOutcomeStore!.change(lead, { action: "assign", taskId, ownerId, key, revision: 0, title: "Check parser",
      kind: "tested", build: "v1", method: "parser-test", next: "Run" });
  }
  const sent: string[] = [];
  m.runIdleTeamTurn = async (id, _prompt, mid, gate) => {
    gate.check(); busy.add(id); gate.claim();
    sent.push(mid.slice(`team:${token}:`.length));
    const a = runs.get(token)!.attempts.at(-1)!;
    if (a.role === "plan") {
      for (const key of ["a", "b"]) runs.project.act(lead, { action: "dispatch", taskId, key, revision: 1, next: "Run" });
      busy.add(worker); busy.add(second);
    } else if (id === lead) runs.project.act(lead, { action: "conclude", taskId, coverage: "gap", summary: "Checked" });
    busy.delete(id);
    return true;
  };
  await runs.start(lead, taskId, token, [worker, second], 0);
  release();
  await vi.waitFor(() => expect(runs.get(token)?.waiting).toBeDefined());
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(sent).toEqual(["plan-1"]);
  for (const id of [worker, second]) {
    busy.delete(id);
    ctx.globalBus.emit({ type: "session:idle", sessionId: id });
  }
  await done;
  expect(sent.sort()).toEqual(["job:a-1", "job:b-1", "plan-1", "review-1"]);
  expect(runs.get(token)?.waiting).toBeUndefined();
});

it("retries a lead turn that was refused before sending under a fresh attempt id", async () => {
  const { runs, m, lead, taskId, busy, start, release, token, done } = fixture();
  let calls = 0;
  m.runIdleTeamTurn = async (id, _prompt, _mid, gate) => {
    if (calls++ === 0) throw new TeamConflict("Chat unavailable.");
    gate.check(); busy.add(id); gate.claim();
    if (runs.get(token)!.attempts.at(-1)!.role === "review") {
      runs.project.act(lead, { action: "conclude", taskId, coverage: "gap", summary: "Nothing assigned" });
    }
    busy.delete(id);
    return true;
  };
  await start();
  release();
  await done;
  expect(runs.get(token)?.attempts.map(a => `${a.id}:${a.status}`))
    .toEqual(["request:returned", "plan-1:held", "plan-2:returned", "review-1:returned"]);
});
it("lets a dispatched Autopilot worker use desktop, web, browser and sync subagents but not sends or handoffs", async () => {
  const { runs, ctx, taskId, m, lead, worker, busy, start, release, token, done } = fixture();
  ctx.teamOutcomeStore!.change(lead, { action: "assign", taskId, ownerId: worker, revision: 0, key: "play",
    title: "Check Play button", kind: "live", build: "v1", method: "desktop check", next: "Find Play" });
  const refusals: Array<string | undefined> = [];
  const modes: Array<string | undefined> = [];
  m.runIdleTeamTurn = async (id, _prompt, _mid, gate) => {
    gate.check(); busy.add(id); gate.claim();
    modes.push(gate.mode);
    if (runs.get(token)!.attempts.at(-1)!.role === "plan") {
      runs.project.act(lead, { action: "dispatch", taskId, key: "play", revision: 1, next: "Find Play" });
    } else if (id === worker) {
      refusals.push(gate.refusal("cua-list_windows", {}), gate.refusal("task", { mode: "sync" }),
        gate.refusal("web_fetch", {}), gate.refusal("browser_exec", {}),
        gate.refusal("session_send", {}), gate.refusal("task", { mode: "background" }), gate.refusal("browser_session_handoff", {}));
    } else runs.project.act(lead, { action: "conclude", taskId, coverage: "gap", summary: "Checked" });
    busy.delete(id);
    return true;
  };
  await start();
  release();
  await done;
  expect(refusals.slice(0, 4)).toEqual([undefined, undefined, undefined, undefined]);
  expect(refusals[4]).toMatch(/Not allowed/);
  expect(refusals[5]).toMatch(/sync subagents/);
  expect(refusals[6]).toMatch(/Not allowed/);
  expect(modes).toEqual(["interactive", "autopilot", "interactive"]);
});
it("archives the chats a run created when it ends, but not chats the user chose", async () => {
  const { runs, ctx, taskId, m, lead, worker, busy, release, token, done } = fixture();
  const fresh = randomUUID();
  m.createTaskSession = vi.fn(async () => ({ sessionId: fresh })) as unknown as typeof m.createTaskSession;
  m.runIdleTeamTurn = async (id, _prompt, _mid, gate) => {
    gate.check(); busy.add(id); gate.claim();
    if (runs.get(token)!.attempts.at(-1)!.role !== "plan") {
      runs.project.act(lead, { action: "conclude", taskId, coverage: "gap", summary: "Nothing assigned" });
    }
    busy.delete(id);
    return true;
  };
  await runs.start(lead, taskId, token, [worker], 1, true);
  release();
  await done;
  expect(runs.get(token)?.recruited).toEqual([fresh]);
  expect(ctx.sessionMetaStore.isArchived(fresh)).toBe(true);
  expect(ctx.sessionMetaStore.isArchived(worker)).toBe(false);
  expect(ctx.sessionMetaStore.isArchived(lead)).toBe(false);
});
it("mints a run request while a runtime signal is off and checks readiness at start instead", async () => {
  const { ctx, db, taskId, lead, worker, m } = fixture();
  const runs = createTeamRunService(db, ctx);
  m.getSessionContinuationState = () => ({ held: false, runningAgentCount: 0, runningCommandCount: 1 });
  const msg = runs.directMessage(lead, randomUUID(), "Start the team now.");
  expect(msg).toBeDefined();
  m.getSessionRunState = (id: string) => id === lead ? "busy" : "idle";
  msg!.bind(() => true);
  msg!.accepted();
  const token = runs.requestId(lead, taskId)!;
  await expect(runs.start(lead, taskId, token, [worker], 0)).rejects.toThrow(/active work/);
  m.getSessionContinuationState = () => ({ held: false, runningAgentCount: 0, runningCommandCount: 0 });
  ctx.taskStore.updateTask(taskId, { deferred: true });
  expect(runs.directMessage(lead, randomUUID(), "Start the team now.")).toBeUndefined();
  expect(runs.requestRefusal(lead)).toMatch(/Task or coordinator changed/);
});

it("keeps a run going when the user messages its chats; Stop in a worker ends only that turn", async () => {
  const { runs, ctx, taskId, m, lead, worker, busy, start, release, token, done } = fixture();
  ctx.teamOutcomeStore!.change(lead, { action: "assign", taskId, ownerId: worker, revision: 0, key: "parser",
    title: "Check parsing", kind: "tested", build: "v1", method: "parser test", next: "Test quoting" });
  m.runIdleTeamTurn = async (id, _prompt, _mid, gate) => {
    gate.check(); busy.add(id); gate.claim();
    const a = runs.get(token)!.attempts.at(-1)!;
    if (a.role === "plan") runs.project.act(lead, { action: "dispatch", taskId, key: "parser", revision: 1, next: "Test" });
    else if (id === worker) { runs.stopForSession(worker); runs.forgetRequest?.(worker); runs.forgetRequest?.(lead); }
    else runs.project.act(lead, { action: "conclude", taskId, coverage: "gap", summary: "Worker stopped" });
    busy.delete(id);
    return id !== worker;
  };
  await start();
  release();
  await done;
  expect(runs.get(token)?.report).toMatchObject({ status: "attention", summary: "Worker stopped" });
});
it("lets a worker ask the lead by blocking and resumes it on the lead's answer", async () => {
  const { runs, ctx, taskId, m, lead, worker, busy, start, release, token, done } = fixture();
  ctx.teamOutcomeStore!.change(lead, { action: "assign", taskId, ownerId: worker, revision: 0, key: "parser",
    title: "Check parsing", kind: "tested", build: "v1", method: "parser test", next: "Test quoting" });
  const briefs: string[] = [];
  m.runIdleTeamTurn = async (id, _prompt, _mid, gate) => {
    gate.check(); busy.add(id); gate.claim();
    const a = runs.get(token)!.attempts.at(-1)!;
    const o = ctx.teamOutcomeStore!.find(taskId, "parser")!;
    if (a.role === "plan") runs.project.act(lead, { action: "dispatch", taskId, key: "parser", revision: 1, next: "Test quoting" });
    else if (id === worker && o.revision === 1) {
      ctx.teamOutcomeStore!.change(worker, { action: "block", taskId, key: "parser", revision: 1,
        blocker: "Single or double quotes?", alternatives: "single, double", next: "Default to double" });
    } else if (id === worker) briefs.push(`${o.revision}:${"next" in o ? o.next : ""}`);
    else if (a.id === "review-1") runs.project.act(lead, { action: "dispatch", taskId, key: "parser", revision: 1, next: "Use double quotes." });
    else runs.project.act(lead, { action: "conclude", taskId, coverage: "gap", summary: "Answered" });
    busy.delete(id);
    return true;
  };
  await start();
  release();
  await done;
  expect(briefs).toEqual(["2:Use double quotes."]);
  expect(runs.get(token)?.attempts.map(a => a.id)).toEqual(["request", "plan-1", "job:parser-1", "review-1", "job:parser-2", "review-2"]);
});
it("reviews a finished job while a slow one is still running", async () => {
  vi.stubEnv("BRIDGE_TEAM_REVIEW_COALESCE_MS", "0");
  const { runs, ctx, taskId, m, lead, worker, busy, release, token, done } = fixture();
  const slow = randomUUID();
  ctx.taskStore.linkSession(taskId, slow);
  for (const [key, ownerId] of [["fast", worker], ["slow", slow]]) {
    ctx.teamOutcomeStore!.change(lead, { action: "assign", taskId, ownerId, key, revision: 0, title: "Check parser",
      kind: "tested", build: "v1", method: "parser-test", next: "Run" });
  }
  let finishSlow!: () => void;
  const slowDone = new Promise<void>(resolve => { finishSlow = resolve; });
  const order: string[] = [];
  m.runIdleTeamTurn = async (id, _prompt, mid, gate) => {
    gate.check(); busy.add(id); gate.claim();
    const attempt = mid.slice(`team:${token}:`.length);
    order.push(`start ${attempt}`);
    if (attempt === "plan-1") {
      for (const key of ["fast", "slow"]) runs.project.act(lead, { action: "dispatch", taskId, key, revision: 1, next: "Run" });
    } else if (attempt === "job:slow-1") {
      await slowDone;
    } else if (attempt === "review-1") {
      expect(() => runs.project.act(lead, { action: "conclude", taskId, coverage: "gap", summary: "Early" })).toThrow(/running/);
      finishSlow();
    } else if (attempt === "review-2") {
      runs.project.act(lead, { action: "conclude", taskId, coverage: "gap", summary: "Both returned" });
    }
    order.push(`end ${attempt}`);
    busy.delete(id);
    return true;
  };
  await runs.start(lead, taskId, token, [worker, slow], 0);
  release();
  await done;
  expect(order.indexOf("start review-1")).toBeLessThan(order.indexOf("end job:slow-1"));
  expect(runs.get(token)?.report?.summary).toBe("Both returned");
  expect(runs.get(token)?.attempts.map(a => a.id))
    .toEqual(["request", "plan-1", "job:fast-1", "job:slow-1", "review-1", "review-2"]);
  vi.unstubAllEnvs();
});
it("ends a failed run at once without starting jobs still waiting for their chat", async () => {
  vi.stubEnv("BRIDGE_TEAM_REVIEW_COALESCE_MS", "0");
  const { runs, ctx, taskId, m, lead, worker, busy, release, token, done } = fixture();
  const occupied = randomUUID();
  ctx.taskStore.linkSession(taskId, occupied);
  for (const [key, ownerId] of [["a", worker], ["b", occupied]]) {
    ctx.teamOutcomeStore!.change(lead, { action: "assign", taskId, ownerId, key, revision: 0, title: "Check parser",
      kind: "tested", build: "v1", method: "parser-test", next: "Run" });
  }
  const sent: string[] = [];
  m.runIdleTeamTurn = async (id, _prompt, mid, gate) => {
    gate.check(); busy.add(id); gate.claim();
    const attempt = mid.slice(`team:${token}:`.length);
    sent.push(attempt);
    if (attempt === "plan-1") {
      for (const key of ["a", "b"]) runs.project.act(lead, { action: "dispatch", taskId, key, revision: 1, next: "Run" });
      busy.add(occupied);
    }
    busy.delete(id);
    return attempt !== "review-1";
  };
  await runs.start(lead, taskId, token, [worker, occupied], 0);
  release();
  await done;
  expect(runs.get(token)?.report?.status).toBe("attention");
  busy.delete(occupied);
  ctx.globalBus.emit({ type: "session:idle", sessionId: occupied });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(sent).toEqual(["plan-1", "job:a-1", "review-1"]);
  vi.unstubAllEnvs();
});

it("numbers a resumed run's attempts past ids from the round-numbered scheme", async () => {
  const { ctx, db, taskId, m, lead, busy, token, done } = await cutOffDuringWork();
  db.prepare("UPDATE team_runs SET data=replace(data,'\"job:parser-1\"','\"job:parser-2\"') WHERE id=?").run(token);
  const next = ctx.teamRuns = createTeamRunService(db, ctx);
  m.runIdleTeamTurn = async (id, _prompt, _mid, gate) => {
    gate.check(); busy.add(id); gate.claim();
    const a = next.get(token)!.attempts.at(-1)!;
    if (a.id === "review-1") next.project.act(lead, { action: "dispatch", taskId, key: "parser", revision: 1, next: "Rerun" });
    if (a.id === "review-2") next.project.act(lead, { action: "conclude", taskId, coverage: "gap", summary: "Checked" });
    busy.delete(id);
    return true;
  };
  next.resumeAfterRestart();
  await done;
  expect(next.get(token)?.attempts.map(a => a.id)).toContain("job:parser-3");
  expect(next.get(token)?.report?.summary).toBe("Checked");
});