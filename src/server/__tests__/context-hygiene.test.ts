import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isColdCacheCompactCandidate,
  isPhaseBoundaryCompactCandidate,
  resolveContextHygieneSettings,
  SMART_COMPACT_COOLDOWN_MS,
  SMART_COMPACT_MAX_ALLOWED_TOKENS,
  SMART_COMPACT_MIN_ALLOWED_TOKENS,
  SMART_COMPACT_MIN_TOKENS,
  SMART_COMPACT_REARM_GROWTH_TOKENS,
  type ContextHygieneSettings,
} from "../../shared/context-hygiene.js";
import type { SessionContextSummary } from "../../shared/session-context.js";
import { ContextHygieneController } from "../context-hygiene.js";
import { normalizeLiveSessionContextEvent } from "../session-context-normalizer.js";
import { createSessionContextStore } from "../session-context-store.js";
import { createSettingsStore, SettingsValidationError } from "../settings-store.js";
import { setupTestDb } from "./helpers.js";

const SESSION_ID = "session-example";
const NOW = Date.UTC(2030, 0, 2);
const EXPIRED = new Date(NOW - 1).toISOString();

function controllerFixture(overrides: Partial<{
  settings: ContextHygieneSettings;
  tokensUsed: number;
  busy: boolean;
  hold: string | null;
  activeSubagents: boolean;
  cacheExpiresAt: string | null;
}> = {}) {
  const state = {
    settings: {} as ContextHygieneSettings,
    tokensUsed: SMART_COMPACT_MIN_TOKENS,
    busy: false,
    hold: null as string | null,
    activeSubagents: false,
    cacheExpiresAt: EXPIRED as string | null,
    nowMs: NOW,
    ...overrides,
  };
  const summary: SessionContextSummary = {
    sessionId: SESSION_ID,
    provider: "example",
    providerSessionId: null,
    updatedAt: EXPIRED,
    currentModel: null,
    latestBridgeTurnId: null,
    latestSnapshotAt: EXPIRED,
    contextWindow: 1_000_000,
    tokensUsed: null,
    tokensRemaining: null,
    usageRatio: null,
    modelUsage: null,
    snapshotCount: 1,
    compactionCount: 0,
    truncationCount: 0,
    shutdownCount: 0,
  };
  const startIdleCompact = vi.fn<(sessionId: string) => Promise<{ compacted: boolean; reason?: string }>>()
    .mockResolvedValue({ compacted: true });
  const recordSpan = vi.fn();
  const getInsights = vi.fn(() => ({ breakdown: null, lastCompaction: null, cacheExpiresAt: state.cacheExpiresAt }));
  const controller = new ContextHygieneController({
    getSettings: () => ({ mcpServers: {}, contextHygiene: state.settings }),
    getSummary: () => ({ ...summary, tokensUsed: state.tokensUsed }),
    getInsights,
    isSessionBusy: () => state.busy,
    getSessionHold: () => state.hold,
    hasActiveSubagents: () => state.activeSubagents,
    startIdleCompact,
    recordSpan,
    now: () => state.nowMs,
  });
  return { controller, state, startIdleCompact, recordSpan, getInsights };
}

afterEach(() => vi.restoreAllMocks());

describe("compaction eligibility", () => {
  it.each([
    [undefined, false],
    [null, false],
    [NaN, false],
    [Infinity, false],
    [SMART_COMPACT_MIN_TOKENS - 1, false],
    [SMART_COMPACT_MIN_TOKENS, true],
  ] as const)("uses the same finite token threshold for both triggers: %s", (tokensUsed, eligible) => {
    expect(isPhaseBoundaryCompactCandidate({ tokensUsed })).toBe(eligible);
    expect(isColdCacheCompactCandidate({ tokensUsed, cacheExpiresAt: EXPIRED, nowMs: NOW })).toBe(eligible);
  });

  it.each([
    [undefined, false],
    [null, false],
    ["invalid", false],
    [new Date(NOW + 1).toISOString(), false],
    [new Date(NOW).toISOString(), false],
    [EXPIRED, true],
  ] as const)("requires a cache expiry strictly in the past: %s", (cacheExpiresAt, eligible) => {
    expect(isColdCacheCompactCandidate({
      tokensUsed: SMART_COMPACT_MIN_ALLOWED_TOKENS,
      minTokens: SMART_COMPACT_MIN_ALLOWED_TOKENS,
      cacheExpiresAt,
      nowMs: NOW,
    })).toBe(eligible);
  });
});

