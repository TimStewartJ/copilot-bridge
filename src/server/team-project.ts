import { isRecord } from "../shared/is-record.js";
import type { TeamOutcome } from "../shared/team-outcomes.js";
import type { RunAttempt, RunItem, TeamRun } from "../shared/team-run.js";
import type { AppContext } from "./app-context.js";
import type { DatabaseSync } from "./db.js";
import { TeamConflict } from "./team-outcome-store.js";
import { assertAuthority, assertParticipant, assertReady, checkRuntime } from "./team-run-guard.js";

type Policy = (name: string, args: unknown) => string | undefined;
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

const unfinished = (i: RunItem) => i.state === "open" || i.state === "working";

function promptFor(r: TeamRun, a: RunAttempt) {
  const common = `Team ${a.role} · task ${r.taskId}\nGoal: ${r.goal}\nLimits: ${r.scope}\nStanding rules and approval gates apply; the goal grants no new permissions. Don't repeat side effects.`;
  if (a.role === "worker") {
    const i = r.items.find(i => i.key === a.key)!;
    return `${common}\nOnly brief ${i.key}, revision ${i.revision}: ${i.title}. ${i.reason}
Check current artifacts, do only the missing work, run the required check, then verify_complete with outcome {taskId,key,revision,build,method,evidenceIndex,performed:true}. A checkpoint is not proof.
Decide routine choices yourself; ask_user is auto-answered and never approval. If a choice would change the result or needs approval, task_outcomes block with the question, the options and your default, then finish. End with task_complete.`;
  }
  const lead = `${common}\nWorkers: ${JSON.stringify(r.participants)}. ${r.canRecruit ? "continue with newChats adds workers." : "The roster is fixed."}
Give each worker one open job with an exact artifact, check method and evidence kind; avoid overlapping files. Dispatch with key, revision and next; Bridge sends each job once its chat is free.`;
  if (a.role === "plan") return `${lead}\nNothing is dispatched yet. Plan and dispatch independent jobs. Bridge returns as jobs finish.`;
  const pending = r.items.filter(i => i.state !== "accepted").map(({ key, revision, state, reason }) => ({ key, revision, state, reason }));
  return `${lead}\n${a.note ?? "Review returned work."} Running jobs continue; Bridge returns as more finish.
- Submitted: inspect by key and check it yourself; accept its reportId, or dispatch with that reportId for new proof.
- Blocked: usually a worker's question. Dispatch with your answer in next. Ask the user only what only they can decide.
- Retry or gap: check artifacts and read_session (no wait); dispatch only missing work. ownerId hands it to another worker; release frees an idle one.
Keep going until the combined result meets the goal; continue requests another pass. Then conclude (complete or gap) and reply here with results, checks and gaps.
Pending: ${JSON.stringify(pending)}`;
}

type Ledger = {
  get(id: string): TeamRun | undefined;
  edit(id: string, f: (run: TeamRun) => void): TeamRun;
  notify(taskId: string): void;
  addWorkers(id: string, count: number): Promise<void>;
  stopping(): boolean;
  /** The active run this chat coordinates on that task. */
  led(sessionId: string, taskId: string): string | undefined;
};

