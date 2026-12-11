import { isRecord } from "../shared/is-record.js";
import type { TeamOutcome } from "../shared/team-outcomes.js";
import type { RunAttempt, RunItem, TeamRun } from "../shared/team-run.js";
import type { AppContext } from "./app-context.js";
import type { DatabaseSync } from "./db.js";
import { TeamConflict } from "./team-outcome-store.js";
import { assertAuthority, assertParticipant, assertReady, checkRuntime } from "./team-run-guard.js";

type ProjectTurn = { runId: string; attempt: RunAttempt; inspected: Set<string> };
const WAIT_RECHECK_MS = 30_000;
const DEFAULT_REVIEW_COALESCE_MS = 60_000;
const reviewCoalesceMs = () => {
  const value = Number(process.env.BRIDGE_TEAM_REVIEW_COALESCE_MS);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_REVIEW_COALESCE_MS;
};
export type ProjectAction = { taskId: string } & (
  | { action: "dispatch"; key: string; revision: number; next: string; ownerId?: string; reportId?: string }
  | { action: "continue"; next: string; newChats?: number }
  | { action: "release"; ownerId: string }
  | { action: "conclude"; coverage: "complete" | "gap"; summary: string }
);

// No sends, watches, scheduled work, user handoffs or management tools. Subagents wait in-turn.
const PROJECT_TOOLS = new Set([
  "view", "grep", "glob", "create", "edit", "apply_patch", "powershell", "bash", "read_powershell", "read_bash",
  "sql", "skill", "playbook_select", "task_outcomes", "verify_complete", "ask_user", "task_get_info", "task_history_list",
  "tool_search_tool", "report_intent", "task_complete",
  "task", "read_agent", "write_agent", "list_agents", "agent_stop", "agent_dismiss",
  "web_search", "web_fetch", "browser_web_search", "browser_fetch", "browser_exec", "browser_sign_in",
  "browser_session_start", "browser_session_exec", "browser_session_get_state", "browser_session_close",
]);

function matches(item: RunItem, o?: TeamOutcome) {
  return o?.revision === item.revision && o.ownerId === item.ownerId && o.state !== "withdrawn";
}

function promptFor(r: TeamRun, a: RunAttempt) {
  const common = `Team ${a.role} · task ${r.taskId}\nGoal: ${r.goal}\nLimits: ${r.scope}\nStanding rules and approval gates apply; the goal grants no new permissions. Don't repeat side effects.`;
  if (a.role === "worker") {
    const i = r.items.find(i => i.key === a.key)!;
    return `${common}\nOnly brief ${i.key}, revision ${i.revision}: ${i.title}. ${i.reason}
Check current artifacts, do only the missing work, run the required check, then verify_complete with outcome {taskId,key,revision,build,method,evidenceIndex,performed:true}. A checkpoint is not proof.
Decide routine choices yourself; ask_user is auto-answered and never approval. If a choice would change the result or needs approval, task_outcomes block with the question, the options and your default, then finish. End with task_complete.`;
  }
  const lead = `${common}\nWorkers: ${JSON.stringify(r.participants)}. ${r.canRecruit ? "continue with newChats adds workers." : "The roster is fixed."}
Give each worker one open job with an exact artifact, check method and evidence kind; avoid overlapping files. Dispatch with key, revision and next, then yield.`;
  if (a.role === "plan") return `${lead}\nPlan and dispatch independent jobs. Bridge returns as jobs finish.`;
  const pending = r.items.filter(i => i.state !== "accepted").map(({ key, revision, state, reason }) => ({ key, revision, state, reason }));
  return `${lead}\n${a.note ?? "Review returned work."} Running jobs continue; Bridge returns as more finish.
- Submitted: inspect by key and check it yourself; accept its reportId, or dispatch with that reportId for new proof.
- Blocked: usually a worker's question. Dispatch with your answer in next. Ask the user only what only they can decide.
- Retry: check artifacts and read_session (no wait); dispatch only missing work. ownerId hands it to another worker; release frees an idle one.
Keep going until the combined result meets the goal; continue requests another pass. Then conclude (complete or gap) and reply here with results, checks and gaps.
Pending: ${JSON.stringify(pending)}`;
}