it("persists optional hygiene preferences and rejects malformed settings without saving them", () => {
  const db = setupTestDb();
  try {
    const store = createSettingsStore(db);
    const contextHygiene = {
      autoCompactAtPhaseBoundaries: false,
      autoCompactOnColdWake: true,
      minTokens: SMART_COMPACT_MAX_ALLOWED_TOKENS,
    };
    store.updateSettings({ contextHygiene, contextTier: "long_context" });
    for (const invalid of [
      [],
      { autoCompactAtPhaseBoundaries: "false" },
      { autoCompactOnColdWake: 1 },
      { minTokens: SMART_COMPACT_MIN_ALLOWED_TOKENS - 1 },
      { minTokens: SMART_COMPACT_MAX_ALLOWED_TOKENS + 1 },
      { minTokens: 123_456.5 },
      { unknownKey: true },
    ]) {
      expect(() => store.updateSettings({ contextHygiene: invalid as never })).toThrow(SettingsValidationError);
    }
    expect(createSettingsStore(db).getSettings()).toMatchObject({ contextHygiene, contextTier: "long_context" });
    expect(resolveContextHygieneSettings(null)).toEqual({
      autoCompactAtPhaseBoundaries: true,
      autoCompactOnColdWake: true,
      minTokens: SMART_COMPACT_MIN_TOKENS,
    });
  } finally {
    db.close();
  }
});

