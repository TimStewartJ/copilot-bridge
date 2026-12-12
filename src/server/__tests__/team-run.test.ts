import { expect, it, onTestFinished, vi } from "vitest";
import request from "supertest";
import { getBridgeToolDefinitions } from "../agent-tools-mcp/register.js";
import { NATIVE_INVOCATION } from "../agent-tools-mcp/adapter.js";
import { queueBootRecoveryPrompts, queueRestartRecoveryPrompts } from "../restart-resume.js";
import { createTeamRunService } from "../team-run-service.js";
import { buildBridgeContextSections } from "../session-context-block.js";
import { createTestApp } from "./test-app.js";

const failure = { resultType: "failure" };
type Sent = { id: string; prompt: string; mode: unknown };

function fixture() {
  const { app, ctx, db } = createTestApp();
  const taskId = ctx.taskStore.createTask("Parser").id;
  const lead = "lead-chat", worker = "worker-chat";
  for (const id of [lead, worker]) ctx.taskStore.linkSession(taskId, id);
  ctx.teamStore!.setCoordinator(taskId, lead);
  // The coordinator is in its own turn, the one that starts the run.
  const busy = new Set([lead]);
  const sent: Sent[] = [];
  const m = ctx.sessionManager;
  let recruits = 0;
  Object.assign(m, {
    isSessionBusy: (id: string) => busy.has(id),
    startWork: (id: string, prompt: string, _attachments: unknown, options?: { mode?: unknown }) => {
      if (busy.has(id)) throw new Error("Session is busy processing another message");
      busy.add(id);
      sent.push({ id, prompt, mode: options?.mode });
    },
    createTaskSession: vi.fn(async () => ({ sessionId: `recruit-${++recruits}` })),
  });
  const runs = ctx.teamRuns = createTeamRunService(db, ctx);
  onTestFinished(() => runs.shutdown());
  const tools = getBridgeToolDefinitions(ctx);
  const call = (name: string, sessionId: string, args: Record<string, unknown>, extra: object = { [NATIVE_INVOCATION]: true }) =>
    tools.find(t => t.name === name)!.handler(args, { sessionId, ...extra }) as Promise<any>;
  const team = (sessionId: string, action: string, fields: object = {}, extra?: object) =>
    call("task_outcomes", sessionId, { taskId, action, ...fields }, extra);
  const prove = (owner: string, key: string) => call("verify_complete", owner, { summary: "Checked the parser",
    evidence: [{ kind: "tested", claim: "Quoted fields parse", result: "pass", ref: "npm test" }], outcome: { taskId, key } });
  const idle = (...ids: string[]) => {
    for (const id of ids) {
      busy.delete(id);
      ctx.globalBus.emit({ type: "session:idle", sessionId: id });
    }
  };
  const turns = (id: string) => sent.filter(s => s.id === id);
  const brief = (key: string) => ctx.teamStore!.get(taskId, key);
  const run = () => runs.latest(taskId);
  // Started, with one brief assigned to the worker in the start turn.
  const started = async () => {
    await team(lead, "start", { goal: "Parse quoted CSV fields.", done: "Quoted fields parse in the test suite." });
    await team(lead, "assign", { key: "parse", ownerId: worker, title: "Quoted fields parse", next: "Add a test" });
    await vi.waitFor(() => expect(turns(worker)).toHaveLength(1));
  };
  return { app, ctx, db, taskId, lead, worker, busy, sent, runs, team, call, prove, idle, turns, brief, run, started };
}

it("starts one run per task, only from the coordinator chat's own native turn", async () => {
  const f = fixture();
  const goal = { goal: "Parse quoted CSV fields.", done: "Quoted fields parse." };
  for (const [id, extra] of [[f.worker, { [NATIVE_INVOCATION]: true }], [f.lead, {}],
    [f.lead, { [NATIVE_INVOCATION]: true, agentId: "helper" }]] as const) {
    expect(await f.team(id, "start", goal, extra)).toMatchObject(failure);
  }
  expect(f.run()).toBeUndefined();
  expect(await f.team(f.lead, "start", goal)).toMatchObject({ started: true });
  expect(await f.team(f.lead, "start", goal)).toMatchObject(failure);
});

