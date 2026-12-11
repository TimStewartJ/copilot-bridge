import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createTeamRunService } from "../team-run-service.js";
import { createTestApp } from "./test-app.js";
import { createSessionWatchStore } from "../session-watch-store.js";
import { teamOutcomeTool } from "../tools/team-outcome-tool.js";
import { NATIVE_INVOCATION } from "../agent-tools-mcp/adapter.js";
import { isolateStagingRuntimeState } from "../staging-seed-state.js";
import { teamUsage, type TeamRun } from "../../shared/team-run.js";
import type { ProjectAction } from "../team-project.js";

type Turn = { id: string; attempt: string; run: TeamRun };
type Action<T = ProjectAction> = T extends unknown ? Omit<T, "taskId"> : never;
type Gate = Parameters<ReturnType<typeof createTestApp>["ctx"]["sessionManager"]["runIdleTeamTurn"]>[3];

function fixture() {
  const { db, ctx } = createTestApp();
  const taskId = ctx.taskStore.createTask("Parser").id;
  const lead = randomUUID(), worker = randomUUID();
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
  // The coordinator is in the turn that calls start.
  busy.add(lead);
  const runId = () => runs.latest(taskId)!.id;
  const idle = (id: string) => { busy.delete(id); ctx.globalBus.emit({ type: "session:idle", sessionId: id }); };
  const start = (owners: string[] = [worker], fresh = 0, canRecruit = false) =>
    runs.start(lead, taskId, "Test the parser.", owners, fresh, canRecruit);
  // The coordinator's own turn ends.
  const release = () => idle(lead);
  const act = (args: Action) => runs.project.act(lead, { taskId, ...args } as ProjectAction);
  const dispatch = (key: string, next = "Run", revision = 1, extra = {}) =>
    act({ action: "dispatch", key, revision, next, ...extra });
  const conclude = (summary: string, coverage: "complete" | "gap" = "gap") => act({ action: "conclude", coverage, summary });
  const assign = (key: string, ownerId: string = worker) => ctx.teamOutcomeStore!.change(lead, { action: "assign", taskId, ownerId,
    key, revision: 0, title: "Check parser", kind: "tested", build: "v1", method: "parser-test", next: "Run" });
  // Each Bridge turn runs the handler as a delivered turn; returning false means it did not finish.
  const script = (handler: (turn: Turn, gate: Gate) => unknown) => {
    m.runIdleTeamTurn = async (id, _prompt, mid, gate) => {
      await gate.probe();
      gate.check();
      busy.add(id);
      gate.claim();
      try {
        return await handler({ id, attempt: mid.slice(`team:${runId()}:`.length), run: runs.get(runId())! }, gate) !== false;
      } finally { idle(id); }
    };
  };
  const done = new Promise<void>(resolve => {
    const unsubscribe = ctx.globalBus.subscribe(event => {
      if (event.taskId === taskId && runs.latest(taskId)?.report) { unsubscribe(); resolve(); }
    });
  });
  const ids = () => runs.get(runId())!.attempts.map(a => a.id);
  return { runs, ctx, db, taskId, lead, worker, m, runId, busy, idle, start, release, act, dispatch, conclude, assign, script, done, ids };
}

it("starts one run only from the native coordinator's own turn, with its goal, on its task and eligible chats", async () => {
  const { runs, ctx, taskId, lead, worker, start, m } = fixture();
  const other = ctx.taskStore.createTask("Other");
  const tool = teamOutcomeTool(ctx);
  const judge = m.askDecision = vi.fn(async () => []);
  const form = m.requestElicitation = vi.fn(async () => ({ action: "accept" as const, content: {} }));
  const args = { action: "start", taskId, goal: "Run the plan we discussed: test quoting and commas.", owners: [worker] };
  for (const caller of [{ sessionId: worker, [NATIVE_INVOCATION]: true }, { sessionId: lead },
    { sessionId: lead, [NATIVE_INVOCATION]: true, agentId: "delegated" }]) {
    await tool.handler(args, caller);
    expect(runs.latest(taskId)).toBeUndefined();
  }
  await expect(runs.start(lead, other.id, "Test", [worker], 0)).rejects.toThrow();
  await expect(runs.start(lead, taskId, " ", [worker], 0)).rejects.toThrow(/goal/);
  await expect(runs.start(lead, taskId, "Test", [worker, worker], 0)).rejects.toThrow();
  await expect(runs.start(lead, taskId, "Test", [worker], -1)).rejects.toThrow();
  ctx.taskStore.linkSession(other.id, worker);
  await expect(start()).rejects.toThrow();
  ctx.taskStore.unlinkSession(other.id, worker);
  m.getSessionContinuationState = () => ({ held: false, runningAgentCount: 0, runningCommandCount: 1 });
  await expect(start()).rejects.toThrow(/active work/);
  m.getSessionContinuationState = () => ({ held: false, runningAgentCount: 0, runningCommandCount: 0 });
  ctx.taskStore.updateTask(taskId, { deferred: true });
  await expect(start()).rejects.toThrow(/Task or coordinator changed/);
  ctx.taskStore.updateTask(taskId, { deferred: false });
  expect(runs.latest(taskId)).toBeUndefined();
  const send = m.runIdleTeamTurn = vi.fn(async () => false);
  expect(await tool.handler(args, { sessionId: lead, [NATIVE_INVOCATION]: true })).toMatchObject({ started: true, participants: [worker] });
  const run = runs.latest(taskId)!;
  expect(run.goal).toBe(args.goal);
  await expect(start()).rejects.toThrow(/already active/);
  runs.stop(taskId, run.id);
  expect(send).not.toHaveBeenCalled();
  expect(judge).not.toHaveBeenCalled();
  expect(form).not.toHaveBeenCalled();
  expect(ctx.taskHistoryStore!.countEntries(other.id)).toBe(0);
});