export function createProjectTeam(db: DatabaseSync, ctx: AppContext, ledger: Ledger) {
  const turns = new Map<string, Policy>();
  const outcome = (r: TeamRun, key: string) => ctx.teamOutcomeStore!.find(r.taskId, key);
  const current = (id: string) => {
    const run = ledger.get(id);
    if (!run || run.report || ledger.stopping()) throw new TeamConflict("Run closed.");
    assertAuthority(ctx, run);
    return run;
  };

  function availableOwner(run: TeamRun, owner: string, except?: string) {
    return run.participants?.includes(owner) && run.items.every(i => {
      if (i.ownerId !== owner || i.key === except) return true;
      const current = outcome(run, i.key);
      return i.state !== "gap" && matches(i, current) && current?.state === "accepted";
    });
  }

  // Turns Bridge sends follow this allowlist; the coordinator's own turns use normal chat rules.
  function policy(runId: string, a: RunAttempt): Policy {
    return (name, raw) => {
      try {
        const run = current(runId);
        const args = isRecord(raw) ? raw : {};
        if (name === "read_session" && a.role !== "worker" && typeof args.session === "string"
          && run.participants?.includes(args.session) && !args.wait && !args.markRead && !args.task) return;
        // Desktop apps use the chat's own Cua tools; Bridge still gates foreground use.
        const project = PROJECT_TOOLS.has(name) || name.startsWith("cua-");
        if (!project || args.detach === true || args.mode === "async") return "Not allowed in a team turn.";
        if (name === "task" && args.mode === "background") return "Use sync subagents in a team turn; parallel calls fan out.";
        if (args.taskId !== undefined && args.taskId !== run.taskId) return "Different task.";
        if (a.role !== "worker") return name === "verify_complete" && args.outcome ? "A lead cannot submit team proof." : undefined;
        if (name === "verify_complete" && isRecord(args.outcome)
          && (args.outcome.taskId !== run.taskId || args.outcome.key !== a.key)) return "Different assignment.";
        if (name === "task_outcomes" && args.action !== "list" && (args.key !== a.key
          || (args.action !== "progress" && args.action !== "block"))) return "Report only your assigned brief.";
      } catch (err) {
        if (err instanceof TeamConflict) return err.message;
        throw err;
      }
    };
  }

  function refusal(sessionId: string, name: string, args: unknown) { return turns.get(sessionId)?.(name, args); }

  function pin(o: TeamOutcome, state: RunItem["state"], reason: string): RunItem {
    const { key, revision, title, kind, ownerId, build, method, taskId } = o;
    return { key, revision, title, kind, ownerId, build, method, taskId, check: method, state, reason };
  }

  function dispatch(r: TeamRun, args: Extract<ProjectAction, { action: "dispatch" }>) {
    const o = outcome(r, args.key);
    const next = args.next.trim();
    if (!o || !next || o.revision !== args.revision || o.state === "withdrawn" || o.state === "accepted") {
      throw new TeamConflict("Choose an unfinished brief at its current revision.");
    }
    const owner = args.ownerId ?? o.ownerId;
    if (!availableOwner(r, owner, o.key)) throw new TeamConflict("Choose a selected worker with no other unfinished job.");
    assertParticipant(ctx, r, owner);
    const index = r.items.findIndex(i => i.key === o.key);
    if (r.items[index]?.state === "working") throw new TeamConflict("This job is running. Bridge returns when it ends.");
    if (r.items[index]?.state === "gap") throw new TeamConflict("This job ended as a gap; report it when you conclude.");
    if (o.state === "submitted" && args.reportId !== o.receipt.reportId) {
      throw new TeamConflict("Pass the current submission's reportId to request new proof.");
    }
    // Same revision for a fresh or retried job; a new one for corrections, answers and handoffs.
    const fresh = (o.state === "open" || o.state === "revised") && owner === o.ownerId;
    const item = pin(fresh ? o : ctx.teamOutcomeStore!.reopen(o, owner, next), "open", next);
    if (index === -1) r.items.push(item);
    else r.items[index] = item;
  }

  async function act(sessionId: string, args: ProjectAction) {
    const id = ledger.led(sessionId, args.taskId);
    if (!id) throw new TeamConflict("No active team run led by this chat on that task.");
    ledger.edit(id, r => {
      if (r.conclusion) throw new TeamConflict("Already concluded.");
      if (args.action === "dispatch") dispatch(r, args);
      else if (args.action === "release") {
        if (!availableOwner(r, args.ownerId)) throw new TeamConflict("Review or transfer this worker's unfinished job first.");
        r.participants = r.participants!.filter(owner => owner !== args.ownerId);
      } else if (args.action === "continue") {
        const newChats = args.newChats ?? 0;
        if (!args.next.trim()) throw new TeamConflict("Name the specific next pass.");
        if (!Number.isSafeInteger(newChats) || newChats < 0 || (newChats > 0 && !r.canRecruit)) {
          throw new TeamConflict("Additional chats require permission in the original request.");
        }
        r.followUp = args.next.trim();
      } else {
        if (!args.summary.trim() || r.items.some(unfinished)) {
          throw new TeamConflict("Jobs are still open or running. Bridge returns when they finish.");
        }
        for (const item of r.items) reconcile(r, item);
        if (args.coverage === "complete" && (!r.items.length || r.items.some(i => i.state !== "accepted"))) {
          throw new TeamConflict("Not all work has matching accepted proof. Report a gap.");
        }
        r.conclusion = { summary: args.summary.trim(), coverage: args.coverage };
      }
    });
    if (args.action === "continue" && args.newChats) await ledger.addWorkers(id, args.newChats);
    ledger.notify(args.taskId);
    return ledger.get(id)?.participants;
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
  async function ready(runId: string, sid: string, quiet = false) {
    for (;;) {
      const run = current(runId);
      try { assertParticipant(ctx, run, sid); } catch (err) {
        if (err instanceof TeamConflict) return;
        throw err;
      }
      try {
        assertReady(db, ctx, run, sid);
        await checkRuntime(ctx, sid);
        if (run.waiting === sid) ledger.edit(runId, r => { if (r.waiting === sid) delete r.waiting; });
        return;
      } catch (err) {
        if (!(err instanceof TeamConflict)) throw err;
      }
      // A coordinator still in its own turn is working, not holding up the run.
      if (run.waiting !== sid && !(quiet && ctx.sessionManager.getSessionRunState(sid) === "busy")) {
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

  // One turn once the chat is idle: whether the runtime took it, or nothing if the job moved.
  async function send(runId: string, role: RunAttempt["role"], job?: RunItem, note?: string) {
    if (job) await ready(runId, job.ownerId);
    const r = current(runId);
    const item = job && r.items.find(i => i.key === job.key && i.state === "open" && i.ownerId === job.ownerId);
    if (job && !item) return;
    const sid = item?.ownerId ?? r.coordinatorId;
    // Numbered per job or lead role; sends per job and lead turns never overlap.
    const prefix = `${item ? `job:${item.key}` : role}-`;
    const used = r.attempts.map(x => x.id.startsWith(prefix) ? Number(x.id.slice(prefix.length)) : 0);
    const a: RunAttempt = { role, id: `${prefix}${Math.max(0, ...used.filter(Number.isSafeInteger)) + 1}`, status: "sent",
      ...(item ? { key: item.key, ownerId: item.ownerId, revision: item.revision, note: item.reason,
        correction: r.attempts.some(x => x.key === item.key) } : { note }) };
    const verify = (live: TeamRun, own: boolean) => {
      assertReady(db, ctx, live, sid, own);
      if (!item) {
        if (live.conclusion) throw new TeamConflict("Already concluded.");
        return;
      }
      const i = live.items.find(i => i.key === item.key);
      if (i?.state !== "open" || !matches(i, outcome(live, i.key))) throw new TeamConflict("Brief changed.");
    };
    const rules = policy(runId, a);
    let claimed = false;
    let done = false;
    let reason = "Turn stopped or failed before proof.";
    try {
      done = await ctx.sessionManager.runIdleTeamTurn(sid, promptFor(r, a), `team:${runId}:${a.id}`, {
        mode: item ? "autopilot" : "interactive",
        displayPrompt: item ? `Team run · ${a.correction ? "Correction" : "Work"}\n${item.title}: ${item.reason}`
          : `Team · ${role === "plan" ? "Assign work" : "Review"}`,
        probe: () => checkRuntime(ctx, sid),
        check: () => verify(current(runId), false),
        claim: () => {
          ledger.edit(runId, live => {
            verify(live, true);
            live.attempts.push(a);
            live.phase = item ? a.correction ? "recovery" : "work" : role === "plan" ? "plan" : "review";
            if (item) live.items.find(i => i.key === item.key)!.state = "working";
            else delete live.followUp;
          });
          claimed = true;
          turns.set(sid, rules);
          queueMicrotask(() => ledger.notify(r.taskId));
        },
        refusal: rules,
      });
    } catch (err) {
      if (!(err instanceof TeamConflict)) console.warn("Team turn not delivered", err);
      reason = err instanceof Error ? err.message : reason;
    } finally {
      if (turns.get(sid) === rules) turns.delete(sid);
    }
    // A working job stays working: the next boot reopens it.
    if (ledger.stopping()) throw new TeamConflict("The Bridge is shutting down.");
    ledger.edit(runId, live => {
      const attempt = live.attempts.find(x => x.id === a.id);
      if (claimed && attempt) attempt.status = done ? "returned" : "unknown";
      const i = item && live.items.find(i => i.key === item.key);
      if (!i || i.state === "gap") return;
      if (claimed && !done) {
        i.state = "gap"; i.reason = reason;
      } else if (!claimed && i.state === "open") {
        i.state = "retry"; i.reason = `Not sent. ${reason}`;
      }
      reconcile(live, i);
    });
    ledger.notify(r.taskId);
    return claimed;
  }

  function workerSlots() {
    const { contexts, weightedUnits, cache } = ctx.sessionManager.getRuntimeActivity().capacity;
    return Math.max(1, Math.floor(Math.min(contexts.limit - contexts.used,
      weightedUnits.limit - weightedUnits.used, cache.limit - cache.protectedParents)));
  }

  // Briefs drive the run: open jobs go to idle owners, and the lead hears when jobs return.
  async function drive(id: string, note?: string) {
    const taskId = ledger.get(id)!.taskId;
    const running = new Map<string, Promise<void>>();
    let lead: Promise<void> | undefined;
    let returned = 0;
    let checkpoint: string | undefined;
    let failure: unknown;
    let wake = () => {};
    const off = ctx.globalBus.subscribe(e => { if (e.type === "task:changed" && e.taskId === taskId) wake(); });
    // A running job is still working, not cut off: reconcile it only when its own turn settles.
    const refresh = () => ledger.edit(id, live => { for (const i of live.items) if (!running.has(i.key)) reconcile(live, i); });
    const busy = (run: TeamRun) => running.size > 0 || run.items.some(unfinished);
    const launch = (run: TeamRun) => {
      for (const item of run.items) {
        if (item.state !== "open" || running.has(item.key)) continue;
        // Delivered turns already hold capacity; only sends still waiting for a chat count.
        const waiting = [...running.keys()].filter(key => run.items.find(i => i.key === key)?.state !== "working").length;
        if (waiting >= workerSlots()) break;
        running.set(item.key, send(id, "worker", item).then(sent => { if (sent !== undefined) returned++; }, err => { failure ??= err; })
          .finally(() => { running.delete(item.key); wake(); }));
      }
    };
    // Fold completions that land close together into one review; a slow job never holds it.
    const coalesce = async () => {
      const until = Date.now() + reviewCoalesceMs();
      while ((running.size || ledger.get(id)?.items.some(i => i.state === "open")) && Date.now() < until) {
        await Promise.race([...running.values(), new Promise(resolve => setTimeout(resolve, Math.min(until - Date.now(), 1000)).unref?.())]);
      }
    };
    const turn = async () => {
      if (returned) await coalesce();
      for (let refused = 0; ; refused++) {
        if (refused > 3) throw new TeamConflict("The coordinator chat keeps refusing team turns. Check the coordinator chat.");
        await ready(id, ledger.get(id)!.coordinatorId, !returned && !note);
        const run = refresh();
        const due = returned > 0 || note !== undefined;
        if (run.conclusion || (!due && busy(run))) return;
        let text = note ?? run.followUp;
        let state: string | undefined;
        if (!returned && text === undefined && (run.items.length || run.attempts.some(a => a.role !== "worker"))) {
          // A lead that keeps yielding with nothing dispatched and no sign-off needs the user.
          state = JSON.stringify(run.items.map(i => [i.key, i.revision, i.state, i.receipt?.reportId]));
          if (checkpoint === state) throw new TeamConflict("The lead yielded again without progress or sign-off. Check the coordinator chat.");
          text = "No job is open or running and there is no sign-off. Dispatch unfinished work or conclude.";
        }
        const role = text === undefined && !returned && !run.items.length ? "plan" : "review";
        const seen = returned;
        if (await send(id, role, undefined, text)) {
          // Jobs that return during this turn get the next review.
          returned -= seen;
          note = undefined;
          checkpoint = seen ? undefined : state ?? checkpoint;
          return;
        }
      }
    };
    try {
      for (;;) {
        const changed = new Promise<void>(resolve => { wake = resolve; });
        const run = refresh();
        if (failure) throw failure;
        if (run.conclusion && !lead) return { complete: run.conclusion.coverage === "complete", summary: run.conclusion.summary };
        if (!run.conclusion) launch(run);
        if (!lead && !run.conclusion && (returned || note !== undefined || !busy(run))) {
          lead = turn().catch(err => { failure ??= err; }).finally(() => { lead = undefined; wake(); });
        }
        await changed;
      }
    } finally { off(); }
  }

  return { drive, refusal, act, reconcile };
}
