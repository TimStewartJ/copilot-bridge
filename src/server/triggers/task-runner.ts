// Task & Helm triggers; checks, native decision-model gate, and atomic fire settlement.

import type { HelmWatcherEvent } from "../../shared/helm-thinker.js";
import type { TriggerDecisionResult } from "../../shared/trigger-decision.js";
import { computeRetryBackoffMs, isChatWorkWaitError, LEASE_EXPIRED_ERROR, LEASE_MS, LEASE_RENEW_INTERVAL_MS, MAX_ATTEMPTS, MAX_TIMER_DELAY_MS } from "../chat-work-runner.js";
import type { GlobalBus } from "../global-bus.js";
import type { ScheduleContext } from "../session-config-builder.js";
import type { SessionManager } from "../session-manager.js";
import type { SessionMetaStore } from "../session-meta-store.js";
import type { Task, TaskStore } from "../task-store.js";
import type { TaskHistoryStore } from "../task-history-store.js";
import type { TelemetryStore } from "../telemetry-store.js";
import { evaluateTriggerCheck, formatTriggerCheckChange, runTriggerCheck, type TriggerCheckChange } from "./check.js";
import { createTriggerDecisionGate, parseTriggerDecision } from "./decision.js";
import { isRecurringTrigger, scheduledNextRunAt } from "./chat-runner.js";
import { enforceTriggerChatRetention, resolveTriggerRunsKeep } from "./retention.js";
import { occurrenceStatus, type TriggerStore } from "./store.js";
import { isMissedOccurrence, nextRunAfter } from "./timing.js";
import type { Trigger, TriggerLane, TriggerPendingCheck } from "./types.js";

/** Chats being started at once across all task and Helm triggers. */
export const MAX_CONCURRENT_TRIGGER_LAUNCHES = 3;
export const TRIGGER_TASK_WATCHDOG_INTERVAL_MS = 60_000;
/** A trigger the Bridge had no room for is looked at again after this long, not at once. */
export const TRIGGER_TASK_WAIT_RETRY_MS = 30_000;
/** A recurring task trigger notes in task history once after this many failed runs in a row. */
export const FAILING_TASK_TRIGGER_NOTICE_AFTER = 3;
const HELM_EVENT_MAX_STDOUT_CHARS = 4096;
const HELM_EVENT_MAX_STDERR_CHARS = 1024;
const RUNNER_LANES: readonly TriggerLane[] = ["task", "helm"];