it.each(["pending question", "unknown", "held", "busy", "queue", "off", "handoff", "unlink", "defer", "archive", "user stop", "snapshot"])('checks %s before sending a turn', async condition => {
  const send = vi.fn(async () => null);
  const { runs, ctx, db, taskId, m, runId, lead, start, release, busy, done } = fixture();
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
  if (["pending question", "unknown", "held", "busy", "queue"].includes(condition)) {
    // A chat that is only temporarily unavailable pauses the run instead of ending it.
    await vi.waitFor(() => expect(runs.get(runId())?.waiting).toBe(lead));
    expect(runs.get(runId())?.report).toBeUndefined();
    runs.stop(taskId, runId());
  }
  await done;
  expect(send).not.toHaveBeenCalled();
  expect(runs.get(runId())?.attempts).toEqual([]);
  if (condition === "pending question") expect(m.getPendingUserInputCount(lead)).toBe(1);
  expect(ctx.taskHistoryStore!.countEntries(taskId)).toBe(1);
});

it("launches jobs the coordinator dispatches in its starting turn without waiting for it or a plan turn", async () => {
  const { lead, worker, start, release, dispatch, conclude, assign, script, done, busy, ids, runs, runId } = fixture();
  assign("parser");
  script(async ({ id }) => { if (id === lead) await conclude("Checked"); });
  await start();
  await dispatch("parser", "Test quoting");
  await vi.waitFor(() => expect(ids()).toContain("job:parser-1"));
  expect(busy.has(lead)).toBe(true);
  expect(runs.get(runId())?.attempts.find(a => a.ownerId === worker)?.note).toBe("Test quoting");
  release();
  await done;
  expect(ids()).toEqual(["job:parser-1", "review-1"]);
  expect(runs.get(runId())?.report?.summary).toBe("Checked");
});

it("plans only when nothing is dispatched, and stops on repeated empty handoffs", async () => {
  const { runs, start, release, script, runId, done, ids } = fixture();
  script(() => true);
  await start();
  release();
  await done;
  expect(runs.get(runId())?.report?.status).toBe("attention");
  expect(ids()).toEqual(["plan-1", "review-1"]);
});

it.each(["stopped", "withdrawn", "revised", "missing"])('keeps a gap after %s proof', async condition => {
  const { runs, ctx, taskId, lead, worker, start, release, act, dispatch, conclude, assign, script, runId, done } = fixture();
  assign("parser");
  script(async ({ id, attempt }) => {
    if (attempt === "plan-1" || (attempt === "review-1" && condition === "missing")) await dispatch("parser");
    else if (id === lead) {
      await expect(act({ action: "release", ownerId: worker })).rejects.toThrow();
      if (condition !== "missing") await expect(dispatch("parser")).rejects.toThrow();
      await expect(conclude("All checked", "complete")).rejects.toThrow();
      await conclude("Missing parser test");
    }
    if (id !== worker) return;
    // Stop in a worker chat ends only that job.
    if (condition === "stopped") runs.stopForSession(worker);
    if (condition === "withdrawn") runs.stop(taskId, runId(), "parser");
    if (condition === "revised") ctx.teamOutcomeStore!.change(lead, { action: "assign", taskId, ownerId: worker, key: "parser",
      revision: 1, title: "Check parser", kind: "tested", build: "v2", method: "parser-test", next: "Run" });
    return condition !== "stopped";
  });
  await start();
  release();
  await done;
  const run = runs.get(runId())!;
  expect(run.report).toMatchObject({ status: "attention", summary: "Missing parser test" });
  expect(run.items[0].state).toBe("gap");
  expect(teamUsage(run)).toEqual(condition === "missing" ? { workers: 2, turns: 5 } : { workers: 1, turns: 3 });
});

