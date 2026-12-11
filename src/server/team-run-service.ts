import { createHash } from "node:crypto";
import type { TeamRun } from "../shared/team-run.js";
import type { AppContext } from "./app-context.js";
import type { DatabaseSync } from "./db.js";
import { runImmediateTransaction } from "./db-transaction.js";
import { TeamConflict } from "./team-outcome-store.js";
import { assertAuthority, assertParticipant, assertReady, checkRuntime } from "./team-run-guard.js";
import { createProjectTeam } from "./team-project.js";
import { setSessionsArchived } from "./session-archive.js";
import { BOOT_RESUME_COOLDOWN_MS, cancelScheduledRestartResume } from "./restart-resume.js";

const RESTART_NOTE = "The Bridge restarted during this run. Interrupted jobs are marked for retry: inspect artifacts and checkpoints, then dispatch only missing work.";

type Report = NonNullable<TeamRun["report"]>;
type RunRow = { data: string };
const decode = (row?: RunRow): TeamRun | undefined => row && JSON.parse(row.data) as TeamRun;

export function createTeamRunService(db: DatabaseSync, ctx: AppContext) {
  const latestRow = db.prepare("SELECT data FROM team_runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1");
  const byId = db.prepare("SELECT data FROM team_runs WHERE id=?");
  function latest(taskId: string) { return decode(latestRow.get(taskId) as RunRow | undefined); }
  function get(id: string) { return decode(byId.get(id) as RunRow | undefined); }
  const active = new Set<string>();
  let stopping = false;
  const notify = (taskId: string) => ctx.globalBus.emit({ type: "task:changed", taskId });

  const project = createProjectTeam(db, ctx, { edit, get, notify, addWorkers, stopping: () => stopping });

  function write(run: TeamRun) {
    db.prepare("UPDATE team_runs SET active=?,data=? WHERE id=? AND active=1")
      .run(run.report ? 0 : 1, JSON.stringify(run), run.id);
  }

  // Chats a run created serve only that run; chats the user chose are left as they are.
  function archiveRecruits(run: TeamRun) {
    const m = ctx.sessionManager;
    const done = (run.recruited ?? []).filter(id => id !== run.coordinatorId
      && m.getSessionRunState(id) === "idle" && m.getPendingUserInputCount(id) === 0);
    if (done.length) setSessionsArchived(ctx, done, true);
  }

  function finish(id: string, status: Report["status"], summary: string) {
    const closed = runImmediateTransaction(db, () => {
      const run = get(id);
      if (!run || run.report) return;
      if (status === "complete") assertReady(db, ctx, run);
      for (const a of run.attempts) {
        if (a.status === "sent") a.status = "unknown";
        if (a.status === "reserved") a.status = "held";
      }
      for (const i of run.items) {
        if (run.mode === "project") project.reconcile(run, i);
        if (i.state === "accepted" || i.state === "blocked" || i.state === "gap") continue;
        i.reason ??= i.proof ? "Review unfinished." : "No matching proof.";
        i.state = "gap";
      }
      if (status === "complete" && run.items.some(i => i.state !== "accepted")) {
        status = "attention";
        summary = "Brief changed. Review outstanding outcomes.";
      }
      run.report = { status, summary, at: Date.now() };
      write(run);
      const label = run.mode === "scripted" ? "Scripted team run" : "Team run";
      ctx.taskHistoryStore?.addEntry(run.taskId, `${label} ${status}. ${run.items.filter(i => i.state === "accepted").length}/${run.items.length} accepted. Report ${run.id}. ${summary}`,
        { source: "system", sessionId: run.coordinatorId });
      return run;
    });
    active.delete(id);
    if (!closed) return;
    archiveRecruits(closed);
    notify(closed.taskId);
  }

  // A staged preview never resumes runs; production resumes them in resumeAfterRestart.
  if (ctx.isStaging) {
    for (const { id } of db.prepare("SELECT id FROM team_runs WHERE active=1").all()) {
      finish(String(id), "interrupted", "Server changed. No work was replayed. Review any uncertain attempts.");
    }
  }

  // Production boot, before chat recovery: the run owns its chats' restart recovery.
  function resumeAfterRestart() {
    for (const { id } of db.prepare("SELECT id FROM team_runs WHERE active=1").all() as Array<{ id: string }>) {
      const run = runImmediateTransaction(db, () => {
        const run = get(id);
        if (!run || run.report) return;
        const now = Date.now();
        // Same loop guard as chats: work that keeps taking the server down is left for the user.
        if (run.mode !== "project") return "Server changed. No work was replayed. Review any uncertain attempts.";
        if (run.resumedAt && now - run.resumedAt < BOOT_RESUME_COOLDOWN_MS) {
          return "The Bridge restarted again soon after resuming this run. Send the coordinator a message to continue.";
        }
        for (const a of run.attempts) {
          if (a.status === "sent") a.status = a.id === "request" ? "returned" : "unknown";
          if (a.status === "reserved") a.status = "held";
        }
        for (const i of run.items) {
          if (i.state !== "working") continue;
          i.state = "retry";
          i.reason = "Interrupted by a Bridge restart. Check artifacts before continuing.";
          project.reconcile(run, i);
        }
        delete run.waiting;
        run.resumedAt = now;
        write(run);
        return run;
      });
      if (!run) continue;
      if (typeof run === "string") {
        finish(id, "interrupted", run);
        continue;
      }
      for (const sid of [run.coordinatorId, ...run.participants ?? []]) {
        ctx.interruptedRunStore?.clear(sid);
        if (ctx.deferredPromptStore) cancelScheduledRestartResume({ deferredPromptStore: ctx.deferredPromptStore, globalBus: ctx.globalBus }, sid);
      }
      ctx.taskHistoryStore?.addEntry(run.taskId, `Team run resumed after a Bridge restart. Report ${run.id}.`,
        { source: "system", sessionId: run.coordinatorId });
      active.add(id);
      notify(run.taskId);
      void project.drive(id, RESTART_NOTE).then(({ complete, summary }) => finish(id, complete ? "complete" : "attention", summary))
        .catch(err => fail(id, err));
    }
  }

  function edit(id: string, apply: (run: TeamRun) => void) {
    return runImmediateTransaction(db, () => {
      const run = get(id);
      if (!run || run.report) throw new TeamConflict("Run is closed.");
      assertAuthority(ctx, run);
      apply(run);
      write(run);
      return run;
    });
  }

  function fail(id: string, err: unknown) {
    // A shutdown leaves the run active so the next production boot resumes it.
    if (!active.has(id) || stopping) return;
    if (!(err instanceof TeamConflict)) console.warn("Team run ended", err);
    finish(id, "attention",
      err instanceof TeamConflict ? err.message : "Turn or runtime unavailable. Check the report before retrying.");
  }

  type Message = { run: TeamRun; current(): boolean; accepted: boolean; claimed: boolean; newChats: number };
  const messages = new Map<string, Message>();
  const declined = new Map<string, string>();

  function directMessage(coordinatorId: string, clientMessageId: string, prompt: string) {
    const links = ctx.taskStore.listTaskLinksBySession([coordinatorId]).get(coordinatorId);
    if (links?.length !== 1) return;
    const taskId = links[0].id;
    const config = ctx.teamOutcomeStore?.config(taskId);
    if (config?.coordinatorId !== coordinatorId) return;
    const id = createHash("sha256").update(JSON.stringify([coordinatorId, clientMessageId])).digest("hex");
    const task = ctx.taskStore.getTask(taskId);
    if (!task || get(id) || !prompt.trim() || prompt.length > 8000) return;
    const startedAt = Date.now();
    const run: TeamRun = { taskId, id, coordinatorId, version: config.version, startedAt,
      previousId: latest(taskId)?.id ?? null,
      taskCwd: task.cwd, instructions: task.instructions ?? "", goal: prompt,
      scope: "Stay within the user's request and task rules. No additional permissions.",
      material: "", build: "", mode: "project", cost: "postpaid", model: "Task chat models",
      workspaces: { [coordinatorId]: ctx.sessionManager.getEffectiveSessionCwd(coordinatorId) ?? "" },
      participants: [], phase: "plan", items: [], attempts: [{ id: "request", role: "plan", status: "sent" }] };
    // Readiness is checked when the coordinator starts and before every send, not here.
    try { assertAuthority(ctx, run); }
    catch (err) {
      if (!(err instanceof TeamConflict)) throw err;
      declined.set(coordinatorId, err.message);
      console.warn(`[team] No run request for ${coordinatorId.slice(0, 8)}: ${err.message}`);
      return;
    }
    declined.delete(coordinatorId);
    const msg: Message = { run, current: () => false, accepted: false, claimed: false, newChats: 0 };
    return {
      bind: (current: () => boolean) => { msg.current = current; messages.set(coordinatorId, msg); },
      accepted: () => { msg.accepted = true; },
      released: (done: boolean) => {
        if (messages.get(coordinatorId) !== msg) return;
        messages.delete(coordinatorId);
        if (!active.has(id)) return;
        // Release precedes idle and following a runtime turn. Never send from inside it.
        queueMicrotask(() => {
          if (!done) fail(id, new TeamConflict("Coordinator turn interrupted. Nothing dispatched."));
          else void drive(id, msg.newChats).catch(err => fail(id, err));
        });
      },
    };
  }

  function requestId(id: string, taskId: string) {
    const msg = messages.get(id);
    if (msg?.accepted && msg.current() && msg.run.taskId === taskId) return msg.run.id;
  }

  function candidate(msg: Message, id: string) {
    const { run } = msg;
    const cwd = ctx.sessionManager.getEffectiveSessionCwd(id) ?? "";
    assertReady(db, ctx, { ...run, workspaces: { ...run.workspaces, [id]: cwd } }, id);
    return cwd;
  }

  function eligibility(lead: string, id: string) {
    const msg = messages.get(lead);
    if (!msg || id === lead) return;
    try { return { workspace: candidate(msg, id) }; }
    catch (err) { if (err instanceof TeamConflict) return { unavailable: err.message }; throw err; }
  }

  async function start(lead: string, taskId: string, token: string, ids: string[], fresh: number, canRecruit = false, signal?: AbortSignal) {
    const msg = messages.get(lead);
    const check = () => {
      if (signal?.aborted || !token || !msg || messages.get(lead) !== msg || requestId(lead, taskId) !== token) {
        throw new TeamConflict("Start requires a fresh direct instruction in the idle coordinator chat.");
      }
      assertReady(db, ctx, msg.run, lead, "request");
    };
    check();
    if (!msg || msg.claimed) throw new TeamConflict("Already requested. Yield without sending anything.");
    if (new Set(ids).size !== ids.length || ids.includes(lead) || !Number.isSafeInteger(fresh) || fresh < 0
      || ids.length + fresh < 1) {
      throw new TeamConflict("Select distinct workers or request new chats. Exclude the coordinator.");
    }
    const { run } = msg;
    for (const id of ids) run.workspaces![id] = candidate(msg, id);
    run.participants = [...ids];
    run.canRecruit = canRecruit;
    msg.newChats = fresh;
    msg.claimed = true;
    runImmediateTransaction(db, () => {
      check();
      for (const id of ids) assertReady(db, ctx, run, id);
      if (get(run.id) || run.previousId !== (latest(taskId)?.id ?? null)
        || db.prepare("SELECT 1 FROM team_runs WHERE active=1 AND (taskId=? OR coordinatorId=?)").get(taskId, lead)) {
        throw new TeamConflict("Team request already used or superseded.");
      }
      db.prepare("INSERT INTO team_runs(id,taskId,coordinatorId,active,data) VALUES(?,?,?,1,?)")
        .run(run.id, taskId, lead, JSON.stringify(run));
    });
    active.add(run.id);
    notify(taskId);
  }

  async function addWorkers(id: string, fresh: number) {
    const run = get(id);
    if (!run || run.report) throw new TeamConflict("Run closed.");
    const ready = () => {
      if (!active.has(id) || get(id)?.report) throw new TeamConflict("Run closed.");
      assertReady(db, ctx, run);
    };
    for (let i = 0; i < fresh; i++) {
      ready();
      await checkRuntime(ctx, run.coordinatorId);
      ready();
      const task = ctx.taskStore.getTask(run.taskId)!;
      const cwd = run.workspaces![run.coordinatorId];
      const { sessionId } = await ctx.sessionManager.createTaskSession(task.id, task.title, task.workItems,
        task.notes, cwd, undefined, { onCreateStarting: ready });
      ready();
      ctx.taskStore.linkSession(task.id, sessionId);
      edit(id, r => {
        r.participants!.push(sessionId);
        (r.recruited ??= []).push(sessionId);
        r.workspaces![sessionId] = cwd;
        assertParticipant(ctx, r, sessionId);
      });
      notify(task.id);
    }
  }

  async function drive(id: string, fresh: number) {
    edit(id, r => { r.attempts[0].status = "returned"; });
    if (fresh) await addWorkers(id, fresh);
    const { complete, summary } = await project.drive(id);
    finish(id, complete ? "complete" : "attention", summary);
  }

  function stop(taskId: string, id: string, key?: string) {
    if (get(id)?.taskId !== taskId) throw new TeamConflict("Unknown run.");
    if (key === undefined) finish(id, "stopped", "Stopped. Sent work may still incur charges; later replies are ignored.");
    else {
      edit(id, r => {
        const item = r.items.find(i => i.key === key);
        if (!item || item.state === "accepted") throw new TeamConflict("Select an unfinished brief.");
        if (item.state === "gap") return;
        item.state = "gap";
        if (r.mode !== "project") item.revision++;
        item.reason = "Brief withdrawn. Revised scope needs a new launch.";
      });
      notify(taskId);
    }
  }

  function participantRuns(id: string) {
    return [...active.keys()].map(get).filter((run): run is TeamRun =>
      !!run && (run.coordinatorId === id || !!run.participants?.includes(id)));
  }

  function reservesChat(id: string) {
    return messages.get(id)?.claimed === true || participantRuns(id).length > 0;
  }

  /** A newer message replaces an unused request; a claimed one still hands off to its run. */
  function forgetRequest(id: string) {
    if (!messages.get(id)?.claimed) messages.delete(id);
  }

  /** Why the coordinator's current message carries no run request, when Bridge knows. */
  function requestRefusal(id: string) {
    return declined.get(id);
  }

  // Stop in the coordinator chat ends its run; Stop in a worker chat ends only that turn.
  function stopForSession(id: string) {
    messages.delete(id);
    // Shutdown aborts every chat; that is a restart, not a user taking over.
    if (stopping) return;
    for (const run of participantRuns(id)) if (run.coordinatorId === id) stop(run.taskId, run.id);
  }

  ctx.globalBus.subscribe(event => {
    if (!["task:changed", "session:busy", "session:archived", "session:user-input", "session:stalled"].includes(event.type)) return;
    for (const id of active.keys()) {
      const run = get(id);
      if (!run) { active.delete(id); continue; }
      if (event.taskId && event.taskId !== run.taskId || event.sessionId && event.sessionId !== run.coordinatorId) continue;
      try {
        assertAuthority(ctx, run);
      } catch (err) { fail(id, err); }
    }
  });
  const activeLeads = () => [...active.keys()].flatMap(id => get(id)?.coordinatorId ?? []);
  function handoffRefusal(id: string) {
    const msg = messages.get(id);
    if (msg?.claimed && get(msg.run.id)) return "Team work reserved. Yield now without additional tools.";
  }
  function shutdown() { stopping = true; }
  return { get, latest, resumeAfterRestart, shutdown, directMessage, requestId, eligibility, start, handoffRefusal, stop, stopForSession, forgetRequest, requestRefusal, reservesChat, activeLeads, project };
}

export type TeamRunService = ReturnType<typeof createTeamRunService>;