export interface TriggerTaskRunnerDeps {
  store: TriggerStore;
  taskStore: Pick<TaskStore, "getTask" | "createTask" | "deleteTask" | "linkSession" | "unlinkSession" | "attributeMomentumEventsToSchedule">;
  taskHistoryStore?: Pick<TaskHistoryStore, "addEntry" | "attributeToSchedule">;
  sessionManager: Pick<SessionManager,
    "createTaskSession" | "startWorkAndWaitForDelivery" | "deleteSession" | "abortSession" | "isSessionBusy"
    | "readSessionsFromDisk" | "getSessionCapacityWait" | "getDeferDeliveryReadiness">
    & Partial<Pick<SessionManager, "askDecision">>;
  sessionMetaStore: Pick<SessionMetaStore, "setScheduleMeta" | "isArchived" | "setArchived">;
  globalBus: GlobalBus;
  telemetryStore?: Pick<TelemetryStore, "recordSpan">;
  isStaging?: boolean;
  /** False pauses automatic Helm trigger ticks while keeping manual Run now working. */
  isHelmEnabled?: () => boolean;
  /** Runs inside settleOccurrence so Helm events commit atomically with settlement. */
  persistHelmEvent?: (event: HelmWatcherEvent) => void;
  /** Wakes HelmThinker after a Helm event commits. */
  wakeHelmEvents?: (options?: { immediate?: boolean }) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function triggerName(trigger: Trigger): string {
  return trigger.name ?? (trigger.action.kind === "new_task" ? trigger.action.title : "Trigger");
}

function checkChangeFor(trigger: Trigger): TriggerCheckChange | undefined {
  const pending = trigger.checkPending;
  if (!trigger.check || !pending) return undefined;
  return {
    command: trigger.check.command,
    fireOn: trigger.check.fireOn,
    ...(trigger.lastCheck?.output ? { previous: trigger.lastCheck.output } : {}),
    current: { exitCode: pending.exitCode, stdout: pending.stdout, stderr: pending.stderr },
  };
}

/** The prompt a started chat gets: check output, optional triage note, then trigger prompt. */
export function startedChatPrompt(trigger: Trigger, triageMessage?: string): string {
  const change = checkChangeFor(trigger);
  const parts: string[] = [];
  if (change) parts.push(formatTriggerCheckChange(change));
  if (triageMessage?.trim()) parts.push(`Trigger triage summary:\n${triageMessage.trim()}`);
  parts.push(trigger.prompt);
  return parts.join("\n\n");
}

export function createTriggerTaskRunner(deps: TriggerTaskRunnerDeps) {
  const { store, taskStore, sessionManager, globalBus } = deps;
  const classify = createTriggerDecisionGate((request) => {
    if (!sessionManager.askDecision) return Promise.reject(new Error("Decision model unavailable."));
    return sessionManager.askDecision(request);
  });
  let started = false;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setInterval> | undefined;
  let passPromise: Promise<void> | undefined;
  let rerun = false;
  const inFlight = new Map<string, Promise<void>>();
  /** Triggers that had to wait for room, and when to try them again. */
  const waitingUntil = new Map<string, number>();

  function holdForRoom(id: string): void {
    waitingUntil.set(id, Date.now() + TRIGGER_TASK_WAIT_RETRY_MS);
  }

  function emitChanged(trigger: Pick<Trigger, "id" | "taskId">): void {
    globalBus.emit({ type: "trigger:changed", triggerId: trigger.id, ...(trigger.taskId ? { taskId: trigger.taskId } : {}) });
  }

  function historyNote(trigger: Trigger, text: string): void {
    if (!trigger.taskId || !deps.taskHistoryStore) return;
    try {
      deps.taskHistoryStore.addEntry(trigger.taskId, text, { source: "system", scheduleId: trigger.id, scheduleName: triggerName(trigger) });
    } catch (error) {
      console.warn(`[trigger-task-runner] Could not write task history for trigger ${trigger.id}:`, errorMessage(error));
    }
  }

  function recordSpan(name: string, metadata: Record<string, unknown>): void {
    try {
      deps.telemetryStore?.recordSpan({ name, duration: 0, metadata, source: "server" });
    } catch { /* telemetry is best effort */ }
  }

  // ── Outcomes ─────────────────────────────────────────────────────

  function failRun(trigger: Trigger, claimToken: string, error: string): void {
    const now = new Date();
    if (!isRecurringTrigger(trigger)) {
      if (trigger.attempts >= MAX_ATTEMPTS) {
        if (store.settleOccurrence(trigger.id, claimToken, { status: "failed", error })) {
          historyNote(trigger, `Trigger "${triggerName(trigger)}" failed after ${trigger.attempts} tries and stopped. Last error: ${error}`);
        }
        return;
      }
      store.retryLater(trigger.id, claimToken, new Date(now.getTime() + computeRetryBackoffMs(trigger.attempts)).toISOString(), error);
      return;
    }
    const updated = store.settleOccurrence(trigger.id, claimToken, {
      nextRunAt: scheduledNextRunAt(trigger, now),
      error,
      // Always keep any pending check written during this occurrence before the error.
      keepPending: true,
    });
    if (updated && trigger.attempts === FAILING_TASK_TRIGGER_NOTICE_AFTER) {
      historyNote(trigger, `The last ${trigger.attempts} runs of trigger "${triggerName(trigger)}" failed. It stays active. Last error: ${error}`);
    }
  }

  /** Settle a run whose lease ran out: one that already recorded its chat counts as fired. */
  function recoverExpired(trigger: Trigger): void {
    const claimToken = trigger.claimToken!;
    const run = store.findRunByOccurrence(trigger.id, claimToken);
    if (run) {
      store.settleOccurrence(trigger.id, claimToken, {
        nextRunAt: scheduledNextRunAt(trigger, new Date()),
        fired: true,
        sessionId: run.sessionId,
        ...(run.taskId ? { taskId: run.taskId } : {}),
      });
    } else {
      failRun(trigger, claimToken, LEASE_EXPIRED_ERROR);
    }
    emitChanged(trigger);
  }

  // ── Starting a chat ──────────────────────────────────────────────

  async function rollback(taskId: string, sessionId: string, createdTaskId: string | undefined): Promise<void> {
    const errors: string[] = [];
    try { taskStore.unlinkSession(taskId, sessionId); } catch { /* the task may already be gone */ }
    try {
      if (sessionManager.isSessionBusy(sessionId)) await sessionManager.abortSession(sessionId);
    } catch (error) {
      errors.push(`abort failed: ${errorMessage(error)}`);
    }
    try {
      await sessionManager.deleteSession(sessionId);
    } catch (error) {
      errors.push(`delete failed: ${errorMessage(error)}`);
    }
    if (createdTaskId) {
      try { taskStore.deleteTask(createdTaskId); } catch (error) { errors.push(`task delete failed: ${errorMessage(error)}`); }
    }
    if (errors.length > 0) console.warn(`[trigger-task-runner] Rolling back chat ${sessionId.slice(0, 8)}: ${errors.join("; ")}`);
  }

  async function launch(trigger: Trigger, owner: Task, occurrence: string, triageMessage?: string): Promise<{ sessionId: string; taskId?: string }> {
    const action = trigger.action;
    let target = owner;
    let createdTaskId: string | undefined;
    if (action.kind === "new_task") {
      target = taskStore.createTask(action.title, owner.groupId ?? null);
      createdTaskId = target.id;
    }
    const context: ScheduleContext = {
      name: triggerName(trigger),
      type: isRecurringTrigger(trigger) ? "cron" : "once",
      runCount: trigger.fireCount,
      ...(trigger.lastFiredAt ? { lastRunAt: trigger.lastFiredAt } : {}),
      ...((action.kind === "new_chat" || action.kind === "new_task") && action.modelTier ? { modelTier: action.modelTier } : {}),
      ...((action.kind === "new_chat" || action.kind === "new_task") && action.playbook ? { playbook: action.playbook } : {}),
      ...(action.kind === "new_chat" && trigger.lastSessionId ? { previousSessionId: trigger.lastSessionId } : {}),
    };
    let sessionId: string;
    try {
      ({ sessionId } = await sessionManager.createTaskSession(
        target.id, target.title, target.workItems, target.notes, target.cwd, context,
      ));
    } catch (error) {
      if (createdTaskId) {
        try { taskStore.deleteTask(createdTaskId); } catch { /* the error below is what matters */ }
      }
      throw error;
    }
    try {
      // Link and record before launch, so a crash leaves the chat visible and the run not repeated.
      taskStore.linkSession(target.id, sessionId);
      store.recordRun({ triggerId: trigger.id, sessionId, ...(createdTaskId ? { taskId: createdTaskId } : {}), occurrence });
      await sessionManager.startWorkAndWaitForDelivery(sessionId, startedChatPrompt(trigger, triageMessage), undefined, { origin: "schedule", promptSource: "automation-schedule" });
    } catch (error) {
      store.deleteRunByOccurrence(trigger.id, occurrence);
      await rollback(target.id, sessionId, createdTaskId);
      throw error;
    }
    if (createdTaskId) {
      historyNote({ ...trigger, taskId: createdTaskId }, `Created by trigger "${triggerName(trigger)}" of task "${owner.title}".`);
    }
    return { sessionId, ...(createdTaskId ? { taskId: createdTaskId } : {}) };
  }

  async function afterFire(trigger: Trigger, sessionId: string): Promise<void> {
    const name = triggerName(trigger);
    try {
      deps.sessionMetaStore.setScheduleMeta(sessionId, trigger.id, name);
      taskStore.attributeMomentumEventsToSchedule(sessionId, trigger.id, name);
      deps.taskHistoryStore?.attributeToSchedule(sessionId, trigger.id, name);
    } catch (error) {
      console.warn(`[trigger-task-runner] Could not attribute chat ${sessionId.slice(0, 8)} to trigger "${name}":`, errorMessage(error));
    }
    if (trigger.action.kind !== "new_chat") return;
    try {
      const retention = await enforceTriggerChatRetention({
        triggerId: trigger.id,
        keepChats: trigger.action.keepChats,
        triggerStore: store,
        sessionMetaStore: deps.sessionMetaStore,
        sessionManager,
        globalBus,
      });
      store.pruneRuns(trigger.id, resolveTriggerRunsKeep(trigger.action.keepChats), retention.retainableSessionIds);
    } catch (error) {
      console.warn(`[trigger-task-runner] Retention failed for trigger "${name}":`, errorMessage(error));
    }
  }

  // ── One occurrence ───────────────────────────────────────────────

  async function runClaimed(claimed: Trigger, claimToken: string, owner: Task | undefined): Promise<void> {
    let trigger = claimed;
    const now = new Date();
    const isHelm = trigger.action.kind === "helm";
    const checkCwd = trigger.check?.cwd ?? owner?.cwd ?? process.cwd();
    const recurring = isRecurringTrigger(trigger);
    let decisionResult: TriggerDecisionResult | undefined = trigger.checkPending?.decision;
    let triageMessage: string | undefined;

    if (trigger.check && !trigger.checkPending && (!trigger.runNow || isHelm)) {
      const result = await runTriggerCheck(trigger.check, checkCwd);
      const at = new Date();
      if (trigger.runNow && isHelm) {
        const pending: TriggerPendingCheck = { ...result, at: at.toISOString() };
        if (!store.savePendingCheck(trigger.id, claimToken, pending)) return;
        trigger = { ...trigger, checkPending: pending };
      } else {
        const evaluated = evaluateTriggerCheck(trigger.check, result, trigger.lastCheck?.fingerprint);
        if (!evaluated.fire) {
          store.settleOccurrence(trigger.id, claimToken, {
            nextRunAt: scheduledNextRunAt(trigger, at),
            check: { result, at: at.toISOString(), outcome: evaluated.outcome },
          }, at.toISOString());
          return;
        }
        const pending: TriggerPendingCheck = { ...result, at: at.toISOString(), ...(evaluated.stop ? { stop: true } : {}) };
        const canContinue = (next: string | undefined) => occurrenceStatus(trigger, trigger.runCount + 1, next) === "active";
        const actionDecision = "decision" in trigger.action ? trigger.action.decision : undefined;
        const parsedDecision = actionDecision ? parseTriggerDecision(actionDecision) : undefined;
        // Same decision-model gate as chat triggers: clear continue skips; notify/fallback wakes.
        if (
          parsedDecision && "spec" in parsedDecision && parsedDecision.spec
          && recurring && !pending.stop && canContinue(scheduledNextRunAt(trigger, at))
        ) {
          if (store.get(trigger.id)?.claimToken !== claimToken) return;
          const route = await classify(parsedDecision.spec, pending, trigger.lastCheck?.output);
          decisionResult = route;
          if (route.route === "continue") {
            const settledAt = new Date();
            const nextRunAt = scheduledNextRunAt(trigger, settledAt);
            if (canContinue(nextRunAt)) {
              store.settleOccurrence(trigger.id, claimToken, {
                nextRunAt,
                fired: false,
                check: { result: pending, at: pending.at, outcome: evaluated.outcome, decision: route },
              }, settledAt.toISOString());
              return;
            }
          } else if (route.route === "notify") {
            triageMessage = parsedDecision.spec.notifyMessage;
          }
        }
        const savedPending: TriggerPendingCheck = decisionResult?.route === "worker"
          ? { ...pending, decision: decisionResult }
          : pending;
        if (!store.savePendingCheck(trigger.id, claimToken, savedPending)) return;
        trigger = { ...trigger, checkPending: savedPending };
      }
    }

    const pending = trigger.checkPending;
    const stopAfter = pending?.stop === true;
    const settledCheck = pending && trigger.check
      ? {
          check: {
            result: pending,
            at: pending.at,
            outcome: trigger.check.fireOn === "exit_code" ? "fired" as const : "changed" as const,
            ...(decisionResult ? { decision: decisionResult } : {}),
          },
        }
      : {};

    // One open task at a time: a firing result waits until the task made last is finished.
    if (trigger.action.kind === "new_task" && !trigger.runNow && trigger.lastTaskId) {
      const last = taskStore.getTask(trigger.lastTaskId);
      if (last && last.status === "active") {
        store.settleOccurrence(trigger.id, claimToken, { nextRunAt: scheduledNextRunAt(trigger, now), keepPending: true });
        return;
      }
    }

    if (isHelm) {
      const settledAt = new Date();
      const event: HelmWatcherEvent = {
        id: claimToken,
        watcherId: trigger.id,
        watcherName: triggerName(trigger),
        prompt: trigger.prompt,
        ...(triageMessage ? { triageMessage } : {}),
        at: settledAt.toISOString(),
        outcome: trigger.runNow ? "manual" : trigger.check?.fireOn === "exit_code" ? "fired" : "changed",
        exitCode: pending?.exitCode ?? 0,
        stdout: (pending?.stdout ?? "").slice(0, HELM_EVENT_MAX_STDOUT_CHARS),
        ...(pending?.stderr ? { stderr: pending.stderr.slice(0, HELM_EVENT_MAX_STDERR_CHARS) } : {}),
      };
      const next = recurring ? scheduledNextRunAt(trigger, settledAt) : undefined;
      const settled = store.settleOccurrence(trigger.id, claimToken, {
        nextRunAt: next,
        ...(stopAfter ? { status: "completed" as const } : {}),
        fired: true,
        ...settledCheck,
        onSettled: () => deps.persistHelmEvent?.(event),
      }, settledAt.toISOString());
      if (settled) {
        deps.wakeHelmEvents?.({ immediate: trigger.runNow });
        globalBus.emit({
          type: "trigger:fired",
          triggerId: trigger.id,
          triggerName: triggerName(trigger),
        });
      }
      return;
    }

    if (!owner) return;

    const fired = await launch(trigger, owner, claimToken, triageMessage);
    const settledAt = new Date();
    store.settleOccurrence(trigger.id, claimToken, {
      nextRunAt: scheduledNextRunAt(trigger, settledAt),
      ...(stopAfter ? { status: "completed" as const } : {}),
      fired: true,
      sessionId: fired.sessionId,
      ...(fired.taskId ? { taskId: fired.taskId } : {}),
      ...settledCheck,
    }, settledAt.toISOString());
    console.log(`[trigger-task-runner] "${triggerName(trigger)}" started chat ${fired.sessionId.slice(0, 8)}`);
    globalBus.emit({
      type: "trigger:fired",
      triggerId: trigger.id,
      triggerName: triggerName(trigger),
      taskId: fired.taskId ?? owner.id,
      sessionId: fired.sessionId,
    });
    await afterFire(trigger, fired.sessionId);
  }

  async function processOne(id: string): Promise<void> {
    const trigger = store.get(id);
    if (!trigger || trigger.status !== "active") return;
    const isHelm = trigger.action.kind === "helm";
    if (!isHelm && !trigger.taskId) return;
    if (isHelm && !trigger.runNow && (deps.isStaging || deps.isHelmEnabled?.() === false)) return;
    const owner = trigger.taskId ? taskStore.getTask(trigger.taskId) : undefined;
    const now = new Date();
    if (!isHelm && !owner) {
      // Task deletion removes its triggers; this only happens if that was interrupted.
      if (store.endWaiting(id, "cancelled", { error: "Its task no longer exists." })) emitChanged(trigger);
      return;
    }
    if (!trigger.runNow) {
      if (trigger.maxRuns !== undefined && trigger.runCount >= trigger.maxRuns) {
        if (store.endWaiting(id, "completed")) emitChanged(trigger);
        return;
      }
      if (trigger.expiresAt && Date.parse(trigger.expiresAt) <= now.getTime()) {
        if (store.endWaiting(id, "expired")) emitChanged(trigger);
        return;
      }
      if (trigger.nextRunAt && isMissedOccurrence(trigger.when, isHelm ? "helm" : "task", trigger.nextRunAt, now)) {
        const next = trigger.when.kind === "cron" ? nextRunAfter(trigger.when, now) : undefined;
        console.warn(`[trigger-task-runner] "${triggerName(trigger)}" missed its run at ${trigger.nextRunAt}; ${next ? `next at ${next}` : "it will not run"}`);
        if (next) store.update(id, { nextRunAt: next });
        else store.endWaiting(id, "expired", { error: "Missed: the Bridge was not running at its time." });
        emitChanged(trigger);
        return;
      }
    }
    if (!isHelm) {
      const wait = sessionManager.getSessionCapacityWait?.();
      if (wait) {
        store.noteWait(id, wait);
        holdForRoom(id);
        return;
      }
    }
    const claimed = store.claimDue(id, LEASE_MS);
    if (!claimed) return;
    const { claimToken } = claimed;
    emitChanged(trigger);
    const renewal = setInterval(() => {
      if (!store.renewClaim(id, claimToken, LEASE_MS)) console.warn(`[trigger-task-runner] Failed to renew lease for trigger ${id}`);
    }, LEASE_RENEW_INTERVAL_MS);
    try {
      await runClaimed(claimed.trigger, claimToken, owner);
    } catch (error) {
      const message = errorMessage(error);
      if (isChatWorkWaitError(error) || sessionManager.getDeferDeliveryReadiness?.().ready === false) {
        // The Bridge could not take the chat; the occurrence stays due and is not counted.
        store.release(id, claimToken, { error: message });
        holdForRoom(id);
      } else {
        console.error(`[trigger-task-runner] "${triggerName(claimed.trigger)}" failed: ${message}`);
        recordSpan("trigger.task_runner.failure", { triggerId: id, error: message });
        failRun(claimed.trigger, claimToken, message);
      }
    } finally {
      clearInterval(renewal);
      emitChanged(trigger);
    }
  }

  // ── Scheduling ───────────────────────────────────────────────────

  function armNext(): void {
    if (!started) return;
    clearTimeout(timer);
    const nexts = RUNNER_LANES
      .filter((lane) => lane !== "helm" || (!deps.isStaging && deps.isHelmEnabled?.() !== false))
      .map((lane) => store.getNextWakeAt(lane))
      .filter((value): value is string => Boolean(value))
      .map((value) => Date.parse(value));
    // An expired hold needs no wake: the trigger is due anyway, or the watchdog looks again.
    for (const [id, until] of waitingUntil) if (until <= Date.now()) waitingUntil.delete(id);
    const held = [...waitingUntil.values()];
    const wakeAt = Math.min(...nexts, ...held);
    if (!Number.isFinite(wakeAt)) return;
    const delay = Math.min(Math.max(1_000, wakeAt - Date.now()), MAX_TIMER_DELAY_MS);
    const scheduledGeneration = generation;
    timer = setTimeout(() => {
      if (!started || scheduledGeneration !== generation) return;
      void processDue();
    }, delay);
  }

  async function passOnce(): Promise<void> {
    const now = new Date().toISOString();
    for (const lane of RUNNER_LANES) {
      for (const trigger of store.listExpiredRunning(lane, now)) {
        if (inFlight.has(trigger.id)) continue;
        try {
          recoverExpired(trigger);
        } catch (error) {
          console.error(`[trigger-task-runner] Failed to recover trigger ${trigger.id}:`, error);
        }
      }
    }
    if (sessionManager.getDeferDeliveryReadiness?.().ready === false) return; // watchdog retries
    for (const lane of RUNNER_LANES) {
      for (const trigger of store.listDue(lane, now)) {
        if (lane === "helm" && !trigger.runNow && (deps.isStaging || deps.isHelmEnabled?.() === false)) continue;
        if (inFlight.has(trigger.id)) continue;
        const holdUntil = waitingUntil.get(trigger.id);
        if (holdUntil !== undefined && holdUntil > Date.now()) continue;
        waitingUntil.delete(trigger.id);
        if (inFlight.size >= MAX_CONCURRENT_TRIGGER_LAUNCHES) break;
        const run = processOne(trigger.id)
          .catch((error) => console.error(`[trigger-task-runner] Unexpected error for trigger ${trigger.id}:`, error))
          .finally(() => {
            inFlight.delete(trigger.id);
            if (started) void processDue();
          });
        inFlight.set(trigger.id, run);
      }
    }
  }

  function processDue(): Promise<void> {
    if (passPromise) {
      rerun = true;
      return passPromise;
    }
    passPromise = (async () => {
      try {
        do {
          rerun = false;
          await passOnce();
        } while (started && rerun);
      } finally {
        passPromise = undefined;
        armNext();
      }
    })();
    return passPromise;
  }

  return {
    start(): void {
      if (started) return;
      started = true;
      generation += 1;
      watchdog = setInterval(() => { void processDue(); }, TRIGGER_TASK_WATCHDOG_INTERVAL_MS);
      watchdog.unref?.();
      void processDue();
      console.log("[trigger-task-runner] Started");
    },
    /** Look for due triggers now: call after creating, editing or asking to run one. */
    poke(): void {
      waitingUntil.clear();
      if (started) void processDue();
    },
    shutdown(): void {
      started = false;
      generation += 1;
      clearTimeout(timer);
      clearInterval(watchdog);
      timer = undefined;
      watchdog = undefined;
      rerun = false;
    },
    /** Test hook: wait for the current pass and every launch it started. */
    async waitForIdle(): Promise<void> {
      while (passPromise || inFlight.size > 0) {
        await passPromise;
        await Promise.all(inFlight.values());
      }
    },
  };
}

export type TriggerTaskRunner = ReturnType<typeof createTriggerTaskRunner>;