describe("context hygiene controller", () => {
  it("only compacts a marked phase after idle, at the configured threshold", async () => {
    const minTokens = 240_000;
    const { controller, state, startIdleCompact, recordSpan } = controllerFixture({
      busy: true, settings: { minTokens }, tokensUsed: minTokens,
    });
    await controller.sessionIdle(SESSION_ID);
    controller.markPhaseBoundary(SESSION_ID, "verify_complete");
    expect(startIdleCompact).not.toHaveBeenCalled();

    state.busy = false;
    await controller.sessionIdle(SESSION_ID);
    state.nowMs += SMART_COMPACT_COOLDOWN_MS;
    await controller.sessionIdle(SESSION_ID);

    expect(startIdleCompact).toHaveBeenCalledExactlyOnceWith(SESSION_ID);
    expect(recordSpan).toHaveBeenCalledWith("session.context_hygiene.compact", 0, SESSION_ID, {
      trigger: "phase_boundary", reason: "verify_complete", preTokens: minTokens, outcome: "compacted",
    });
  });

  it.each([
    ["busy", { busy: true }],
    ["held", { hold: "context-handoff" }],
    ["running a subagent", { activeSubagents: true }],
    ["below the threshold", { settings: { minTokens: SMART_COMPACT_MIN_TOKENS + 1 } }],
    ["disabled", { settings: { autoCompactAtPhaseBoundaries: false } }],
  ] as const)("consumes the boundary without compaction when %s", async (_label, overrides) => {
    const { controller, state, startIdleCompact } = controllerFixture(overrides);
    controller.markPhaseBoundary(SESSION_ID, "playbook_switch");
    await controller.sessionIdle(SESSION_ID);
    Object.assign(state, { busy: false, hold: null, activeSubagents: false, settings: {} });
    await controller.sessionIdle(SESSION_ID);
    expect(startIdleCompact).not.toHaveBeenCalled();
  });

  it("shares the cooldown across triggers and rearms at either threshold", async () => {
    const { controller, state, startIdleCompact } = controllerFixture();
    const phase = async () => {
      controller.markPhaseBoundary(SESSION_ID, "verify_complete");
      await controller.sessionIdle(SESSION_ID);
    };
    await phase();
    state.tokensUsed += SMART_COMPACT_REARM_GROWTH_TOKENS - 1;
    await expect(controller.maybeCompactBeforeColdWake(SESSION_ID, "trigger")).resolves.toBe(false);
    state.tokensUsed += 1;
    await expect(controller.maybeCompactBeforeColdWake(SESSION_ID, "trigger")).resolves.toBe(true);
    state.nowMs += SMART_COMPACT_COOLDOWN_MS - 1;
    await phase();
    expect(startIdleCompact).toHaveBeenCalledTimes(2);
    state.nowMs += 1;
    await phase();
    expect(startIdleCompact).toHaveBeenCalledTimes(3);
  });

  it("awaits cold-wake compaction without starting another while it is in flight", async () => {
    const { controller, state, startIdleCompact } = controllerFixture();
    let finish!: (result: { compacted: boolean }) => void;
    startIdleCompact.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const wake = controller.maybeCompactBeforeColdWake(SESSION_ID, "deferred_prompt");
    state.tokensUsed += SMART_COMPACT_REARM_GROWTH_TOKENS;
    try {
      await expect(controller.maybeCompactBeforeColdWake(SESSION_ID, "trigger")).resolves.toBe(false);
      expect(startIdleCompact).toHaveBeenCalledExactlyOnceWith(SESSION_ID);
    } finally {
      finish({ compacted: true });
    }
    await expect(wake).resolves.toBe(true);
  });

  it.each([
    ["disabled", { settings: { autoCompactOnColdWake: false } }],
    ["busy", { busy: true }],
    ["held", { hold: "context-compact" }],
    ["running a subagent", { activeSubagents: true }],
    ["small", { tokensUsed: SMART_COMPACT_MIN_TOKENS - 1 }],
    ["warm", { cacheExpiresAt: new Date(NOW + 60_000).toISOString() }],
    ["unknown", { cacheExpiresAt: null }],
  ] as const)("does not compact before a wake when %s", async (_label, overrides) => {
    const { controller, startIdleCompact } = controllerFixture(overrides);
    await expect(controller.maybeCompactBeforeColdWake(SESSION_ID, "trigger")).resolves.toBe(false);
    expect(startIdleCompact).not.toHaveBeenCalled();
  });

  it("isolates rejected and unsupported compaction, resetting consecutive failures on success", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { controller, state, startIdleCompact, recordSpan } = controllerFixture();
    startIdleCompact.mockRejectedValueOnce(new Error("Example reset failed"))
      .mockResolvedValueOnce({ compacted: false, reason: "Unsupported" })
      .mockResolvedValueOnce({ compacted: true })
      .mockRejectedValue(new Error("Example reset failed"));
    const wake = async () => {
      const compacted = await controller.maybeCompactBeforeColdWake(SESSION_ID, "deferred_prompt");
      state.nowMs += SMART_COMPACT_COOLDOWN_MS;
      return compacted;
    };

    for (const expected of [false, false, true, false, false, false, false]) {
      await expect(wake()).resolves.toBe(expected);
    }
    expect(startIdleCompact).toHaveBeenCalledTimes(6);
    expect(warn).toHaveBeenCalledTimes(5);
    expect(recordSpan).toHaveBeenLastCalledWith("session.context_hygiene.compact", 0, SESSION_ID, {
      trigger: "cold_wake", reason: "deferred_prompt", preTokens: SMART_COMPACT_MIN_TOKENS, outcome: "failed",
    });
  });

  it("allows wake delivery when the cache observation cannot be read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { controller, getInsights, startIdleCompact } = controllerFixture();
    getInsights.mockImplementation(() => { throw new Error("Observation unavailable"); });
    await expect(controller.maybeCompactBeforeColdWake(SESSION_ID, "trigger")).resolves.toBe(false);
    expect(startIdleCompact).not.toHaveBeenCalled();
  });

  it("does not re-compact an already-compacted session backed by sessionContextStore", async () => {
    const db = setupTestDb();
    try {
      const store = createSessionContextStore(db);
      store.recordContextEvent(normalizeLiveSessionContextEvent({
        type: "session.usage_info", id: "u-1", timestamp: "2030-01-01T23:00:00.000Z",
        data: { model: "example-model", tokenLimit: 900_000, currentTokens: 600_000 },
      }, { sessionId: SESSION_ID, provider: "copilot", bridgeTurnId: "t-1" })!);
      store.recordContextEvent(normalizeLiveSessionContextEvent({
        type: "assistant.usage", id: "a-1", timestamp: "2030-01-01T23:00:01.000Z",
        data: { model: "example-model", inputTokens: 600_000, cacheExpiresAt: "2030-01-01T23:05:00.000Z" },
      }, { sessionId: SESSION_ID, provider: "copilot", bridgeTurnId: "t-1" })!);
      store.recordContextEvent(normalizeLiveSessionContextEvent({
        type: "session.compaction_complete", id: "c-1", timestamp: "2030-01-01T23:30:00.000Z",
        data: { success: true, preCompactionTokens: 600_000, postCompactionTokens: 60_000 },
      }, { sessionId: SESSION_ID, provider: "copilot" })!);
      // Simulate a legacy summary row persisted before compaction cleared stale state.
      db.prepare(`
        UPDATE session_context_summary
        SET tokensUsed = 600000, latestSnapshotAt = '2030-01-01T23:00:01.000Z', lastClearedAt = NULL
        WHERE sessionId = ?
      `).run(SESSION_ID);

      const startIdleCompact = vi.fn().mockResolvedValue({ compacted: true });
      const controller = new ContextHygieneController({
        getSettings: () => ({ mcpServers: {}, contextHygiene: { minTokens: 50_000 } }),
        getSummary: store.getSummary,
        getInsights: (id) => store.getSessionContext(id, { limit: 1 }).insights
          ?? { breakdown: null, lastCompaction: null, cacheExpiresAt: null },
        isSessionBusy: () => false,
        getSessionHold: () => null,
        startIdleCompact,
        now: () => NOW,
      });

      await expect(controller.maybeCompactBeforeColdWake(SESSION_ID, "trigger")).resolves.toBe(false);
      expect(startIdleCompact).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });
});