type Ledger = {
  get(id: string): TeamRun | undefined;
  edit(id: string, f: (run: TeamRun) => void): TeamRun;
  notify(taskId: string): void;
  addWorkers(id: string, count: number): Promise<void>;
  stopping(): boolean;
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

  function availableOwner(run: TeamRun, owner: string, except?: string) {
    return run.participants?.includes(owner) && run.items.every(i => {
      if (i.ownerId !== owner || i.key === except) return true;
      const current = outcome(run, i.key);
      return i.state !== "gap" && matches(i, current) && current?.state === "accepted";
    });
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
      // Desktop apps use the chat's own Cua tools; Bridge still gates foreground use.
      const project = PROJECT_TOOLS.has(name) || name.startsWith("cua-");
      if (!project || args.detach === true || args.mode === "async") return "Not allowed in a team turn.";
      if (name === "task" && args.mode === "background") return "Use sync subagents in a team turn; parallel calls fan out.";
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
        if (run.conclusion) return "Already concluded. Return the result to the user.";
        if (name !== "task_outcomes" || args.action === "list" || args.action === "dispatch"
          || args.action === "continue" || args.action === "release" || args.action === "conclude") return;
        if (args.action === "assign" && args.revision === 0
          && typeof args.ownerId === "string" && availableOwner(run, args.ownerId)) {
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
      const attempt = r.attempts.find(i => i.id === a.id)!;
      if (r.conclusion) throw new TeamConflict("Already concluded.");
      if (args.action === "release") {
        if (a.role !== "review" || !availableOwner(r, args.ownerId)) {
          throw new TeamConflict("Review or transfer unfinished work before releasing a selected worker.");
        }
        assertReady(db, ctx, r, args.ownerId);
        r.participants = r.participants!.filter(owner => owner !== args.ownerId);
        (attempt.released ??= []).push(args.ownerId);
        return;
      }
      if (args.action === "continue") {
        const newChats = args.newChats ?? 0;
        if (attempt.nextPass || !args.next.trim()) throw new TeamConflict("Request one specific next pass, then yield.");
        if (!Number.isSafeInteger(newChats) || newChats < 0 || (newChats > 0 && !r.canRecruit)) {
          throw new TeamConflict("Additional chats require permission in the original request.");
        }
        attempt.nextPass = { next: args.next.trim(), newChats };
        return;
      }
      if (args.action === "conclude") {
        if (attempt.nextPass || a.role !== "review") throw new TeamConflict("Conclude in the final review.");
        if (!args.summary.trim() || r.items.some(i => i.state === "open" || i.state === "working")) {
          throw new TeamConflict("Jobs are still open or running. Bridge returns when they finish.");
        }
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
      const owner = args.ownerId ?? o.ownerId;
      if (!availableOwner(r, owner, o.key)) throw new TeamConflict("Choose a selected worker with no other unfinished job.");
      const index = r.items.findIndex(i => i.key === o.key);
      if (index === -1) {
        if (owner !== o.ownerId || args.reportId) throw new TeamConflict("Bring the current brief into review first.");
        r.items.push(pin(o, o.state === "submitted" ? "submitted" : o.state === "blocked" ? "blocked" : "open", args.next));
        return;
      }
      const item = r.items[index];
      const inspected = a.role === "review" && item.state === "submitted" && o.state === "submitted"
        && args.reportId === o.receipt.reportId && turn.frame.inspected.has(args.reportId);
      const retry = item.state === "retry" && (o.state === "open" || o.state === "revised") && !args.reportId;
      const answer = a.role === "review" && item.state === "blocked" && o.state === "blocked" && !args.reportId;
      if (!matches(item, o) || (!retry && !inspected && !answer)) throw new TeamConflict("No safe correction. Inspect any submitted receipt by key first.");
      assertReady(db, ctx, r, o.ownerId);
      if (inspected || answer || owner !== o.ownerId) {
        if (owner !== o.ownerId) assertReady(db, ctx, r, owner);
        const revised = ctx.teamOutcomeStore!.reopen(o, owner, args.next);
        r.items[index] = pin(revised, "open", args.next);
      } else {
        item.state = "open";
        item.reason = args.next;
      }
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
    } else if (i.state === "blocked" && o.state === "open") {
      i.state = "retry"; i.reason = o.next;
    } else if (i.state === "working") {
      i.state = "retry"; i.reason = "Turn ended without matching proof.";
    }
  }

  // Waits until the chat could take a turn now. Stop, handoff or an unlinked chat end the wait.
  async function ready(runId: string, sid: string, starting = false) {
    for (;;) {
      const run = current(runId);
      try { assertParticipant(ctx, run, sid); } catch (err) {
        if (err instanceof TeamConflict) return;
        throw err;
      }
      try {
        assertReady(db, ctx, run, sid);
        await checkRuntime(ctx, sid);
        if (frames.has(sid)) throw new TeamConflict("Another team turn is still settling.");
        if (run.waiting === sid) ledger.edit(runId, r => { if (r.waiting === sid) delete r.waiting; });
        return;
      } catch (err) {
        if (!(err instanceof TeamConflict)) throw err;
      }
      // The coordinator finishing the turn that started the run is not waiting on anything.
      const finishing = starting && ctx.sessionManager.getSessionRunState(sid) === "busy";
      if (run.waiting !== sid && !finishing) {
        ledger.edit(runId, r => { r.waiting = sid; });
        ledger.notify(run.taskId);
      }
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); off(); setImmediate(resolve); };
        const timer = setTimeout(done, WAIT_RECHECK_MS);
        timer.unref?.();
        // Task events wake only on Stop or a lost role: other waits in this run also notify.
        const off = ctx.globalBus.subscribe(e => {
          if (e.sessionId === sid) return done();
          if (e.type !== "task:changed" || e.taskId !== run.taskId) return;
          try { current(runId); } catch { done(); }
        });
      });
    }
  }

  async function send(runId: string, role: RunAttempt["role"], item?: RunItem, note?: string) {
    await ready(runId, item?.ownerId ?? ledger.get(runId)!.coordinatorId);
    const a: RunAttempt = { role, id: "", status: "reserved", note,
      ...(item ? { key: item.key, ownerId: item.ownerId, revision: item.revision, note: item.reason } : {}) };
    const r = ledger.edit(runId, r => {
      // Numbered per job or lead role, so ids stay unique across overlapping turns and restarts.
      const prefix = `${item ? `job:${item.key}` : role}-`;
      // Max suffix, not a count: runs started under round-numbered ids can skip numbers.
      const used = r.attempts.map(x => x.id.startsWith(prefix) ? Number(x.id.slice(prefix.length)) : 0);
      a.id = `${prefix}${Math.max(0, ...used.filter(Number.isSafeInteger)) + 1}`;
      if (r.attempts.some(x => x.id === a.id)) throw new TeamConflict("Attempt already reserved.");
      if (item) a.correction = r.attempts.some(x => x.key === item.key);
      r.attempts.push(a);
      r.phase = role === "worker" ? a.correction ? "recovery" : "work" : role;
    });
    const index = r.attempts.length - 1;
    const id = item?.ownerId ?? r.coordinatorId;
    const gate = (live: TeamRun, own: boolean) => {
      if (live.attempts[index].status !== "reserved") throw new TeamConflict("Attempt already dispatched.");
      assertReady(db, ctx, live, id, own);
      if (!item) return;
      const o = outcome(live, item.key);
      if (!o || !matches(item, o) || !("next" in o) || o.state === "blocked"
        || live.items.find(i => i.key === item.key)?.state !== "open") {
        throw new TeamConflict("Brief changed or proof already submitted.");
      }
    };
    ledger.notify(r.taskId);
    const frame = { runId, attempt: a, inspected: new Set<string>() };
    let reason = "Turn not confirmed. No automatic replay.";
    let done = false;
    let unexpected = false;
    try {
      const stage = role === "plan" ? "Assign work" : `Review ${a.id.slice(a.id.lastIndexOf("-") + 1)}`;
      done = await ctx.sessionManager.runIdleTeamTurn(id, promptFor(r, a), `team:${runId}:${a.id}`, {
        mode: item ? "autopilot" : "interactive",
        displayPrompt: item ? `Team run · ${a.correction ? "Correction" : "Work"}\n${item.title}: ${item.reason}`
          : `Team · ${stage}`,
        probe: () => checkRuntime(ctx, id),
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
      else { unexpected = true; console.warn("Project turn not delivered", err); }
    } finally {
      if (frames.get(id) === frame) frames.delete(id);
    }
    // Keep the attempt as sent: the next boot marks it for review instead of a gap.
    if (ledger.stopping()) throw new TeamConflict("The Bridge is shutting down.");
    const settled = ledger.edit(runId, live => {
      const attempt = live.attempts[index];
      done = done && attempt.status === "sent";
      attempt.status = done ? "returned" : attempt.status === "sent" ? "unknown" : "held";
      if (!item) return;
      const i = live.items.find(i => i.key === item.key)!;
      if (i.state === "gap") return;
      if (done) reconcile(live, i);
      else if (attempt.status === "held") {
        i.state = "retry";
        i.reason = `Not sent. Check readiness first. ${reason}`;
        reconcile(live, i);
      } else { i.state = "gap"; i.reason = reason; }
    });
    ledger.notify(r.taskId);
    const result = settled.attempts[index];
    // A lead turn that was never sent is retried after the next wait; an uncertain one is not.
    if (!item && (result.status === "unknown" || unexpected)) throw new TeamConflict(reason);
    return result;
  }

  function workerSlots() {
    const { contexts, weightedUnits, cache } = ctx.sessionManager.getRuntimeActivity().capacity;
    return Math.max(1, Math.floor(Math.min(contexts.limit - contexts.used,
      weightedUnits.limit - weightedUnits.used, cache.limit - cache.protectedParents)));
  }

  async function drive(id: string, restart?: string) {
    let lead: RunAttempt | undefined = restart ? undefined : await send(id, "plan");
    let next = restart;
    let checkpoint: string | undefined;
    let held = 0;
    let returned = 0;
    let failure: unknown;
    const running = new Map<string, Promise<void>>();
    // A running job is still working, not cut off: reconcile it only when its own turn settles.
    const refresh = () => ledger.edit(id, live => { for (const i of live.items) if (!running.has(i.key)) reconcile(live, i); });
    const launch = (run: TeamRun) => {
      for (const item of run.items) {
        if (item.state !== "open" || running.has(item.key)) continue;
        // Claimed turns already hold capacity; only sends still waiting for their chat count here.
        const waiting = [...running.keys()].filter(key => run.items.find(i => i.key === key)?.state !== "working").length;
        if (waiting >= workerSlots()) break;
        running.set(item.key, send(id, "worker", item).then(() => { returned++; }, err => { failure ??= err; })
          .finally(() => { running.delete(item.key); }));
      }
    };
    const settle = () => Promise.race(running.values());
    // In-flight sends are not awaited on exit: the run closes and they settle against it.
    for (;;) {
      let run = refresh();
      if (failure) throw failure;
      if (run.conclusion) {
        return { complete: run.conclusion.coverage === "complete", summary: run.conclusion.summary };
      }
      if (lead?.status === "held") {
        // The chat looked ready yet refused the turn: do not spin on a refusal that never clears.
        if (++held > 3) throw new TeamConflict("The coordinator chat keeps refusing team turns. Check the coordinator chat.");
        lead = await send(id, lead.role, undefined, lead.note);
        continue;
      }
      held = 0;
      launch(run);
      next ??= lead?.nextPass?.next;
      if (!returned && running.size) {
        // Reviews follow returned work; a continue request waits for the jobs it dispatched.
        await settle();
        continue;
      }
      if (returned) {
        // Fold completions that land close together into one review; a slow job never holds it.
        const until = Date.now() + reviewCoalesceMs();
        while (running.size && Date.now() < until) {
          await Promise.race([settle(), new Promise(resolve => setTimeout(resolve, until - Date.now()).unref?.())]);
          if (failure) throw failure;
          launch(refresh());
        }
        run = refresh();
      } else if (!next) {
        // An early yield gets a follow-up; unchanged empty handoffs must not spin.
        const state = JSON.stringify(run.items.map(i => [i.key, i.revision, i.state, i.receipt?.reportId]));
        if (checkpoint === state) throw new TeamConflict("The lead yielded again without progress or sign-off. Check the coordinator chat.");
        checkpoint = state;
        next = "No sign-off yet. Dispatch unfinished work, request a specific next pass or conclude.";
      }
      if (returned) checkpoint = undefined;
      returned = 0;
      if (lead?.nextPass?.newChats) await ledger.addWorkers(id, lead.nextPass.newChats);
      lead = await send(id, "review", undefined, next);
      next = undefined;
    }
  }

  return { drive, ready, refusal, act, inspect, assigned, reconcile };
}