it("needs a done condition to start, falls back to the task's, and shows it to the coordinator", async () => {
  const f = fixture();
  expect(await f.team(f.lead, "start", { goal: "Parse quoted CSV fields." })).toMatchObject(failure);
  f.ctx.taskStore.updateTask(f.taskId, { doneWhen: "All parser tests pass." });
  expect(await f.team(f.lead, "start", { goal: "Parse quoted CSV fields." })).toMatchObject({ started: true });
  expect(f.run()?.done).toBe("All parser tests pass.");
  f.idle(f.lead);
  await vi.waitFor(() => expect(f.turns(f.lead).at(-1)?.prompt).toContain("Done when: All parser tests pass."));
});

it("sends work assigned in the start turn at once and brings proof back for review and conclusion", async () => {
  const f = fixture();
  await f.started();
  const recruit = (await f.team(f.lead, "assign", { key: "docs", title: "Quoting is documented", next: "Write it up" })).brief.ownerId;
  await vi.waitFor(() => expect(f.turns(recruit)).toHaveLength(1));
  expect(f.sent.map(s => s.mode)).toEqual(["autopilot", "autopilot"]);
  expect(await f.team(f.lead, "conclude", { summary: "Done", coverage: "gap" })).toMatchObject(failure);
  expect(await f.prove(f.lead, "parse")).toMatchObject(failure);
  const { reportId } = await f.prove(f.worker, "parse");
  expect(await f.team(f.worker, "accept", { key: "parse" })).toMatchObject(failure);
  f.idle(f.worker, recruit, f.lead);
  await vi.waitFor(() => expect(f.turns(f.lead)).toHaveLength(1));
  expect(f.turns(f.lead)[0].prompt).toContain(reportId);
  expect(f.brief("parse")).toMatchObject({ state: "submitted", reportId });
  expect(f.brief("docs")).toMatchObject({ state: "returned" });
  expect(await f.team(f.lead, "accept", { key: "docs" })).toMatchObject(failure);
  await f.team(f.lead, "accept", { key: "parse" });
  expect(await f.team(f.lead, "conclude", { summary: "Quoting works.", coverage: "complete" })).toMatchObject(failure);
  await f.team(f.lead, "withdraw", { key: "docs" });
  expect(await f.team(f.lead, "conclude", { summary: "Quoting works.", coverage: "complete" })).toMatchObject({ concluded: true });
  expect(f.run()?.report).toMatchObject({ status: "complete", summary: "Quoting works." });
  expect(f.ctx.sessionMetaStore.isArchived(recruit)).toBe(true);
  expect(f.ctx.sessionMetaStore.isArchived(f.worker)).toBe(false);
  expect(f.ctx.taskHistoryStore!.listEntries(f.taskId).map(e => e.text)).toContain("Team run complete. 1/1 briefs accepted. Quoting works.");
});

it("runs a check in a fresh chat that sees none of the task's notes, history or the worker's claims", async () => {
  const f = fixture();
  await f.started();
  f.idle(f.worker, f.lead);
  await f.prove(f.worker, "parse");
  expect(await f.team(f.lead, "assign", { key: "recheck", ownerId: f.worker, verifies: "parse", title: "Recheck", next: "Rerun it." }))
    .toMatchObject(failure);
  f.ctx.taskStore.updateTask(f.taskId, { notes: "Worker says the live test passed." });
  const checker = (await f.team(f.lead, "assign", { key: "recheck", verifies: "parse", title: "Recheck", next: "Rerun it." })).brief.ownerId;
  expect(checker).toMatch(/^recruit-/);
  expect(await f.team(f.lead, "assign", { key: "other", ownerId: checker, title: "More", next: "Go." })).toMatchObject(failure);
  const block = buildBridgeContextSections(f.ctx, f.ctx.taskStore.getTask(f.taskId), null, undefined, [], checker)
    .map(s => s.content).join("\n");
  expect(block).not.toContain("live test passed");
  await vi.waitFor(() => expect(f.turns(checker).at(-1)?.prompt).toContain("independent checker"));
  expect(f.turns(checker).at(-1)?.prompt).not.toContain("live test passed");
});

