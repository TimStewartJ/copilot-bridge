import { randomUUID } from "node:crypto";
import { maxIsoTime } from "../shared/session-activity.js";
import type { Brief, TeamRun } from "../shared/team.js";
import type { AppContext } from "./app-context.js";
import type { DatabaseSync } from "./db.js";
import { BOOT_RESUME_COOLDOWN_MS, cancelScheduledRestartResume } from "./restart-resume.js";
import { setSessionsArchived } from "./session-archive.js";
import { TeamConflict } from "./team-store.js";

export type TeamArgs = {
  taskId: string; action: "list" | "start" | "assign" | "accept" | "withdraw" | "conclude" | "block";
  key?: string; goal?: string; done?: string; newChats?: number; ownerId?: string; title?: string; next?: string;
  verifies?: string;
  question?: string; summary?: string; coverage?: "complete" | "gap";
};
type Stored = TeamRun & { mode?: string };
type Turn = { runId: string; key?: string; priorActivity?: string; userPrompt?: boolean; startedAt: number; slow?: boolean };

const RECHECK_MS = 30_000;
const SLOW_MS = 45 * 60_000;
const WAKE = new Set(["session:idle", "session:user-input", "session:archived", "sessions:changed", "task:changed", "backend:status"]);
const text = (value?: string) => {
  if (!value?.trim()) throw new TeamConflict("A required field was blank. Supply a value.");
  return value.trim();
};

function workerPrompt(run: TeamRun, b: Brief) {
  return `Team brief "${b.key}" on task ${run.taskId}. Goal: ${run.goal}\nYour brief: ${b.title}\nNext: ${b.next}`
    + `${b.note ? `\nNote: ${b.note}` : ""}${b.verifies ? "\nYou are an independent checker with no knowledge of how this was built. "
      + "Try to prove it wrong: observe it yourself and report what you saw, pass or fail. Don't read team chats, reports or task history." : ""}`
    + "\nCheck current artifacts first. Do only this brief: it is the whole bar, so add no "
    + "scope, checks or gates beyond it. Decide routine choices yourself. "
    + `Prove it with verify_complete and outcome {taskId: "${run.taskId}", key: "${b.key}"}, or ask via task_outcomes block. `
    + "End with task_complete.";
}

