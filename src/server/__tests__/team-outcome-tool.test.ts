import { expect, it, vi } from "vitest";
import { getBridgeToolDefinitions } from "../agent-tools-mcp/register.js";
import { createCompletionReportStore } from "../completion-report-store.js";
import { openDatabase } from "../db.js";
import { createTaskHistoryStore } from "../task-history-store.js";
import { createTaskStore } from "../task-store.js";
import { createTeamOutcomeStore } from "../team-outcome-store.js";
import { makeTestDir, createTestBus } from "./helpers.js";
import { createTestApp } from "./test-app.js";
import { buildBridgeContextSections } from "../session-context-block.js";
import { TEAM_ROLE_GUIDANCE } from "../../shared/team-outcomes.js";

it("replaces only the participating chat's task-state guidance on handoff and off", () => {
  const { ctx } = createTestApp();
  const task = ctx.taskStore.createTask("Guide");
  const team = ctx.teamOutcomeStore!;
  for (const id of ["editor", "maps", "times", "other"]) ctx.taskStore.linkSession(task.id, id);
  const context = (id: string) => buildBridgeContextSections(ctx, task, null, undefined, [], id);
  const [base, ...rest] = context("editor");
  team.configure(task.id, "editor", 0);
  for (const key of ["maps", "times"]) {
    team.change("editor", { taskId: task.id, key, revision: 0, ownerId: key, title: key,
      kind: "sourced", build: "v1", method: "guide", next: "Inspect source", action: "assign" });
  }
  const [lead, ...unchanged] = context("editor");
  expect(unchanged).toEqual(rest);
  expect(lead.content).toContain(TEAM_ROLE_GUIDANCE.coordinator);
  expect(lead.content).toContain("coordination via playbook_select");
  expect(context("maps")[0].content).not.toContain("playbook_select");
  expect(lead.content).toContain('"key":"times"');
  expect(lead.content).toContain('"key":"maps"');
  expect(context("maps")[0].content).toContain(TEAM_ROLE_GUIDANCE.owner);
  expect(context("maps")[0].content).not.toContain('"key":"times"');
  expect(context("other")[0]).toEqual(base);
  team.configure(task.id, "maps", 1);
  expect(context("editor")[0]).toEqual(base);
  expect(context("maps")[0].content).toContain(TEAM_ROLE_GUIDANCE.coordinator);
  expect(() => team.change("editor", { taskId: task.id, key: "times", revision: 1, action: "withdraw", reason: "Moved" })).toThrow(/coordinator/);
  team.configure(task.id, null, 2);
  expect(context("maps")[0]).toEqual(base);
  expect(context("times")[0]).toEqual(base);
});