it("flags a worker turn running 45+ minutes for review and stops it when the brief is withdrawn", async () => {
  const f = fixture();
  const abort = f.ctx.sessionManager.abortSession = vi.fn(async () => true);
  await f.started();
  f.idle(f.lead);
  expect(f.turns(f.lead)).toHaveLength(0);
  vi.setSystemTime(Date.now() + 46 * 60_000);
  onTestFinished(() => { vi.useRealTimers(); });
  f.ctx.globalBus.emit({ type: "task:changed", taskId: f.taskId });
  await vi.waitFor(() => expect(f.brief("parse")?.note).toContain("Running 45+ min"));
  await vi.waitFor(() => expect(f.turns(f.lead).at(-1)?.prompt).toContain("Running 45+ min"));
  await f.team(f.lead, "withdraw", { key: "parse" });
  expect(abort).toHaveBeenCalledWith(f.worker);
  expect(f.brief("parse")?.state).toBe("dropped");
});

it("marks only Bridge worker turns read and preserves user replies across turns", async () => {
  const f = fixture();
  const { sessionMetaStore: meta, readStateStore: reads } = f.ctx;
  const first = "2026-05-01T12:00:00.000Z", later = "2026-05-01T12:01:00.000Z";
  await f.started();
  meta.setLastVisibleActivityAt(f.worker, first);
  f.idle(f.worker, f.lead);
  await vi.waitFor(() => expect(f.turns(f.lead)).toHaveLength(1));
  expect(reads.getReadState()[f.worker]).toBe(first);

  await f.team(f.lead, "assign", { key: "parse", next: "Retry." });
  meta.setLastVisibleActivityAt(f.lead, later);
  f.idle(f.lead);
  await vi.waitFor(() => expect(f.turns(f.worker)).toHaveLength(2));
  expect(reads.isUnread(f.lead, later)).toBe(true);
  f.runs.onUserPrompt(f.worker);
  meta.setLastVisibleActivityAt(f.worker, later);
  f.idle(f.worker);
  await vi.waitFor(() => expect(f.turns(f.lead)).toHaveLength(2));
  expect(reads.isUnread(f.worker, later)).toBe(true);

  await f.team(f.lead, "assign", { key: "parse", next: "Check again." });
  await vi.waitFor(() => expect(f.turns(f.worker)).toHaveLength(3));
  f.idle(f.worker);
  await vi.waitFor(() => expect(f.brief("parse")?.state).toBe("returned"));
  expect(reads.isUnread(f.worker, later)).toBe(true);
});

it("archives a recruited chat that is still busy when the run ends once its turn finishes", async () => {
  const f = fixture();
  await f.started();
  const recruit = (await f.team(f.lead, "assign", { key: "docs", title: "Quoting is documented", next: "Write it up" })).brief.ownerId;
  await vi.waitFor(() => expect(f.turns(recruit)).toHaveLength(1));
  f.runs.stop(f.taskId);
  expect(f.ctx.sessionMetaStore.isArchived(recruit)).toBe(false);
  f.idle(recruit, f.worker);
  await vi.waitFor(() => expect(f.ctx.sessionMetaStore.isArchived(recruit)).toBe(true));
  expect(f.ctx.sessionMetaStore.isArchived(f.worker)).toBe(false);
});