it("reviews a finished job while a slow one is still running", async () => {
  vi.stubEnv("BRIDGE_TEAM_REVIEW_COALESCE_MS", "0");
  const { ctx, taskId, worker, start, release, dispatch, conclude, assign, script, runs, runId, done, ids } = fixture();
  const slow = randomUUID();
  ctx.taskStore.linkSession(taskId, slow);
  assign("fast");
  assign("slow", slow);
  let finishSlow!: () => void;
  const slowDone = new Promise<void>(resolve => { finishSlow = resolve; });
  const order: string[] = [];
  script(async ({ attempt }) => {
    order.push(`start ${attempt}`);
    if (attempt === "plan-1") for (const key of ["fast", "slow"]) await dispatch(key);
    else if (attempt === "job:slow-1") await slowDone;
    else if (attempt === "review-1") {
      await expect(conclude("Early")).rejects.toThrow(/running/);
      finishSlow();
    } else if (attempt === "review-2") await conclude("Both returned");
    order.push(`end ${attempt}`);
  });
  await start([worker, slow]);
  release();
  await done;
  expect(order.indexOf("start review-1")).toBeLessThan(order.indexOf("end job:slow-1"));
  expect(runs.get(runId())?.report?.summary).toBe("Both returned");
  expect(ids().sort()).toEqual(["job:fast-1", "job:slow-1", "plan-1", "review-1", "review-2"]);
  vi.unstubAllEnvs();
});

it("lets a worker ask the lead by blocking and resumes it on the lead's answer", async () => {
  const { ctx, taskId, worker, start, release, dispatch, conclude, assign, script, done, ids } = fixture();
  assign("parser");
  const briefs: string[] = [];
  script(async ({ id, attempt }) => {
    const o = ctx.teamOutcomeStore!.find(taskId, "parser")!;
    if (attempt === "plan-1") await dispatch("parser", "Test quoting");
    else if (id === worker && o.revision === 1) {
      ctx.teamOutcomeStore!.change(worker, { action: "block", taskId, key: "parser", revision: 1,
        blocker: "Single or double quotes?", alternatives: "single, double", next: "Default to double" });
    } else if (id === worker) briefs.push(`${o.revision}:${"next" in o ? o.next : ""}`);
    else if (attempt === "review-1") await dispatch("parser", "Use double quotes.");
    else await conclude("Answered");
  });
  await start();
  release();
  await done;
  expect(briefs).toEqual(["2:Use double quotes."]);
  expect(ids()).toEqual(["plan-1", "job:parser-1", "review-1", "job:parser-2", "review-2"]);
});

it("keeps pending sends within free runtime slots and sends each job once", async () => {
  const { ctx, taskId, m, lead, start, release, dispatch, conclude, assign, script, done, ids } = fixture();
  const owners: string[] = Array.from({ length: 6 }, () => randomUUID());
  owners.forEach((ownerId, i) => {
    ctx.taskStore.linkSession(taskId, ownerId);
    assign(`job-${i}`, ownerId);
  });
  const activity = m.getRuntimeActivity();
  activity.capacity.contexts.limit = 2;
  m.getRuntimeActivity = () => activity;
  const held: Array<() => void> = [];
  let peak = 0;
  m.getRuntimeWake = async id => {
    if (owners.includes(id)) {
      await new Promise<void>(resolve => { peak = Math.max(peak, held.push(resolve)); });
    }
    return "idle";
  };
  script(async ({ id }) => {
    if (id === lead) await conclude("Checked").catch(() => undefined);
  });
  await start(owners);
  for (let i = 0; i < owners.length; i++) await dispatch(`job-${i}`);
  await vi.waitFor(() => expect(held).toHaveLength(2));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(held).toHaveLength(2);
  release();
  const pump = setInterval(() => held.splice(0).forEach(resolve => resolve()), 1);
  try { await done; } finally { clearInterval(pump); }
  expect(peak).toBeLessThanOrEqual(2);
  expect(ids().filter(id => id.startsWith("job:")).sort()).toEqual(owners.map((_, i) => `job:job-${i}-1`));
});

