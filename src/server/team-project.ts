import { isRecord } from "../shared/is-record.js";
import type { TeamOutcome } from "../shared/team-outcomes.js";
import { teamUsage, type RunAttempt, type RunItem, type TeamRun } from "../shared/team-run.js";
import type { AppContext } from "./app-context.js";
import type { DatabaseSync } from "./db.js";
import { TeamConflict } from "./team-outcome-store.js";
import { assertAuthority, assertParticipant, assertReady, checkRuntime } from "./team-run-guard.js";

type ProjectTurn = { runId: string; attempt: RunAttempt; inspected: Set<string> };
export type ProjectAction = { taskId: string } & (
  | { action: "dispatch"; key: string; revision: number; next: string }
  | { action: "conclude"; coverage: "complete" | "gap"; summary: string }
);

// No sends, watches, subagents, scheduled work, extra MCP servers or management tools.
const PROJECT_TOOLS = new Set([
  "view", "grep", "glob", "create", "edit", "apply_patch", "powershell", "bash", "read_powershell", "read_bash",
  "sql", "skill", "playbook_select", "task_outcomes", "verify_complete", "ask_user", "task_get_info", "task_history_list",
  "tool_search_tool", "report_intent",
]);

function matches(item: RunItem, o?: TeamOutcome) {
  return o?.revision === item.revision && o.ownerId === item.ownerId && o.state !== "withdrawn";
}

function promptFor(r: TeamRun, a: RunAttempt) {
  const common = `Project team · ${a.role} · task ${r.taskId}. One bounded turn. The user launched this goal; only task_outcomes dispatch is authorized. Standing rules and approval gates still apply. Scope is a limit, not a permission grant. Ask only for genuine gates or blockers. No other chats, delegation, automatic wakes, publishing or new permissions. Do not repeat side effects.\nGoal: ${r.goal}\nLimits: ${r.scope}`;
  if (a.role === "plan") return `${common}\nUse task_outcomes list. Partition the goal into independent jobs, at most one per selected worker. Avoid overlapping files. Reuse current owners and briefs. Only for missing jobs, assign a new key with an exact target/artifact, check method and evidence kind. For EACH job call task_outcomes action dispatch with key, revision and next (specific safe work). Bridge will dispatch when this turn finishes; return without waiting. Never change or repeat accepted work. Selected worker IDs: ${JSON.stringify(r.participants)}.`;
  if (a.role === "worker") {
    const i = r.items.find(i => i.key === a.key)!;
    return `${common}\nOnly brief ${i.key}, revision ${i.revision}: ${i.title}. ${i.reason}\nRead task_outcomes list with this key. Inspect current artifacts before editing. Do only missing authorized work, run the required check, then call verify_complete with the actual evidence/ref and outcome {taskId,key,revision,build,method,evidenceIndex,performed:true}. A checkpoint alone is not proof. If blocked, record blocker, alternatives and unblock with task_outcomes block. Return to the lead via these tools only.`;
  }
  return `${common}\nReview the shared task_outcomes. For each submitted key, list with key to inspect its report. Independently check against the brief before accepting its exact reportId and revision. ${a.id === "review-1" ? "For confirmed unfinished jobs marked retry, inspect current artifacts and the owner's checkpoint (read_session, full ID, no wait). Call dispatch with revision and safe next step to recover once (proof only when work exists). Do not retry uncertain deliveries or repeat side effects. If dispatching, return and await the next review." : "Recovery is exhausted; no more dispatches."} Otherwise call task_outcomes action conclude with coverage (complete or gap) and one concise summary of accepted results, proof, actions and anything missing from the goal. Return that result here as the final chat reply. Current run: ${JSON.stringify(r.items.map(({key, revision, state, reason}) => ({key, revision, state, reason})))}`;
}

type Ledger = {
  get(id: string): TeamRun | undefined;
  edit(id: string, f: (run: TeamRun) => void): TeamRun;
  notify(taskId: string): void;
};