it("reviews a mid-turn block once and resumes with the answer when the worker is free", async () => {
  const f = fixture();
  await f.started();
  await f.team(f.lead, "assign", { key: "docs", title: "Quoting is documented", next: "Write it up" });
  expect(await f.team(f.lead, "block", { key: "parse", question: "Which dialect?" })).toMatchObject(failure);
  await f.team(f.worker, "block", { key: "parse", question: "Which dialect?" });
  f.idle(f.lead);
  await vi.waitFor(() => expect(f.turns(f.lead)).toHaveLength(1));
  expect(f.turns(f.lead)[0].prompt).toMatch(/^Team review .*Which dialect\?/s);
  await f.team(f.lead, "assign", { key: "parse", next: "Use RFC 4180." });
  f.idle(f.worker, f.lead);
  await vi.waitFor(() => expect(f.turns(f.worker)).toHaveLength(2));
  expect(f.turns(f.worker)[1].prompt).toContain("Use RFC 4180.");
  expect(f.turns(f.lead)).toHaveLength(1);
});

it("waits for a busy or asking owner but returns an open brief when its owner is archived", async () => {
  const f = fixture();
  f.busy.add(f.worker);
  await f.team(f.lead, "start", { goal: "Check quoting.", done: "Quoting checked." });
  await f.team(f.lead, "assign", { key: "parse", ownerId: f.worker, title: "Check quoting", next: "Run tests." });
  f.idle(f.lead);
  await vi.waitFor(() => expect(f.run()?.waiting).toBe(f.worker));
  vi.spyOn(f.ctx.sessionManager, "getPendingUserInputCount").mockImplementation(id => id === f.worker ? 1 : 0);
  f.idle(f.worker);
  await new Promise(resolve => setImmediate(resolve));
  expect(f.brief("parse")?.state).toBe("open");
  expect(f.sent).toEqual([]);
  f.ctx.sessionMetaStore.setArchived(f.worker, true);
  f.ctx.globalBus.emit({ type: "session:archived", sessionId: f.worker });
  await vi.waitFor(() => expect(f.turns(f.lead)).toHaveLength(1));
  expect(f.brief("parse")?.state).toBe("returned");
  expect(f.turns(f.lead)[0].prompt).toMatch(/^Team review .*unavailable.*another chat.*withdraw/s);
  expect(f.run()?.waiting).toBeUndefined();
});

it("hands a job that ended without proof to the coordinator, checks in once, then waits without resending", async () => {
  const f = fixture();
  await f.started();
  f.idle(f.worker, f.lead);
  await vi.waitFor(() => expect(f.turns(f.lead)).toHaveLength(1));
  expect(f.brief("parse")?.state).toBe("returned");
  f.idle(f.lead);
  await vi.waitFor(() => expect(f.turns(f.lead)).toHaveLength(2));
  f.idle(f.lead);
  await vi.waitFor(() => expect(f.run()?.waiting).toBe(f.lead));
  expect(f.turns(f.worker)).toHaveLength(1);
  expect(f.turns(f.lead)).toHaveLength(2);
  expect(f.run()?.report).toBeUndefined();
});

it.each(["coordinator Stop", "card Stop", "coordination off", "closed task"])(
  "keeps running through task edits and a worker's Stop; ends on %s", async (end) => {
    const f = fixture();
    await f.started();
    f.ctx.taskStore.updateTask(f.taskId, { instructions: "Keep commits small.", cwd: process.cwd(), deferred: true });
    f.ctx.sessionMetaStore.setArchived(f.worker, true);
    await request(f.app).post(`/api/sessions/${f.worker}/abort`).expect(200);
    f.idle(f.worker);
    await vi.waitFor(() => expect(f.brief("parse")?.state).toBe("returned"));
    await f.ctx.sessionManager.abortSession(f.lead);
    expect(f.run()?.report).toBeUndefined();
    if (end === "coordinator Stop") await request(f.app).post(`/api/sessions/${f.lead}/abort`).expect(200);
    if (end === "card Stop") await request(f.app).post(`/api/tasks/${f.taskId}/team/stop`).expect(200);
    if (end === "coordination off") await request(f.app).put(`/api/tasks/${f.taskId}/team`).send({ coordinatorId: null }).expect(200);
    if (end === "closed task") f.ctx.taskStore.updateTask(f.taskId, { status: "archived" });
    await vi.waitFor(() => expect(f.run()?.report?.status).toBe("stopped"));
  });