it("isolates proof by task and brief, without steering a busy owner or dropping its pending question", async () => {
  const dir = makeTestDir("team");
  let db = openDatabase(dir);
  try {
    const reports = createCompletionReportStore(db);
    const history = createTaskHistoryStore(db);
    const team = createTeamOutcomeStore(db, reports);
    const tasks = createTaskStore(db, createTestBus());
    const { ctx } = createTestApp({ taskStore: tasks, teamOutcomeStore: team, completionReportStore: reports, taskHistoryStore: history });
    const owner = "worker", lead = "coordinator";
    const other = tasks.createTask("Unrelated").id;
    const taskId = tasks.createTask("Release").id;
    tasks.linkSession(other, owner);
    for (const id of [lead, owner]) tasks.linkSession(taskId, id);
    const tools = getBridgeToolDefinitions(ctx);
    const call = (toolName: string, sessionId: string, args: object, agentId?: string) =>
      tools.find(t => t.name === toolName)!.handler({ ...args }, { sessionId, agentId }) as Promise<any>;
    const edit = (args: object, id = lead, sub?: string) => call("task_outcomes", id, { taskId, ...args }, sub);
    const assign = { action: "assign", key: "pair", ownerId: owner, title: "Both screens agree", revision: 0,
      build: "one", method: "pair-check", kind: "live", next: "Compare both screens" };
    const proof = { taskId, key: "pair", revision: 1, build: "one", method: "pair-check", evidenceIndex: 0, performed: true };
    const evidence = { kind: "live", claim: "Both screens match", result: "pass", ref: "run-id" };
    const submit = (outcome: object, id = owner, item = evidence) => call("verify_complete", id, {
      summary: "Compared screens", evidence: [item], outcome,
    });
    const rejected = { resultType: "failure" };
    await ctx.skillCatalog!.refresh();
    const plan = await call("verify_complete", "planner", {
      playbook: "coordination", summary: "Reviewed the plan only.", unverified: ["Both screens agree"],
      evidence: [{ kind: "reviewed", claim: "The plan covers both displays.", ref: "Display plan", result: "pass" }],
    });
    expect(plan).toMatchObject({ status: "partial", playbookLabel: "Coordination" });
    expect(await edit(assign)).toMatchObject(rejected);
    team.configure(taskId, lead, 0);
    expect(await edit(assign, owner)).toMatchObject(rejected);
    expect(await edit(assign, lead, "helper")).toMatchObject(rejected);
    expect(await edit(assign)).toMatchObject({ outcome: { revision: 1 } });
    await edit({ ...assign, key: "sibling" });
    const accepted = await submit({ ...proof, key: "sibling" });
    const review = { action: "accept", revision: 1, key: "sibling", reportId: accepted.reportId };
    expect(await edit(review, owner)).toMatchObject(rejected);
    expect(await edit(review)).toMatchObject({ outcome: { state: "accepted" } });
    const sibling = team.view(taskId).outcomes[1];
    const stale = await submit(proof);
    expect(stale).toMatchObject({ status: "verified", teams: [{ open: [{ state: "submitted" }] }] });
    const old = { ...review, key: "pair", reportId: stale.reportId };
    const manager = ctx.sessionManager;
    let pending = true;
    vi.spyOn(manager, "isSessionBusy").mockReturnValue(true);
    vi.spyOn(manager, "getPendingUserInputCount").mockImplementation(() => Number(pending));
    const dispatch = vi.fn(() => { pending = false; throw new Error("Unexpected dispatch"); });
    for (const method of ["startWork", "startWorkAndWaitForDelivery", "steerSession", "abortSession"] as const) {
      vi.spyOn(manager, method).mockImplementation(dispatch);
    }
    const race = await Promise.all([edit({ ...assign, revision: 1, build: "two" }), edit(old)]);
    expect(race).toMatchObject([{ outcome: { revision: 2, state: "revised" } }, rejected]);
    expect(team.context(owner)).toMatchObject([{ taskId, accepted: 1, open: [{ key: "pair", state: "revised" }] }]);
    expect(await edit({ ...old, revision: 2 })).toMatchObject(rejected);
    const fresh = { ...proof, revision: 2, build: "two" };
    const count = history.countEntries(taskId);
    for (const patch of [{ revision: 1 }, { taskId: other }, { build: "one" }, { method: "single" },
      { performed: false }, { evidenceIndex: 1 }]) {
      expect(await submit({ ...fresh, ...patch })).toMatchObject(rejected);
    }
    expect(await submit(fresh, lead)).toMatchObject(rejected);
    for (const patch of [{ kind: "tested" }, { result: "not_run" }, { result: "fail" }, { ref: "" }]) {
      expect(await submit(fresh, owner, { ...evidence, ...patch })).toMatchObject(rejected);
    }
    expect(reports.listForTask(taskId)).toHaveLength(2);
    expect(history.countEntries(taskId)).toBe(count);
    expect(history.countEntries(other)).toBe(0);
    const block = { action: "block", key: "pair", revision: 2, blocker: "Display unavailable", next: "Second display restored" };
    expect(await edit(block, owner)).toMatchObject(rejected);
    expect(await edit({ ...block, alternatives: "One display cannot prove this" }, owner)).toMatchObject({ outcome: { state: "blocked" } });
    const checkpoint = await call("verify_complete", owner, { summary: "Other work", evidence: [evidence] });
    expect(checkpoint.teams[0].open[0].state).toBe("blocked");
    const matching = await submit(fresh);
    expect(await edit({ ...old, revision: 2 })).toMatchObject(rejected);
    const accept = { ...old, revision: 2, reportId: matching.reportId };
    expect(await edit(accept)).toMatchObject({ outcome: { state: "accepted" } });
    expect(dispatch).not.toHaveBeenCalled();
    expect(manager.getPendingUserInputCount(owner)).toBe(1);
    expect(manager.isSessionBusy(owner)).toBe(true);
    expect(tasks.getTask(taskId)?.status).toBe("active");
    db.close();
    db = openDatabase(dir);
    const restored = createTeamOutcomeStore(db, createCompletionReportStore(db)).view(taskId);
    expect(restored.outcomes[1]).toEqual(sibling);
    expect(restored.outcomes[0]).toMatchObject({ state: "accepted", revision: 2, ownerId: owner, reviewerId: lead,
      build: "two", method: "pair-check", receipt: { reportId: matching.reportId }, evidence });
  } finally { db.close(); }
});