export function createProjectTeam(db: DatabaseSync, ctx: AppContext, ledger: Ledger) {
  const frames = new Map<string, ProjectTurn>();
  const outcome = (r: TeamRun, key: string) => ctx.teamOutcomeStore!.find(r.taskId, key);
  const current = (id: string) => {
    const run = ledger.get(id);
    if (!run || run.report) throw new TeamConflict("Run closed.");
    assertAuthority(ctx, run);
    return run;
  };

  function bound(sessionId: string) {
    const frame = frames.get(sessionId);
    if (!frame) return;
    const run = current(frame.runId);
    assertParticipant(ctx, run, sessionId);
    if (run.attempts.find(a => a.id === frame.attempt.id)?.status !== "sent") throw new TeamConflict("Turn not delivered.");
    return { frame, run };
  }

  function refusal(id: string, name: string, raw: unknown) {
    try {
      const turn = bound(id);
      if (!turn) return;
      const { run, frame } = turn;
      const { role, key } = frame.attempt;
      const args = isRecord(raw) ? raw : {};
      if (name === "read_session" && role !== "worker" && typeof args.session === "string"
        && run.participants?.includes(args.session) && !args.wait && !args.markRead && !args.task) {
        assertParticipant(ctx, run, args.session);
        return;
      }
      if (!PROJECT_TOOLS.has(name) || args.detach === true || args.mode === "async") return "Not allowed in a team turn.";
      if (args.taskId !== undefined && args.taskId !== run.taskId) return "Different task.";
      if (role === "worker") {
        const pin = run.items.find(i => i.key === key)!;
        if (pin.state !== "working" || !matches(pin, outcome(run, pin.key))) return "Assignment changed.";
        if (name === "verify_complete" && isRecord(args.outcome) && (args.outcome.taskId !== run.taskId
          || args.outcome.key !== pin.key || args.outcome.revision !== pin.revision)) return "Different assignment.";
        if (name === "task_outcomes" && args.action !== "list" && (args.key !== pin.key
          || (args.action !== "progress" && args.action !== "block"))) return "Report only your assigned brief.";
      } else {
        if (name === "verify_complete" && args.outcome) return "A lead cannot submit team proof.";
        if (name !== "task_outcomes" || args.action === "list" || args.action === "dispatch" || args.action === "conclude") return;
        if (role === "plan" && args.action === "assign" && args.revision === 0
          && !run.items.some(i => i.ownerId === args.ownerId)
          && typeof args.ownerId === "string" && run.participants!.includes(args.ownerId)) {
          assertParticipant(ctx, run, args.ownerId);
          return;
        }
        const pin = run.items.find(i => i.key === args.key);
        if (role === "review" && args.action === "accept" && pin?.state === "submitted"
          && matches(pin, outcome(run, pin.key)) && typeof args.reportId === "string" && frame.inspected.has(args.reportId)) {
          assertParticipant(ctx, run, pin.ownerId);
          return;
        }
        return "Plan only for selected owners. Inspect a current run receipt by key before acceptance.";
      }
    } catch (err) {
      if (err instanceof TeamConflict) return err.message;
      throw err;
    }
  }

  function inspect(id: string, reportId: string) { frames.get(id)?.inspected.add(reportId); }

  function pin(o: TeamOutcome, state: RunItem["state"], reason: string): RunItem {
    const { key, revision, title, kind, ownerId, build, method, taskId } = o;
    return { key, revision, title, kind, ownerId, build, method, taskId, check: method, state, reason };
  }

  // If planning ends before dispatch, keep the omission visible at review and on restart.
  function assigned(id: string, o: TeamOutcome) {
    const frame = frames.get(id);
    if (!frame) return;
    ledger.edit(frame.runId, r => { r.items.push(pin(o, "retry", "Assigned but not dispatched.")); });
  }

  function act(id: string, args: ProjectAction) {
    const turn = bound(id);
    if (!turn || turn.run.coordinatorId !== id || turn.run.taskId !== args.taskId) throw new TeamConflict("No active lead turn.");
    const a = turn.frame.attempt;
    ledger.edit(turn.run.id, r => {
      if (args.action === "conclude") {
        if (!args.summary.trim() || r.items.some(i => i.state === "open")) throw new TeamConflict("Finish dispatches before concluding.");
        for (const item of r.items) reconcile(r, item);
        if (args.coverage === "complete" && (!r.items.length || r.items.some(i => i.state !== "accepted"))) {
          throw new TeamConflict("Not all work has matching accepted proof. Report a gap.");
        }
        r.conclusion = { summary: args.summary.trim(), coverage: args.coverage };
        return;
      }
      const o = outcome(r, args.key);
      if (!o || !args.next.trim() || o.revision !== args.revision || o.state === "withdrawn" || o.state === "accepted"
        || !r.participants?.includes(o.ownerId)) throw new TeamConflict("Choose an unfinished brief of a selected worker.");
      assertParticipant(ctx, r, o.ownerId);
      if (a.role === "plan") {
        const planned = r.items.find(i => i.ownerId === o.ownerId || i.key === o.key);
        if (planned && (planned.key !== o.key || planned.state !== "retry" || !matches(planned, o))) {
          throw new TeamConflict("Already selected a job for that worker.");
        }
        const job = pin(o, o.state === "submitted" ? "submitted" : "open", args.next);
        if (planned) Object.assign(planned, job);
        else r.items.push(job);
      } else {
        const item = r.items.find(i => i.key === o.key);
        if (a.id !== "review-1" || !item || item.state !== "retry" || !matches(item, o) || !("next" in o)) {
          throw new TeamConflict("No safe recovery for this brief.");
        }
        item.state = "open";
        item.reason = args.next;
      }
      delete r.conclusion;
    });
    ledger.notify(args.taskId);
  }

  // Only canonical submissions and reviews can change a project run's proof status.
  function reconcile(r: TeamRun, i: RunItem) {
    const o = outcome(r, i.key);
    if (i.state === "gap") return;
    if (!o || !matches(i, o)) {
      i.state = "gap"; i.reason = "Brief changed. Not dispatched again.";
    } else if ("receipt" in o) {
      const report = ctx.completionReportStore!.get(o.receipt.reportId);
      const check = report?.evidence[o.receipt.evidenceIndex];
      if (!check?.ref || o.ownerId === r.coordinatorId || (o.state === "accepted" && o.reviewerId !== r.coordinatorId)) {
        i.state = "gap"; i.reason = "No independent proof.";
        return;
      }
      i.receipt = { ...o.receipt, ref: check.ref, claim: check.claim };
      i.state = o.state;
      i.reason = o.state === "submitted" ? "Awaiting lead review." : undefined;
    } else if (o.state === "blocked") {
      i.state = "blocked"; i.reason = `${o.blocker} Next: ${o.next}`;
    } else if (i.state === "working") {
      i.state = "retry"; i.reason = "Turn ended without matching proof.";
    }
  }

  async function send(runId: string, role: RunAttempt["role"], round: number, item?: RunItem) {
    const a: RunAttempt = { role, id: `${item ? `job:${item.key}` : role}-${round}`, status: "reserved",
      ...(item ? { key: item.key, note: item.reason } : {}) };
    const r = ledger.edit(runId, r => {
      const used = teamUsage(r);
      if (used.turns >= r.turns || r.attempts.some(x => x.id === a.id)) throw new TeamConflict("Turn unavailable.");
      if (item && (used.workers >= r.workers || used.turns >= r.turns - 1)) throw new TeamConflict("Worker limit reached.");
      r.attempts.push(a);
      r.phase = role === "worker" ? round === 1 ? "work" : "recovery" : role;
    });
    const index = r.attempts.length - 1;
    const id = item?.ownerId ?? r.coordinatorId;
    const gate = (live: TeamRun, own: boolean) => {
      if (live.attempts[index].status !== "reserved") throw new TeamConflict("Attempt already dispatched.");
      assertReady(db, ctx, live, id, own);
      if (!item) return;
      assertReady(db, ctx, live);
      const o = outcome(live, item.key);
      if (!o || !matches(item, o) || !("next" in o) || live.items.find(i => i.key === item.key)?.state !== "open") {
        throw new TeamConflict("Brief changed or proof already submitted.");
      }
    };
    ledger.notify(r.taskId);
    const frame = { runId, attempt: a, inspected: new Set<string>() };
    let reason = "Turn not confirmed. No automatic replay.";
    let done = false;
    try {
      const stage = role === "plan" ? "Assign work" : round === 1 ? "Review evidence" : "Review corrections";
      done = await ctx.sessionManager.runIdleTeamTurn(id, promptFor(r, a), `team:${runId}:${a.id}`, {
        displayPrompt: item ? `Team run · ${round === 1 ? "Work" : "Correction"}\n${item.title}: ${item.reason}`
          : `Team · ${stage}`,
        probe: async () => {
          await checkRuntime(ctx, id);
          if (item) await checkRuntime(ctx, r.coordinatorId);
        },
        check: () => {
          gate(current(runId), false);
          if (frames.has(id)) throw new TeamConflict("Another team turn is still settling.");
          frames.set(id, frame);
        },
        claim: () => ledger.edit(runId, live => {
          gate(live, true);
          live.attempts[index].status = "sent";
          if (item) live.items.find(i => i.key === item.key)!.state = "working";
          queueMicrotask(() => ledger.notify(r.taskId));
        }),
        refusal: (name, args) => refusal(id, name, args),
      });
    } catch (err) {
      if (err instanceof TeamConflict) reason = err.message;
      else console.warn("Project turn not delivered", err);
    } finally {
      if (frames.get(id) === frame) frames.delete(id);
    }
    ledger.edit(runId, live => {
      const attempt = live.attempts[index];
      done = done && attempt.status === "sent";
      attempt.status = done ? "returned" : attempt.status === "sent" ? "unknown" : "held";
      if (!item) return;
      const i = live.items.find(i => i.key === item.key)!;
      if (done) reconcile(live, i);
      else { i.state = "gap"; i.reason = reason; }
    });
    ledger.notify(r.taskId);
    if (!done && !item) throw new TeamConflict(reason);
  }

  async function drive(id: string) {
    await send(id, "plan", 1);
    for (const round of [1, 2]) {
      const r = current(id);
      if (!r.items.length) break;
      const jobs = r.items.filter(i => i.state === "open");
      if (round === 2 && !jobs.length) break;
      await Promise.all(jobs.map(i => send(id, "worker", round, i)));
      ledger.edit(id, live => { for (const i of live.items) reconcile(live, i); });
      await send(id, "review", round);
      ledger.edit(id, live => { for (const i of live.items) reconcile(live, i); });
    }
    const r = current(id);
    const complete = r.items.length > 0 && r.items.every(i => i.state === "accepted") && r.conclusion?.coverage === "complete";
    return { complete, summary: r.conclusion?.summary ?? "No final lead sign-off. Check assignments and proof." };
  }
  return { drive, refusal, act, inspect, assigned, reconcile };
}
