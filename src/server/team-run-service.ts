import { randomUUID } from "node:crypto";
import type { Brief, TeamRun } from "../shared/team.js";
import type { AppContext } from "./app-context.js";
import type { DatabaseSync } from "./db.js";
import { BOOT_RESUME_COOLDOWN_MS, cancelScheduledRestartResume } from "./restart-resume.js";
import { setSessionsArchived } from "./session-archive.js";
import { TeamConflict } from "./team-store.js";

export type TeamArgs = {
  taskId: string; action: "list" | "start" | "assign" | "accept" | "withdraw" | "conclude" | "block";
  key?: string; goal?: string; newChats?: number; ownerId?: string; title?: string; next?: string;
  question?: string; summary?: string; coverage?: "complete" | "gap";
};
type Stored = TeamRun & { mode?: string };
type Turn = { runId: string; key?: string };

const RECHECK_MS = 30_000;
const WAKE = new Set(["session:idle", "session:user-input", "session:archived", "sessions:changed", "task:changed", "backend:status"]);
const text = (value?: string) => {
  if (!value?.trim()) throw new TeamConflict("A required field was blank. Supply a value.");
  return value.trim();
};

function workerPrompt(run: TeamRun, b: Brief) {
  return `Team brief "${b.key}" on task ${run.taskId}. Goal: ${run.goal}\nYour brief: ${b.title}\nNext: ${b.next}`
    + `${b.note ? `\nNote: ${b.note}` : ""}\nDo only this brief and check current artifacts first. Decide routine choices yourself. `
    + `When it is done, prove it with verify_complete and outcome {taskId: "${run.taskId}", key: "${b.key}"}. If only the `
    + "coordinator or the user can decide something, task_outcomes block with your question. End with task_complete.";
}

function leadPrompt(run: TeamRun, briefs: Brief[], nudge: boolean) {
  const lines = briefs.filter(b => b.state !== "dropped").map(b => `- ${b.key} (${b.state}, owner ${b.ownerId}): ${b.title}`
    + `${b.question ? ` Question: ${b.question}` : ""}${b.reportId ? ` Report: ${b.reportId}` : ""}${b.note ? ` ${b.note}` : ""}`);
  return `Team ${nudge ? "check-in" : "review"} for task ${run.taskId}. Goal: ${run.goal}\n${lines.join("\n") || "No briefs yet."}\n`
    + (nudge ? "Nothing is open or running and the run is not concluded. Assign the remaining work or conclude.\n" : "")
    + "Check submitted work, then accept it or assign it again with corrections. Answer a blocked brief by assigning it with "
    + "the answer in next. Assign or withdraw returned briefs. When the goal is met, conclude and report to the user here.";
}