it("lets a dispatched Autopilot worker use desktop, web, browser and sync subagents but not sends or handoffs", async () => {
  const { lead, worker, start, release, dispatch, conclude, assign, script, done } = fixture();
  assign("play");
  const refusals: Array<string | undefined> = [];
  const modes: Array<string | undefined> = [];
  script(async ({ id, attempt }, gate) => {
    modes.push(gate.mode);
    if (attempt === "plan-1") await dispatch("play", "Find Play");
    else if (id === worker) {
      refusals.push(gate.refusal("cua-list_windows", {}), gate.refusal("task", { mode: "sync" }),
        gate.refusal("web_fetch", {}), gate.refusal("browser_exec", {}),
        gate.refusal("session_send", {}), gate.refusal("task", { mode: "background" }), gate.refusal("browser_session_handoff", {}),
        gate.refusal("task_outcomes", { action: "accept", key: "play" }));
    } else if (id === lead) await conclude("Checked");
  });
  await start();
  release();
  await done;
  expect(refusals.slice(0, 4)).toEqual([undefined, undefined, undefined, undefined]);
  expect(refusals[4]).toMatch(/Not allowed/);
  expect(refusals[5]).toMatch(/sync subagents/);
  expect(refusals[6]).toMatch(/Not allowed/);
  expect(refusals[7]).toMatch(/assigned brief/);
  expect(modes).toEqual(["interactive", "autopilot", "interactive"]);
});

it("recruits new chats before start returns and archives them when the run ends, but not chats the user chose", async () => {
  const { runs, ctx, m, worker, lead, start, release, conclude, script, runId, done } = fixture();
  const fresh = randomUUID();
  m.createTaskSession = vi.fn(async () => ({ sessionId: fresh })) as unknown as typeof m.createTaskSession;
  script(async ({ attempt }) => { if (attempt !== "plan-1") await conclude("Nothing assigned"); });
  expect((await start([worker], 1, true)).participants).toEqual([worker, fresh]);
  release();
  await done;
  expect(runs.get(runId())?.recruited).toEqual([fresh]);
  expect(ctx.sessionMetaStore.isArchived(fresh)).toBe(true);
  expect(ctx.sessionMetaStore.isArchived(worker)).toBe(false);
  expect(ctx.sessionMetaStore.isArchived(lead)).toBe(false);
});

async function cutOffDuringWork() {
  const f = fixture();
  f.assign("parser");
  let cut!: () => void;
  const cutOff = new Promise<void>(resolve => { cut = resolve; });
  f.script(({ id }) => {
    if (id !== f.worker) return;
    cut();
    return new Promise<boolean>(() => {});
  });
  await f.start();
  await f.dispatch("parser", "Test quoting");
  await cutOff;
  // The old process is gone: its shutdown must leave the run for the next boot.
  f.runs.shutdown();
  // Graceful shutdown aborts every chat; that must not count as the user taking over.
  f.runs.stopForSession(f.lead);
  expect(f.runs.get(f.runId())?.report).toBeUndefined();
  f.busy.clear();
  return f;
}

it("reopens a cut-off job after a restart and tells the lead, numbering past older attempt ids", async () => {
  const { ctx, db, taskId, m, lead, worker, busy, runId, done } = await cutOffDuringWork();
  db.prepare("UPDATE team_runs SET data=replace(data,'\"job:parser-1\"','\"job:parser-2\"') WHERE id=?").run(runId());
  ctx.interruptedRunStore!.markAccepted(lead, "normal");
  const next = ctx.teamRuns = createTeamRunService(db, ctx);
  m.runIdleTeamTurn = async (id, _prompt, _mid, gate) => {
    gate.check(); busy.add(id); gate.claim();
    if (id === lead) {
      await next.project.act(lead, { action: "conclude", taskId, coverage: "gap", summary: "Parser check interrupted" })
        .catch(() => undefined);
    }
    busy.delete(id);
    ctx.globalBus.emit({ type: "session:idle", sessionId: id });
    return true;
  };
  next.resumeAfterRestart();
  await done;
  const run = next.get(runId())!;
  const resent = run.attempts.find(a => a.id === "job:parser-3");
  expect(resent).toMatchObject({ ownerId: worker, status: "returned", note: expect.stringMatching(/restart/) });
  expect(run.attempts.find(a => a.id === "job:parser-2")?.status).toBe("unknown");
  expect(run.attempts.find(a => a.ownerId === undefined)).toMatchObject({ role: "review", note: expect.stringMatching(/restarted/) });
  expect(run.report).toMatchObject({ status: "attention", summary: "Parser check interrupted" });
  expect(ctx.interruptedRunStore!.list()).toEqual([]);
  expect(ctx.taskHistoryStore!.countEntries(taskId)).toBe(2);
});

it("leaves a run for the user when the Bridge restarts again soon after resuming it", async () => {
  const { ctx, db, m, runId, done } = await cutOffDuringWork();
  db.prepare("UPDATE team_runs SET data=json_set(data,'$.resumedAt',?) WHERE id=?").run(Date.now(), runId());
  const send = m.runIdleTeamTurn = vi.fn(async () => true);
  createTeamRunService(db, ctx).resumeAfterRestart();
  await done;
  expect(send).not.toHaveBeenCalled();
  expect(createTeamRunService(db, ctx).get(runId())?.report?.status).toBe("interrupted");
});