it("reopens working briefs after a restart and sends each once, ahead of the chats' own recovery", async () => {
  const f = fixture();
  await f.started();
  const { deferredPromptStore, interruptedRunStore, globalBus } = f.ctx;
  f.runs.shutdown();
  interruptedRunStore!.markAccepted(f.lead, "normal");
  interruptedRunStore!.markAccepted(f.worker, "normal");
  queueRestartRecoveryPrompts({ deferredPromptStore: deferredPromptStore!, globalBus }, [
    { sessionId: f.worker, promptAccepted: true, attentionMode: "normal" }]);
  f.busy.clear();
  f.sent.length = 0;
  const boot = createTeamRunService(f.db, f.ctx);
  onTestFinished(() => boot.shutdown());
  boot.resumeAfterRestart();
  expect(queueBootRecoveryPrompts({ deferredPromptStore: deferredPromptStore!, globalBus }, interruptedRunStore!).resumed).toEqual([]);
  expect(deferredPromptStore!.listForSession(f.worker).filter(p => p.status === "pending")).toEqual([]);
  await vi.waitFor(() => expect(f.turns(f.worker)).toHaveLength(1));
  expect(f.turns(f.worker)[0].prompt).toContain("Interrupted by a Bridge restart");
  globalBus.emit({ type: "task:changed", taskId: f.taskId });
  await new Promise(resolve => setImmediate(resolve));
  expect(f.sent.map(s => s.id)).toEqual([f.worker]);
  f.ctx.isStaging = true;
  createTeamRunService(f.db, f.ctx).shutdown();
  expect(f.run()?.report?.status).toBe("interrupted");
});

it("loads briefs and runs saved by the earlier design and edits them in place", async () => {
  const f = fixture();
  const legacy = (key: string, revision: number, progress: object) => f.db.prepare(`INSERT INTO team_outcomes
    (taskId,key,revision,ownerId,title,build,method,kind,progressJson) VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(f.taskId, key, revision, f.worker, `Check ${key}`, "v1", "npm test", "tested", JSON.stringify(progress));
  legacy("done", 1, { state: "open", next: "Run" });
  legacy("done", 2, { state: "accepted", receipt: { reportId: "report-1", evidenceIndex: 0 }, reviewerId: f.lead });
  legacy("todo", 1, { state: "revised", next: "Retry the check" });
  legacy("ask", 1, { state: "blocked", blocker: "Need access", alternatives: "None", next: "Wait" });
  f.db.prepare("INSERT INTO team_runs(id,taskId,coordinatorId,active,data) VALUES(?,?,?,1,?)").run("old", f.taskId, f.lead,
    JSON.stringify({ id: "old", taskId: f.taskId, coordinatorId: f.lead, mode: "project", goal: "Old goal", startedAt: 1, items: [], attempts: [] }));
  const view = (await request(f.app).get(`/api/tasks/${f.taskId}/team`).expect(200)).body;
  expect(view.briefs).toMatchObject([{ key: "ask", state: "blocked", question: "Need access" },
    { key: "done", state: "accepted", reportId: "report-1" }, { key: "todo", state: "returned", next: "Retry the check" }]);
  expect(view.run).toMatchObject({ id: "old", goal: "Old goal" });
  f.runs.resumeAfterRestart();
  expect(f.run()?.report?.status).toBe("interrupted");
  await f.team(f.lead, "start", { goal: "Finish the checks.", done: "Checks pass." });
  await f.team(f.lead, "assign", { key: "todo", next: "Run it again" });
  await vi.waitFor(() => expect(f.sent.map(s => s.id)).toEqual([f.worker]));
  expect(f.db.prepare("SELECT COUNT(*) AS n FROM team_outcomes WHERE key='todo'").get()).toEqual({ n: 1 });
  expect(f.brief("done")?.state).toBe("accepted");
});