export function createTeamRunService(db: DatabaseSync, ctx: AppContext) {
  const store = ctx.teamStore!;
  const turns = new Map<string, Turn>();
  const review = new Set<string>();
  // Recruited chats still busy or asking when their run ended; archived once they are free.
  const archiveWhenFree = new Set<string>();
  let stopping = false, scheduled = false;
  const m = () => ctx.sessionManager;
  const notify = (taskId: string) => ctx.globalBus.emit({ type: "task:changed", taskId });
  const decode = (row: unknown) => row ? JSON.parse((row as { data: string }).data) as Stored : undefined;
  const latest = (taskId: string) => decode(db.prepare("SELECT data FROM team_runs WHERE taskId=? ORDER BY rowid DESC LIMIT 1").get(taskId));
  const active = () => db.prepare("SELECT data FROM team_runs WHERE active=1").all().map(row => decode(row)!);
  const current = (taskId: string) => decode(db.prepare("SELECT data FROM team_runs WHERE taskId=? AND active=1").get(taskId));
  const write = (run: TeamRun) => db.prepare("UPDATE team_runs SET active=?, data=? WHERE id=?")
    .run(run.report ? 0 : 1, JSON.stringify(run), run.id);
  const asking = (taskId: string, id: string) => m().getPendingUserInputCount(id) > 0 || !store.available(taskId).includes(id);

  function schedule() {
    if (scheduled || stopping) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      try { pass(); } catch (err) { console.warn("[team-run] Check failed", err); }
    });
  }

  function finish(run: TeamRun, status: string, summary: string) {
    for (const b of store.list(run.taskId)) {
      if (b.state === "working") store.save(run.taskId, { ...b, state: "returned", note: "The run ended while this was running." });
    }
    run.report = { at: Date.now(), status, summary };
    delete run.waiting;
    write(run);
    review.delete(run.id);
    for (const [sid, turn] of turns) if (turn.runId === run.id) turns.delete(sid);
    const briefs = store.list(run.taskId).filter(b => b.state !== "dropped");
    ctx.taskHistoryStore?.addEntry(run.taskId, `Team run ${status}. ${briefs.filter(b => b.state === "accepted").length}/`
      + `${briefs.length} briefs accepted. ${summary}`, { source: "system", sessionId: run.coordinatorId });
    for (const id of run.recruited ?? []) archiveWhenFree.add(id);
    archiveFreeChats();
    notify(run.taskId);
  }

  function archiveFreeChats() {
    const free = [...archiveWhenFree].filter(id => !m().isSessionBusy(id) && m().getPendingUserInputCount(id) === 0);
    for (const id of free) archiveWhenFree.delete(id);
    if (free.length) setSessionsArchived(ctx, free, true);
  }

  function send(run: TeamRun, sid: string, prompt: string, displayPrompt: string, key?: string) {
    try {
      m().startWork(sid, prompt, undefined, { promptSource: "automation-team", attentionMode: "quiet", displayPrompt,
        clientMessageId: randomUUID(), mode: key ? "autopilot" : "interactive" });
    } catch (err) {
      console.warn(`[team-run] [${sid.slice(0, 8)}] Turn not sent; waiting`, err);
      return false;
    }
    turns.set(sid, { runId: run.id, key });
    return true;
  }

  // A worker turn that ended without proof or a block goes back to the coordinator, never resent.
  function settle(sid: string, { runId, key }: Turn) {
    turns.delete(sid);
    const run = active().find(r => r.id === runId);
    const b = run && key ? store.get(run.taskId, key) : undefined;
    if (!run || !b) return;
    if (b.state === "working") store.save(run.taskId, { ...b, state: "returned", note: "Turn ended without proof or a block." });
    if (b.state !== "accepted" && b.state !== "dropped") review.add(run.id);
    notify(run.taskId);
  }

  function pump(run: TeamRun) {
    const before = JSON.stringify(run);
    let waiting: string | undefined;
    for (const b of store.list(run.taskId)) {
      if (b.state !== "open" || turns.has(b.ownerId)) continue;
      if (m().isSessionBusy(b.ownerId) || asking(run.taskId, b.ownerId)
        || !send(run, b.ownerId, workerPrompt(run, b), `Team brief · ${b.title}`, b.key)) waiting ??= b.ownerId;
      else store.save(run.taskId, { ...b, state: "working" });
    }
    const briefs = store.list(run.taskId);
    const busy = briefs.some(b => b.state === "open" || b.state === "working");
    if (busy) run.nudged = false;
    const lead = run.coordinatorId;
    if (!turns.has(lead) && (review.has(run.id) || !busy)) {
      const nudge = !review.has(run.id);
      // One check-in when the coordinator yields with nothing running; then the run waits for it.
      if (asking(run.taskId, lead) || (nudge && run.nudged)) waiting ??= lead;
      else if (!m().isSessionBusy(lead) && send(run, lead, leadPrompt(run, briefs, nudge), nudge ? "Team check-in" : "Team review")) {
        review.delete(run.id);
        run.nudged = nudge;
      }
    }
    run.waiting = waiting;
    if (JSON.stringify(run) === before) return;
    write(run);
    notify(run.taskId);
  }

  function pass() {
    if (stopping || m().getBackendUnavailableReason()) return;
    for (const [sid, turn] of [...turns]) if (!m().isSessionBusy(sid)) settle(sid, turn);
    archiveFreeChats();
    for (const run of active()) {
      if (ctx.taskStore.getTask(run.taskId)?.status !== "active") finish(run, "stopped", "The task was closed.");
      else if (store.coordinator(run.taskId) !== run.coordinatorId) finish(run, "stopped", "Coordination was turned off or moved.");
      else pump(run);
    }
  }

  async function recruit(id: string, count: number) {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const run = active().find(r => r.id === id);
      const task = run && ctx.taskStore.getTask(run.taskId);
      if (!run || !task) break;
      const { sessionId } = await m().createTaskSession(task.id, task.title, task.workItems, task.notes,
        m().getEffectiveSessionCwd(run.coordinatorId));
      ctx.taskStore.linkSession(task.id, sessionId);
      const live = active().find(r => r.id === id) ?? run;
      (live.recruited ??= []).push(sessionId);
      write(live);
      ids.push(sessionId);
    }
    return ids;
  }

  function lead(sessionId: string, taskId: string) {
    if (store.coordinator(taskId) !== sessionId || ctx.taskStore.getTask(taskId)?.status !== "active") {
      throw new TeamConflict("Only this task's coordinator can do that.");
    }
    return current(taskId);
  }

  async function start(sessionId: string, taskId: string, goal?: string, newChats = 0) {
    if (lead(sessionId, taskId)) throw new TeamConflict("A team run is already active for this task.");
    const run: TeamRun = { id: randomUUID(), taskId, coordinatorId: sessionId, goal: text(goal), startedAt: Date.now() };
    db.prepare("INSERT INTO team_runs(id,taskId,coordinatorId,active,data) VALUES(?,?,?,1,?)").run(run.id, taskId, sessionId, JSON.stringify(run));
    const recruited = await recruit(run.id, newChats);
    notify(taskId);
    schedule();
    return { started: true, recruited, next: "Assign briefs now. Bridge sends each one when its owner is free and returns to you." };
  }

  // An owner's report outside a Bridge turn reaches the coordinator now, else when its turn ends.
  function change(taskId: string, b: Brief, owner?: string) {
    store.save(taskId, b);
    const run = current(taskId);
    if (run && owner && !turns.has(owner)) review.add(run.id);
    notify(taskId);
    schedule();
    return { success: true, brief: b };
  }

  function owned(sessionId: string, taskId: string, key?: string) {
    const b = store.get(taskId, text(key));
    if (b?.ownerId !== sessionId) throw new TeamConflict("Only the brief's owner can report on it.");
    if (b.state === "accepted" || b.state === "dropped") throw new TeamConflict("This brief is closed.");
    return b;
  }

  async function act(sessionId: string, a: TeamArgs) {
    const { taskId } = a;
    if (a.action === "block") return change(taskId, { ...owned(sessionId, taskId, a.key), state: "blocked", question: text(a.question) }, sessionId);
    const run = lead(sessionId, taskId);
    const b = a.key ? store.get(taskId, a.key) : undefined;
    if (a.action === "conclude") {
      const briefs = store.list(taskId);
      if (!run) throw new TeamConflict("No team run is active.");
      if (briefs.some(x => x.state === "working")) throw new TeamConflict("Briefs are still running. Bridge returns when they finish.");
      if (a.coverage === "complete" && briefs.some(x => x.state !== "accepted" && x.state !== "dropped")) {
        throw new TeamConflict("Not every brief is accepted. Conclude with gap or finish them first.");
      }
      finish(run, a.coverage === "complete" ? "complete" : "gap", text(a.summary));
      return { success: true, concluded: true };
    }
    if (a.action === "assign") {
      const key = text(a.key);
      if (!/^[a-z][a-z0-9-]{0,39}$/.test(key)) throw new TeamConflict("Use a short lowercase key starting with a letter.");
      if (b?.state === "working") throw new TeamConflict("This brief is running. Bridge returns when it ends.");
      const ownerId = a.ownerId ?? b?.ownerId ?? (run ? (await recruit(run.id, 1))[0] : undefined);
      if (!ownerId || ownerId === sessionId || !store.available(taskId).includes(ownerId)) {
        throw new TeamConflict("Choose an owner chat linked to this task, other than yours.");
      }
      return change(taskId, { key, ownerId, title: text(a.title ?? b?.title), next: text(a.next), state: "open" });
    }
    if (!b) throw new TeamConflict("No such brief. List briefs first.");
    if (a.action === "accept" && b.state !== "submitted") throw new TeamConflict("Only submitted proof can be accepted.");
    return change(taskId, { ...b, state: a.action === "accept" ? "accepted" : "dropped" });
  }

  function submit<T extends { report: { id: string } }>(sessionId: string, proof: { taskId: string; key: string }, record: () => T) {
    const b = owned(sessionId, proof.taskId, proof.key);
    const result = record();
    change(proof.taskId, { ...b, state: "submitted", reportId: result.report.id, question: undefined, note: undefined }, sessionId);
    return result;
  }

  function list(sessionId: string, taskId: string) {
    const view = store.view(taskId);
    if (!view.coordinatorId || !view.availableIds.includes(sessionId)) throw new TeamConflict("This chat has no team on that task.");
    return { ...view, run: latest(taskId), chats: view.availableIds.map(id => ({ id, title: ctx.sessionTitles.getTitle(id) })) };
  }

  /** The user's Stop in the coordinator chat ends its run; in a worker chat, only that job. */
  function stopForSession(sessionId: string) {
    for (const run of active()) if (run.coordinatorId === sessionId) finish(run, "stopped", "Stopped from the coordinator chat.");
  }

  function stop(taskId: string) {
    const run = current(taskId);
    if (run) finish(run, "stopped", "Stopped by the user.");
  }

  // Production boot, before chat recovery: the run resends its own interrupted briefs.
  function resumeAfterRestart() {
    for (const run of active()) {
      if (run.mode) {
        finish(run, "interrupted", "The Bridge was updated. Ask the coordinator to start again.");
        continue;
      }
      const again = !!run.resumedAt && Date.now() - run.resumedAt < BOOT_RESUME_COOLDOWN_MS;
      const briefs = store.list(run.taskId);
      for (const b of briefs.filter(x => x.state === "working")) {
        store.save(run.taskId, { ...b, state: again ? "returned" : "open",
          note: again ? "Interrupted by restarts twice. Assign it again to retry." : "Interrupted by a Bridge restart. Check artifacts first." });
      }
      for (const sid of [run.coordinatorId, ...briefs.map(b => b.ownerId)]) {
        ctx.interruptedRunStore?.clear(sid);
        if (ctx.deferredPromptStore) cancelScheduledRestartResume({ deferredPromptStore: ctx.deferredPromptStore, globalBus: ctx.globalBus }, sid);
      }
      if (again) review.add(run.id);
      run.resumedAt = Date.now();
      write(run);
    }
    schedule();
  }

  // A staged preview never resumes runs copied from production.
  if (ctx.isStaging) for (const run of active()) finish(run, "interrupted", "Server changed. Nothing was resent.");
  // Events cover most changes; the recheck covers a chat that frees up without one.
  const timer = setInterval(schedule, RECHECK_MS).unref();
  ctx.globalBus.subscribe(e => { if (WAKE.has(e.type)) schedule(); });

  function shutdown() {
    stopping = true;
    clearInterval(timer);
  }

  return { latest, list, start, act, submit, stop, stopForSession, resumeAfterRestart, shutdown };
}

export type TeamRunService = ReturnType<typeof createTeamRunService>;
