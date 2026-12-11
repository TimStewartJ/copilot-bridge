// Returns a watched chat's result to the chat that sent it work, once nothing will wake it again.

import { formatBridgeLink } from "../shared/bridge-links.js";
import type { CompletionReportStore } from "./completion-report-store.js";
import type { DeferredPromptRunner } from "./deferred-prompt-runner.js";
import type { GlobalBus, StatusEvent } from "./global-bus.js";
import type { InterruptedRunStore } from "./interrupted-run-store.js";
import type { ManagementJobStore } from "./management-job-store.js";
import type { SessionManager } from "./session-manager.js";
import { SESSION_WATCH_DELIVERY_ID_PREFIX } from "./session-watch-store.js";
import type {
  SessionWatch,
  SessionWatchResult,
  SessionWatchSource,
  SessionWatchStore,
} from "./session-watch-store.js";

/** Debounce after an event; the runtime check, not this delay, decides whether work remains. */
export const SESSION_WATCH_SETTLE_DELAY_MS = 5_000;
export const SESSION_WATCH_SWEEP_INTERVAL_MS = 60_000;
/** After a restart, interrupted runs get this long to resume before a lost run counts as ended. */
export const SESSION_WATCH_BOOT_GRACE_MS = 3 * 60_000;
/** A runtime that cannot say whether it is still working is trusted idle after this long. */
export const SESSION_WATCH_UNKNOWN_GRACE_MS = 5 * 60_000;
export const SESSION_WATCH_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
export const SESSION_WATCH_CLOSED_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const SESSION_WATCH_MAX_ACTIVE_PER_WATCHER = 50;
export const SESSION_WATCH_REPLY_HEAD_CHARS = 1_500;
export const SESSION_WATCH_REPLY_MAX_CHARS = 8_000;

export interface WatchedQuestion {
  requestId: string;
  kind: "question" | "form";
  text: string;
  choices?: string[];
}

export interface SessionWatchServiceDeps {
  store: SessionWatchStore;
  globalBus: GlobalBus;
  sessionManager: Pick<SessionManager,
    "isSessionBusy" | "isTeamReserved" | "getSessionContinuationState" | "getRuntimeWake" | "getSessionCreationState" | "readMessagesFromDisk"
  >;
  deferredPromptRunner?: () => Pick<DeferredPromptRunner, "poke"> | undefined;
  managementJobStore?: Pick<ManagementJobStore, "listActive" | "listDeploysAwaitingActivation">;
  interruptedRunStore?: Pick<InterruptedRunStore, "list">;
  completionReportStore?: Pick<CompletionReportStore, "listForSession">;
  lastReplyId?(sessionId: string): string | undefined;
  pendingQuestions(sessionId: string): WatchedQuestion[];
  sessionTitle(sessionId: string): Promise<string | undefined>;
  now?: () => number;
  settleDelayMs?: number;
  sweepIntervalMs?: number;
}

export type ArmResult =
  | { ok: true; watch: SessionWatch; joined: boolean; peerId?: string }
  | { ok: false; reason: "self" | "cycle" | "limit" | "team"; message: string };

export type SessionWaitOutcome =
  | { state: "settled"; watch: SessionWatch; result: SessionWatchResult }
  | { state: "question"; watch: SessionWatch; questions: WatchedQuestion[] }
  | { state: "timeout"; watch: SessionWatch }
  | { state: "not_running" };

type Waiter = { toolCallId?: string; resolve: (outcome: SessionWaitOutcome) => void };

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function truncateReply(text: string): string {
  if (text.length <= SESSION_WATCH_REPLY_MAX_CHARS) return text;
  const tail = SESSION_WATCH_REPLY_MAX_CHARS - SESSION_WATCH_REPLY_HEAD_CHARS;
  return `${text.slice(0, SESSION_WATCH_REPLY_HEAD_CHARS)}\n…\n${text.slice(-tail)}`;
}

