import {
  isColdCacheCompactCandidate,
  isPhaseBoundaryCompactCandidate,
  resolveContextHygieneSettings,
  SMART_COMPACT_COOLDOWN_MS,
  SMART_COMPACT_REARM_GROWTH_TOKENS,
} from "../shared/context-hygiene.js";
import type { SessionContextInsights, SessionContextSummary } from "../shared/session-context.js";
import type { AppSettings } from "./settings-store.js";

type PhaseBoundaryReason = "verify_complete" | "playbook_switch";

/** Automated delivery that may compact a cold context before waking the chat. */
export type ColdWakeSource = "trigger" | "deferred_prompt" | "peer" | "automated_chat";

type CompactTrigger =
  | { trigger: "phase_boundary"; reason: PhaseBoundaryReason }
  | { trigger: "cold_wake"; reason: ColdWakeSource };

/** Runtime inputs and the native idle-reset path, injected for independent policy tests. */
export interface ContextHygieneDependencies {
  getSettings: () => AppSettings;
  getSummary: (sessionId: string) => SessionContextSummary | null;
  getInsights: (sessionId: string) => SessionContextInsights;
  isSessionBusy: (sessionId: string) => boolean;
  getSessionHold: (sessionId: string) => string | null;
  hasActiveSubagents?: (sessionId: string) => boolean;
  startIdleCompact: (
    sessionId: string,
    customInstructions?: string,
    afterHold?: () => void,
  ) => Promise<{ compacted: boolean; reason?: string }>;
  recordSpan?: (name: string, durationMs: number, sessionId: string, metadata: Record<string, unknown>) => void;
  now?: () => number;
}

interface CompactAttempt {
  lastAttemptAt: number;
  lastAttemptTokens: number;
  failures: number;
}

interface IdleCompactCandidate {
  tokensUsed: number;
  nowMs: number;
  lastActivityAt?: string;
}

/** Coordinates optional compaction between turns, never inside a running turn. */
export class ContextHygieneController {
  private readonly pendingBoundaries = new Map<string, { reason: PhaseBoundaryReason; markedAt: number }>();
  private readonly attempts = new Map<string, CompactAttempt>();
  private readonly inFlight = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly deps: ContextHygieneDependencies) {
    this.now = deps.now ?? Date.now;
  }

  /** A tool can mark a boundary during a turn, but only the later idle hook can act on it. */
  markPhaseBoundary(sessionId: string, reason: PhaseBoundaryReason): void {
    this.pendingBoundaries.set(sessionId, { reason, markedAt: this.now() });
  }

  /** Consume the boundary once, even if another turn already took the session. */
  async sessionIdle(sessionId: string): Promise<void> {
    const boundary = this.pendingBoundaries.get(sessionId);
    if (!boundary) return;
    this.pendingBoundaries.delete(sessionId);
    try {
      const { autoCompactAtPhaseBoundaries, minTokens } = resolveContextHygieneSettings(this.deps.getSettings().contextHygiene);
      if (!autoCompactAtPhaseBoundaries) return;
      const candidate = this.getIdleCandidate(sessionId, minTokens);
      if (candidate) {
        await this.compact(sessionId, candidate, { trigger: "phase_boundary", reason: boundary.reason });
      }
    } catch (error) {
      console.warn("[context-hygiene] Could not check phase-boundary compaction:", error);
    }
  }

  /** Check without starting a compaction or counting an attempt. */
  isColdWakeCompactEligible(sessionId: string): boolean {
    return this.getColdWakeCandidate(sessionId) !== null;
  }

  /** A failed or unsupported reset never prevents the caller from delivering the wake. */
  async maybeCompactBeforeColdWake(
    sessionId: string,
    source: ColdWakeSource,
    afterHold?: () => void,
  ): Promise<boolean> {
    const candidate = this.getColdWakeCandidate(sessionId);
    return candidate ? this.compact(sessionId, candidate, { trigger: "cold_wake", reason: source }, afterHold) : false;
  }

  private getColdWakeCandidate(sessionId: string): IdleCompactCandidate | null {
    try {
      const { autoCompactOnColdWake, minTokens } = resolveContextHygieneSettings(this.deps.getSettings().contextHygiene);
      if (!autoCompactOnColdWake) return null;
      const candidate = this.getIdleCandidate(sessionId, minTokens);
      if (!candidate) return null;
      const { cacheExpiresAt, lastCompaction } = this.deps.getInsights(sessionId);
      return isColdCacheCompactCandidate({
        ...candidate,
        cacheExpiresAt,
        lastCompactionAt: lastCompaction?.occurredAt,
        minTokens,
      }) ? candidate : null;
    } catch (error) {
      console.warn("[context-hygiene] Could not check cold-wake compaction:", error);
      return null;
    }
  }

  private getIdleCandidate(sessionId: string, minTokens: number): IdleCompactCandidate | null {
    if (this.inFlight.has(sessionId) || this.deps.isSessionBusy(sessionId)
      || this.deps.getSessionHold(sessionId) || this.deps.hasActiveSubagents?.(sessionId)) return null;

    const summary = this.deps.getSummary(sessionId);
    const tokensUsed = summary?.tokensUsed;
    if (typeof tokensUsed !== "number" || !isPhaseBoundaryCompactCandidate({ tokensUsed, minTokens })) return null;
    const nowMs = this.now();
    const previous = this.attempts.get(sessionId);
    if (previous && (previous.failures >= 3 || (
      nowMs - previous.lastAttemptAt < SMART_COMPACT_COOLDOWN_MS
      && tokensUsed < previous.lastAttemptTokens + SMART_COMPACT_REARM_GROWTH_TOKENS
    ))) return null;
    return { tokensUsed, nowMs, lastActivityAt: summary?.latestSnapshotAt ?? summary?.updatedAt };
  }

  private async compact(
    sessionId: string,
    { tokensUsed, nowMs }: IdleCompactCandidate,
    trigger: CompactTrigger,
    afterHold?: () => void,
  ): Promise<boolean> {
    const attempt: CompactAttempt = {
      lastAttemptAt: nowMs,
      lastAttemptTokens: tokensUsed,
      failures: this.attempts.get(sessionId)?.failures ?? 0,
    };
    this.attempts.set(sessionId, attempt);
    this.inFlight.add(sessionId);
    let compacted = false;
    try {
      const result = afterHold
        ? await this.deps.startIdleCompact(sessionId, undefined, afterHold)
        : await this.deps.startIdleCompact(sessionId);
      if (!result.compacted) throw new Error(result.reason ?? "Compaction did not complete.");
      compacted = true;
    } catch (error) {
      console.warn("[context-hygiene] Automatic compaction failed:", sessionId, error);
    } finally {
      attempt.failures = compacted ? 0 : attempt.failures + 1;
      this.inFlight.delete(sessionId);
      try {
        this.deps.recordSpan?.("session.context_hygiene.compact", this.now() - nowMs, sessionId, {
          ...trigger, preTokens: tokensUsed, outcome: compacted ? "compacted" : "failed",
        });
      } catch (error) {
        console.warn("[context-hygiene] Could not record compaction telemetry:", error);
      }
    }
    return compacted;
  }
}