function leadPrompt(run: TeamRun, briefs: Brief[], nudge: boolean) {
  const lines = briefs.filter(b => b.state !== "dropped").map(b => `- ${b.key} (${b.state}, owner ${b.ownerId}): ${b.title}`
    + `${b.verifies ? ` [checks ${b.verifies}]` : ""}`
    + `${b.question ? ` Question: ${b.question}` : ""}${b.reportId ? ` Report: ${b.reportId}` : ""}${b.note ? ` ${b.note}` : ""}`);
  return `Team ${nudge ? "check-in" : "review"} for task ${run.taskId}. Goal: ${run.goal}\n`
    + `${run.done ? `Done when: ${run.done}\n` : ""}${lines.join("\n") || "No briefs yet."}\n`
    + (nudge ? "Nothing is open or running and the run is not concluded. Assign the remaining work or conclude.\n" : "")
    + "Check submitted work. For anything that matters, assign a fresh-context check with verifies before you accept. Then accept "
    + "it or assign it again with corrections. Answer a blocked brief by assigning it with "
    + "the answer in next. Assign or withdraw returned briefs. Add no scope beyond the goal. "
    + "When the done condition holds, conclude and report to the user here.";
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
  const asking = (id: string) => m().getPendingUserInputCount(id) > 0;

  function activity(sid: string) {
    const meta = ctx.sessionMetaStore.getMeta(sid);
    return maxIsoTime(meta?.lastVisibleActivityAt, meta?.lastAttentionAt);
  }

  function onUserPrompt(sid: string) {
    const turn = turns.get(sid);
    if (turn) turn.userPrompt = true;
  }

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
    const priorActivity = key ? activity(sid) : undefined;
    try {
      m().startWork(sid, prompt, undefined, { promptSource: "automation-team", attentionMode: "quiet", displayPrompt,
        clientMessageId: randomUUID(), mode: key ? "autopilot" : "interactive" });
    } catch (err) {
      console.warn(`[team-run] [${sid.slice(0, 8)}] Turn not sent; waiting`, err);
      return false;
    }
    turns.set(sid, { runId: run.id, key, priorActivity, startedAt: Date.now() });
    return true;
  }

  function settle(sid: string, { runId, key, priorActivity, userPrompt }: Turn) {
    turns.delete(sid);
    if (!key) return;
    // A chat has one read point: don't hide earlier unread replies or a user's steering turn.
    if (!userPrompt && !ctx.readStateStore.isUnread(sid, priorActivity)) {
      // Quiet turns may leave the previous activity timestamp unchanged until a disk read.
      const latest = activity(sid);
      ctx.readStateStore.markRead(sid, latest === priorActivity ? undefined : latest);
      ctx.globalBus.emit({ type: "readstate:changed", readState: ctx.readStateStore.getReadState() });
    }
    const run = active().find(r => r.id === runId);
    const b = run && store.get(run.taskId, key);
    if (!run || b?.ownerId !== sid) return;
    if (b.state === "working") change(run.taskId, { ...b, state: "returned", note: "Turn ended without proof or a block." });
    if (b.state === "submitted") review.add(run.id);
  }

  function pump(run: TeamRun) {
    const before = JSON.stringify(run);
    const available = new Set(store.available(run.taskId));
    let waiting: string | undefined;
    for (const b of store.list(run.taskId)) {
      if (b.state !== "open") continue;
      if (!available.has(b.ownerId)) {
        change(run.taskId, { ...b, state: "returned", note: "Owner chat is unavailable. Assign to another chat or withdraw." });
        continue;
      }
      if (turns.has(b.ownerId)) continue;
      if (m().isSessionBusy(b.ownerId) || asking(b.ownerId)
        || !send(run, b.ownerId, workerPrompt(run, b), `Team brief · ${b.title}`, b.key)) waiting ??= b.ownerId;
      else store.save(run.taskId, { ...b, state: "working" });
    }
    for (const [sid, turn] of turns) {
      const b = turn.runId === run.id && !turn.slow && turn.key && Date.now() - turn.startedAt > SLOW_MS && store.get(run.taskId, turn.key);
      if (!b || b.ownerId !== sid || b.state !== "working") continue;
      turn.slow = true;
      change(run.taskId, { ...b, note: "Running 45+ min. Check it with read_session; withdraw or reassign to stop it." });
    }
    const briefs = store.list(run.taskId);
    const busy = briefs.some(b => b.state === "open" || b.state === "working")
      || [...turns.values()].some(t => t.runId === run.id && t.key);
    if (busy) run.nudged = false;
    const lead = run.coordinatorId;
    if (!turns.has(lead) && (review.has(run.id) || !busy)) {
      const nudge = !review.has(run.id);
      // One check-in when the coordinator yields with nothing running; then the run waits for it.
      if (!available.has(lead) || asking(lead) || (nudge && run.nudged)) waiting ??= lead;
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

  async function recruit(id: string, count: number, blind = false) {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const run = active().find(r => r.id === id);
      const task = run && ctx.taskStore.getTask(run.taskId);
      if (!run || !task) break;
      const { sessionId } = await m().createTaskSession(task.id, task.title, task.workItems, blind ? "" : task.notes,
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

  async function start(sessionId: string, taskId: string, goal?: string, newChats = 0, done?: string) {
    if (lead(sessionId, taskId)) throw new TeamConflict("A team run is already active for this task.");
    const when = done?.trim() || ctx.taskStore.getTask(taskId)?.doneWhen?.trim();
    if (!when) throw new TeamConflict("Give a pass/fail done condition: what must be true to conclude complete.");
    const run: TeamRun = { id: randomUUID(), taskId, coordinatorId: sessionId, goal: text(goal), done: when, startedAt: Date.now() };
    db.prepare("INSERT INTO team_runs(id,taskId,coordinatorId,active,data) VALUES(?,?,?,1,?)").run(run.id, taskId, sessionId, JSON.stringify(run));
    const recruited = await recruit(run.id, newChats);
    notify(taskId);
    schedule();
    return { started: true, recruited, next: "Assign briefs now. Bridge sends each one when its owner is free and returns to you." };
  }

  // Only proof from the running brief waits for its turn to end.
  function change(taskId: string, b: Brief) {
    store.save(taskId, b);
    const run = current(taskId);
    const turn = turns.get(b.ownerId);
    if (run && (b.state === "blocked" || b.state === "returned" || (b.state === "working" && b.note) || (b.state === "submitted"
      && (turn?.runId !== run.id || turn.key !== b.key)))) review.add(run.id);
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
    if (a.action === "block") return change(taskId, { ...owned(sessionId, taskId, a.key), state: "blocked", question: text(a.question) });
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
      const target = a.verifies ? store.get(taskId, a.verifies) : undefined;
      if (a.verifies && (target?.state !== "submitted" || a.ownerId || !run)) {
        throw new TeamConflict("A check verifies a submitted brief in a fresh chat Bridge recruits; omit ownerId.");
      }
      // A checker starts with no context of the work: always a new chat, never reused.
      const ownerId = target ? b?.ownerId ?? (await recruit(run!.id, 1, true))[0]
        : a.ownerId ?? b?.ownerId ?? (run ? (await recruit(run.id, 1))[0] : undefined);
      if (!ownerId || ownerId === sessionId || !store.available(taskId).includes(ownerId)
        || store.list(taskId).some(x => x.verifies && x.ownerId === ownerId && x.key !== key)) {
        throw new TeamConflict("Choose an owner chat linked to this task, other than yours or a checker's.");
      }
      const result = change(taskId, { key, ownerId, title: text(a.title ?? b?.title), next: text(a.next), state: "open",
        ...(target ? { verifies: target.key } : {}) });
      // Reassigning a running brief stops its turn, so a stuck worker can be replaced.
      if (b?.state === "working") void m().abortSession(b.ownerId).catch(() => undefined);
      return result;
    }
    if (!b) throw new TeamConflict("No such brief. List briefs first.");
    if (a.action === "accept" && b.state !== "submitted") throw new TeamConflict("Only submitted proof can be accepted.");
    if (a.action === "withdraw" && b.state === "working") void m().abortSession(b.ownerId).catch(() => undefined);
    return change(taskId, { ...b, state: a.action === "accept" ? "accepted" : "dropped" });
  }

  function submit<T extends { report: { id: string } }>(sessionId: string, proof: { taskId: string; key: string }, record: () => T) {
    const b = owned(sessionId, proof.taskId, proof.key);
    const result = record();
    change(proof.taskId, { ...b, state: "submitted", reportId: result.report.id, question: undefined, note: undefined });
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

  return { latest, list, start, act, submit, stop, stopForSession, onUserPrompt, resumeAfterRestart, shutdown };
}

export type TeamRunService = ReturnType<typeof createTeamRunService>;