/** The message a watcher gets when the watched chat finishes. Ids make each one unique. */
export function buildSessionResultPrompt(watch: SessionWatch, result: SessionWatchResult): string {
  const link = formatBridgeLink({ kind: "session", sessionId: watch.targetSessionId });
  const title = oneLine(result.title, 120);
  if (result.gone) return `[${title}](${link}) was deleted before it finished (watch ${watch.id}).`;
  if (result.deliveryUnconfirmed) {
    return `Bridge could not confirm delivery to [${title}](${link}). Check the chat before retrying (watch ${watch.id}).`;
  }
  const reply = result.reply ? truncateReply(result.reply) : "The chat finished without a reply.";
  return result.report
    ? `${reply}\n\nCompletion report (${result.report.status}): ${oneLine(result.report.summary, 600)}`
    : reply;
}

/** One notice per question; the watch stays open for the final result. */
function buildSessionQuestionPrompt(question: WatchedQuestion): string {
  const prompt = question.text.trim() || "Open the source chat to answer.";
  return question.choices?.length ? `${prompt}\nChoices: ${question.choices.join(" | ")}` : prompt;
}

export class SessionWatchService {
  private readonly deps: SessionWatchServiceDeps;
  private readonly now: () => number;
  private readonly settleDelayMs: number;
  private readonly startedAt: number;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly checking = new Map<string, Promise<void>>();
  private readonly recheck = new Set<string>();
  private readonly submitting = new Set<string>();
  private readonly waiters = new Map<string, Set<Waiter>>();
  private unsubscribe?: () => void;
  private sweepTimer?: NodeJS.Timeout;
  private disposed = false;

  constructor(deps: SessionWatchServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.settleDelayMs = deps.settleDelayMs ?? SESSION_WATCH_SETTLE_DELAY_MS;
    this.startedAt = this.now();
  }

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.deps.globalBus.subscribe((event) => this.onEvent(event));
    const interval = this.deps.sweepIntervalMs ?? SESSION_WATCH_SWEEP_INTERVAL_MS;
    this.sweepTimer = setInterval(() => void this.sweep().catch((error) => {
      console.warn("[session-watch] Sweep failed:", error);
    }), interval);
    this.sweepTimer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    for (const [watchId, waiters] of [...this.waiters.entries()]) {
      const current = this.deps.store.get(watchId);
      for (const waiter of [...waiters]) {
        if (current) waiter.resolve({ state: "timeout", watch: current });
      }
    }
    this.waiters.clear();
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  /** Whether this chat sent the target work before (any receipt, open or closed). */
  hasDelegated(watcherSessionId: string, targetSessionId: string): boolean {
    return this.deps.store.getLatest(watcherSessionId, targetSessionId) !== undefined;
  }

  isWatching(watcherSessionId: string, targetSessionId: string, peerId?: string): boolean {
    const watch = this.deps.store.getActive(watcherSessionId, targetSessionId);
    return !!watch && (peerId === undefined || watch.peerIds.includes(peerId));
  }

  /** Whether the target already waits on the watcher, directly or through other chats. */
  private wouldCycle(watcherSessionId: string, targetSessionId: string): boolean {
    const seen = new Set<string>([targetSessionId]);
    const queue = [targetSessionId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const watch of this.deps.store.listActiveForWatcher(current)) {
        if (watch.targetSessionId === watcherSessionId) return true;
        if (!seen.has(watch.targetSessionId)) {
          seen.add(watch.targetSessionId);
          queue.push(watch.targetSessionId);
        }
      }
    }
    return false;
  }

  /** Call before sending, so a run that ends quickly is not missed. */
  arm(
    watcherSessionId: string,
    targetSessionId: string,
    source: SessionWatchSource,
    options: { acceptedNow?: boolean; passive?: boolean; peerId?: string } = {},
  ): ArmResult {
    if (watcherSessionId === targetSessionId) {
      return { ok: false, reason: "self", message: "A chat cannot watch itself." };
    }
    const manager = this.deps.sessionManager;
    if (manager.isTeamReserved?.(targetSessionId) || manager.isTeamReserved?.(watcherSessionId)) {
      return { ok: false, reason: "team", message: "A team run has reserved this chat. Use read_session without waiting." };
    }
    if (this.wouldCycle(watcherSessionId, targetSessionId)) {
      return {
        ok: false,
        reason: "cycle",
        message: "That chat is already waiting on this one, so watching it back would leave both waiting. Give your answer in this chat's reply instead.",
      };
    }
    const existing = this.deps.store.getActive(watcherSessionId, targetSessionId);
    if (!existing && this.deps.store.listActiveForWatcher(watcherSessionId).length >= SESSION_WATCH_MAX_ACTIVE_PER_WATCHER) {
      return {
        ok: false,
        reason: "limit",
        message: `This chat already watches ${SESSION_WATCH_MAX_ACTIVE_PER_WATCHER} chats; stop watching some with session_watch first.`,
      };
    }
    if (existing && options.passive) return { ok: true, watch: existing, joined: true };
    const watch = this.deps.store.arm(watcherSessionId, targetSessionId, source, {
      ...(options.acceptedNow ? { acceptedAt: this.iso() } : {}),
      peerId: options.peerId,
      now: this.iso(),
    });
    if (options.peerId && !existing?.peerIds.includes(options.peerId)) {
      this.submitting.add(options.peerId);
      return { ok: true, watch, joined: existing !== undefined, peerId: options.peerId };
    }
    return { ok: true, watch, joined: existing !== undefined };
  }

  /** A retained dispatch can outlive the caller. The recipient receipt determines the result. */
  finishPeer(arm: ArmResult, submitted: boolean): void {
    if (!arm.ok || !arm.peerId) return;
    this.submitting.delete(arm.peerId);
    const state = this.deps.store.peerState(arm.watch.targetSessionId, arm.peerId);
    if (!submitted && state !== "pending" && state !== "running" && state !== "completed") {
      this.deps.store.removePeer(arm.watch.id, arm.peerId);
    }
    this.scheduleIfWatched(arm.watch.targetSessionId);
  }

  /** A passive watch or an answer relayed by Helm can follow the current run. */
  accepted(watchId: string): void {
    this.deps.store.markAccepted(watchId, this.iso());
  }

  /** The send surely did not reach the target; a later dispatch to the pair is left alone. */
  sendFailed(arm: ArmResult): void {
    if (!arm.ok) return;
    const current = this.deps.store.get(arm.watch.id);
    if (!current || current.status !== "active" || current.armedAt !== arm.watch.armedAt) return;
    if (arm.joined) this.deps.store.markAccepted(arm.watch.id, this.iso());
    else this.deps.store.cancel(arm.watch.id);
  }

  stop(watcherSessionId: string, targetSessionId: string): boolean {
    const watch = this.deps.store.getActive(watcherSessionId, targetSessionId);
    if (!watch) return false;
    const cancelled = this.deps.store.cancel(watch.id);
    this.resolveWaiters(watch.id, { state: "timeout", watch });
    return cancelled;
  }

  /** Waits for the target's result in the caller's turn; a timeout leaves the watch to deliver. */
  async wait(
    watcherSessionId: string,
    targetSessionId: string,
    options: { timeoutMs: number; toolCallId?: string; signal?: AbortSignal },
  ): Promise<SessionWaitOutcome | ArmResult & { ok: false }> {
    if (options.toolCallId) {
      const replay = this.deps.store.getInline(watcherSessionId, targetSessionId, options.toolCallId);
      if (replay?.result) return { state: "settled", watch: replay, result: replay.result };
    }
    let watch = this.deps.store.getActive(watcherSessionId, targetSessionId);
    if (!watch) {
      const latest = this.deps.store.getLatest(watcherSessionId, targetSessionId);
      const claimed = latest?.status === "fired" && !options.signal?.aborted
        ? this.deps.store.claimPendingDelivery(latest.id, options.toolCallId, this.iso())
        : undefined;
      if (claimed?.result) return { state: "settled", watch: claimed, result: claimed.result };
    }
    if (!watch) {
      if (!this.deps.sessionManager.isSessionBusy(targetSessionId)) return { state: "not_running" };
      const armed = this.arm(watcherSessionId, targetSessionId, "read_session", { acceptedNow: true });
      if (!armed.ok) return armed;
      watch = armed.watch;
    }
    const watchId = watch.id;
    if (options.signal?.aborted) return { state: "timeout", watch };
    return await new Promise<SessionWaitOutcome>((resolve) => {
      let finished = false;
      const waiters = this.waiters.get(watchId) ?? new Set<Waiter>();
      const finish = (outcome: SessionWaitOutcome) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        waiters.delete(waiter);
        if (waiters.size === 0 && this.waiters.get(watchId) === waiters) this.waiters.delete(watchId);
        resolve(outcome);
      };
      const waiter: Waiter = { ...(options.toolCallId ? { toolCallId: options.toolCallId } : {}), resolve: finish };
      const timedOut = () => finish({ state: "timeout", watch: this.deps.store.get(watchId) ?? watch! });
      const onAbort = () => timedOut();
      const timer = setTimeout(timedOut, Math.max(0, options.timeoutMs));
      timer.unref?.();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      waiters.add(waiter);
      this.waiters.set(watchId, waiters);
      void this.check(targetSessionId);
    });
  }

  private resolveWaiters(watchId: string, outcome: SessionWaitOutcome): boolean {
    const waiters = this.waiters.get(watchId);
    if (!waiters || waiters.size === 0) return false;
    for (const waiter of [...waiters]) waiter.resolve(outcome);
    return true;
  }

  private firstWaiter(watchId: string): Waiter | undefined {
    const waiters = this.waiters.get(watchId);
    return waiters ? [...waiters][0] : undefined;
  }

  /** The target was deleted: watchers hear it once, and its own receipts close. */
  forgetSession(sessionId: string): void {
    this.deps.store.cancelForWatcher(sessionId);
    for (const watch of this.deps.store.listActiveForTarget(sessionId)) {
      this.fireGone(watch, "Deleted session");
    }
  }

  private fireGone(watch: SessionWatch, title: string): void {
    const result: SessionWatchResult = { title, gone: true };
    const waiter = this.firstWaiter(watch.id);
    const fired = waiter
      ? this.deps.store.fire(watch.id, "gone", result, { ...(waiter.toolCallId ? { inlineToolCallId: waiter.toolCallId } : {}) })
      : this.deps.store.fire(watch.id, "gone", result, { prompt: buildSessionResultPrompt(watch, result) });
    if (!fired) return;
    if (waiter) this.resolveWaiters(watch.id, { state: "settled", watch: fired, result });
    else this.deps.deferredPromptRunner?.()?.poke();
  }

  private onEvent(event: StatusEvent): void {
    if (this.disposed) return;
    const sessionId = event.sessionId;
    switch (event.type) {
      case "session:busy":
        if (sessionId) this.deps.store.acceptPendingForTarget(sessionId, this.iso());
        break;
      case "session:idle":
        if (sessionId && this.deps.store.markTurnEnded(sessionId, this.iso(), this.deps.lastReplyId?.(sessionId)) > 0) {
          this.schedule(sessionId);
        }
        break;
      case "session:user-input":
      case "session:continuation":
        if (sessionId) this.scheduleIfWatched(sessionId);
        break;
      case "management-job:changed":
        for (const target of new Set(this.deps.store.listActive().map((watch) => watch.targetSessionId))) {
          this.schedule(target);
        }
        break;
      default:
        break;
    }
  }

  scheduleIfWatched(sessionId: string): void {
    if (this.deps.store.listActiveForTarget(sessionId).length > 0) this.schedule(sessionId);
  }

  private schedule(targetSessionId: string, delayMs = this.settleDelayMs): void {
    if (this.disposed) return;
    const existing = this.timers.get(targetSessionId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(targetSessionId);
      void this.check(targetSessionId);
    }, delayMs);
    timer.unref?.();
    this.timers.set(targetSessionId, timer);
  }

  /** One check per target at a time; a request during a check runs it again afterwards. */
  check(targetSessionId: string): Promise<void> {
    const running = this.checking.get(targetSessionId);
    if (running) {
      this.recheck.add(targetSessionId);
      return running;
    }
    const run = this.checkOnce(targetSessionId)
      .catch((error) => console.warn(`[session-watch] [${targetSessionId.slice(0, 8)}] Check failed:`, error))
      .finally(() => {
        this.checking.delete(targetSessionId);
        if (this.recheck.delete(targetSessionId) && !this.disposed) void this.check(targetSessionId);
      });
    this.checking.set(targetSessionId, run);
    return run;
  }

  private async checkOnce(targetSessionId: string): Promise<void> {
    const watches = this.deps.store.listActiveForTarget(targetSessionId);
    if (watches.length === 0 || this.disposed) return;
    if (await this.deps.sessionManager.getSessionCreationState(targetSessionId) === "absent") {
      for (const watch of watches) this.fireGone(watch, "Deleted session");
      return;
    }
    const questions = this.deps.pendingQuestions(targetSessionId);
    const openIds = new Set(questions.map((question) => question.requestId));
    for (const watch of watches) this.deps.store.withdrawQuestionNotices(watch, openIds);
    if (questions.length > 0) {
      await this.noticeQuestions(watches, questions);
      return;
    }
    const candidates = watches.filter((watch) => watch.peerIds.length
      ? watch.turnEndedAt || watch.peerIds.every((id) => {
        const state = this.deps.store.peerState(targetSessionId, id);
        return state === "failed" || state === "cancelled";
      })
      : watch.acceptedAt && watch.turnEndedAt);
    if (candidates.length === 0) return;
    if (this.sharedUnsettledReason(targetSessionId)) return;
    const wake = await this.deps.sessionManager.getRuntimeWake(targetSessionId);
    if (wake === "working") return;
    for (const watch of candidates) {
      if (wake === "unknown" && this.now() - Date.parse(watch.turnEndedAt ?? watch.armedAt) < SESSION_WATCH_UNKNOWN_GRACE_MS) continue;
      if (this.awaitsChild(targetSessionId, watch)) continue;
      // The awaits above can let a new run start or a message queue; look again before firing.
      if (this.sharedUnsettledReason(targetSessionId)) return;
      await this.settle(watch);
    }
  }

  /** Why the target may still produce more of this work; undefined when nothing will wake it. */
  private sharedUnsettledReason(targetSessionId: string): string | undefined {
    const manager = this.deps.sessionManager;
    if (manager.isSessionBusy(targetSessionId)) return "running";
    const continuation = manager.getSessionContinuationState(targetSessionId);
    if (continuation.held) return "held";
    if (continuation.runningAgentCount > 0) return "agents";
    if (this.deps.store.hasQueuedWork(targetSessionId)) return "queued";
    if (this.deps.interruptedRunStore?.list().some((marker) => marker.sessionId === targetSessionId)) return "interrupted";
    const jobs = this.deps.managementJobStore;
    if (jobs && [...jobs.listActive(), ...jobs.listDeploysAwaitingActivation()]
      .some((job) => job.originSessionId === targetSessionId)) {
      return "job";
    }
    return undefined;
  }

  /** The target sent other chats work during this run and waits for their results. */
  private awaitsChild(targetSessionId: string, watch: SessionWatch): boolean {
    return this.deps.store.listActiveForWatcher(targetSessionId).some((child) => child.armedAt >= watch.createdAt);
  }

  private async noticeQuestions(watches: SessionWatch[], questions: WatchedQuestion[]): Promise<void> {
    let queued = false;
    for (const watch of watches) {
      if (watch.peerIds.length || watch.firstIdle) {
        if (!(await this.replyWindow(watch))?.current) continue;
      } else if (!watch.acceptedAt) continue;
      const waiter = this.firstWaiter(watch.id);
      if (waiter) {
        this.deps.store.noteQuestions(watch.id, [...watch.notifiedQuestionIds, ...questions.map((question) => question.requestId)]);
        this.resolveWaiters(watch.id, { state: "question", watch, questions });
        continue;
      }
      const fresh = questions.filter((question) => !watch.notifiedQuestionIds.includes(question.requestId));
      if (fresh.length === 0) continue;
      const title = await this.title(watch.targetSessionId);
      for (const question of fresh) {
        if (this.deps.store.queueQuestionNotice(watch, question.requestId, buildSessionQuestionPrompt(question), title, this.iso())) {
          queued = true;
        }
      }
    }
    if (queued) this.deps.deferredPromptRunner?.()?.poke();
  }

  private async title(sessionId: string): Promise<string> {
    return (await this.deps.sessionTitle(sessionId).catch(() => undefined))?.trim() || "Untitled session";
  }

  /** Find the request or passive watch's first reply, discarding later independent work. */
  private async replyWindow(watch: SessionWatch) {
    const passive = !watch.peerIds.length;
    const replyId = watch.firstIdle?.replyId;
    const since = watch.acceptedAt ?? watch.armedAt;
    const firstEnd = Date.parse(watch.firstIdle?.at ?? watch.turnEndedAt ?? since);
    let before: number | undefined;
    let reply: { content: string; timestamp?: string } | undefined;
    let current = true;
    for (;;) {
      const page = await this.deps.sessionManager.readMessagesFromDisk(watch.targetSessionId, { limit: 160, before });
      for (let i = page.messages.length - 1; i >= 0; i--) {
        const entry = page.messages[i]!;
        const c = entry.coordination;
        if (c?.sender.sessionId === watch.watcherSessionId && c.deliveryId && watch.peerIds.includes(c.deliveryId)) {
          return { reply, current, deliveryId: c.deliveryId, timestamp: entry.timestamp };
        }
        const child = c?.deliveryId?.startsWith(SESSION_WATCH_DELIVERY_ID_PREFIX)
          ? this.deps.store.get(c.deliveryId.slice(SESSION_WATCH_DELIVERY_ID_PREFIX.length).split(":")[0]!)
          : undefined;
        const continuation = (c?.kind === "update" && (c.sender.kind === "automation"
          || (c.deliveryId && c.sender.sessionId === watch.watcherSessionId)))
          || (child && child.watcherSessionId === watch.targetSessionId
            && child.targetSessionId === c?.sender.sessionId && child.armedAt >= watch.createdAt);
        const independent = (c && !continuation) || (entry.type === "message" && entry.role === "user");
        const answer = entry.type === "message" && entry.role === "assistant" && !entry.progressUpdate
          && entry.content?.trim() ? { content: entry.content, timestamp: entry.timestamp } : undefined;
        if (passive) {
          const at = Date.parse(entry.timestamp ?? "");
          if (replyId ? entry.sourceEventId === replyId : (answer || independent) && at <= firstEnd) {
            const original = replyId || at >= Date.parse(since) ? answer : undefined;
            return { reply: reply ?? original, current, deliveryId: undefined, timestamp: since };
          }
        }
        if (independent) {
          current = false;
          reply = undefined;
        } else if (answer && !reply) reply = answer;
      }
      if (!page.hasMore || !page.messages.length) return undefined;
      before = (before ?? page.total) - page.messages.length;
      if (before <= 0) return undefined;
    }
  }

  /** Undefined when the transcript could not be read; the next check tries again. */
  private async readResult(watch: SessionWatch): Promise<SessionWatchResult | undefined> {
    const title = await this.title(watch.targetSessionId);
    let since: number;
    let reply: { content: string; timestamp?: string } | undefined;
    let inReplyTo: string | undefined;
    try {
      if (watch.peerIds.some((id) => this.submitting.has(id))) return undefined;
      const window = await this.replyWindow(watch);
      if (!window) {
        if (!watch.peerIds.length && !watch.firstIdle?.replyId) return { title };
        const terminal = watch.peerIds.length > 0 && watch.peerIds.every((id) => {
          const state = this.deps.store.peerState(watch.targetSessionId, id);
          return state === "failed" || state === "cancelled";
        });
        const gracePassed = this.now() - Date.parse(watch.turnEndedAt ?? watch.armedAt) >= SESSION_WATCH_BOOT_GRACE_MS;
        return terminal || gracePassed ? { title, deliveryUnconfirmed: true } : undefined;
      }
      reply = window.reply;
      inReplyTo = window.deliveryId;
      since = window.current && window.timestamp ? Date.parse(window.timestamp) : Infinity;
    } catch (error) {
      console.warn(`[session-watch] [${watch.targetSessionId.slice(0, 8)}] Could not read the reply:`, error);
      return undefined;
    }
    const report = this.deps.completionReportStore?.listForSession(watch.targetSessionId, 1)
      .find((candidate) => Date.parse(candidate.createdAt) >= since);
    return {
      title,
      ...(inReplyTo ? { inReplyTo } : {}),
      ...(reply ? { reply: reply.content.trim(), ...(reply.timestamp ? { repliedAt: reply.timestamp } : {}) } : {}),
      ...(report ? { report: { status: report.status, summary: report.summary, createdAt: report.createdAt } } : {}),
    };
  }

  private async settle(watch: SessionWatch): Promise<void> {
    const result = await this.readResult(watch);
    if (!result) return;
    const current = this.deps.store.get(watch.id);
    if (!current || current.status !== "active" || current.armedAt !== watch.armedAt) return;
    // The read awaited; a run or message that arrived meanwhile means the work is not done.
    if (current.turnEndedAt !== watch.turnEndedAt || JSON.stringify(current.peerIds) !== JSON.stringify(watch.peerIds)
      || this.sharedUnsettledReason(watch.targetSessionId)) return;
    if (this.awaitsChild(watch.targetSessionId, current)) return;
    const waiter = this.firstWaiter(watch.id);
    if (waiter) {
      const fired = this.deps.store.fire(watch.id, "inline", result, {
        ...(waiter.toolCallId ? { inlineToolCallId: waiter.toolCallId } : {}),
      }, this.iso());
      if (fired) this.resolveWaiters(watch.id, { state: "settled", watch: fired, result });
      return;
    }
    const fired = this.deps.store.fire(
      watch.id,
      result.reply ? "replied" : "no_reply",
      result,
      { prompt: buildSessionResultPrompt(current, result) },
      this.iso(),
    );
    if (fired) this.deps.deferredPromptRunner?.()?.poke();
  }

  /** Catches what events missed: restarts, finished jobs, emptied outboxes, expired watches. */
  async sweep(): Promise<void> {
    if (this.disposed) return;
    const now = this.now();
    const nowIso = new Date(now).toISOString();
    this.deps.store.prune(new Date(now - SESSION_WATCH_CLOSED_RETENTION_MS).toISOString());
    const targets = new Set<string>();
    for (const watch of this.deps.store.listActive()) {
      if (now - Date.parse(watch.armedAt) > SESSION_WATCH_MAX_AGE_MS) {
        this.deps.store.cancel(watch.id, "expired", nowIso);
        continue;
      }
      if (await this.deps.sessionManager.getSessionCreationState(watch.watcherSessionId) === "absent") {
        this.deps.store.cancelForWatcher(watch.watcherSessionId, nowIso);
        continue;
      }
      // A run a restart cut off counts as ended once it can no longer resume.
      if (
        (watch.peerIds.length || watch.acceptedAt) && !watch.turnEndedAt
        && Date.parse(watch.acceptedAt ?? watch.armedAt) < this.startedAt
        && now - this.startedAt >= SESSION_WATCH_BOOT_GRACE_MS
        && !this.sharedUnsettledReason(watch.targetSessionId)
      ) {
        this.deps.store.markTurnEnded(watch.targetSessionId, nowIso);
      }
      targets.add(watch.targetSessionId);
    }
    for (const target of targets) await this.check(target);
  }
}
