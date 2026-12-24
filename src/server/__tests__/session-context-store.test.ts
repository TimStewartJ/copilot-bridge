import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeTestDir, setupTestDb } from "./helpers.js";
import { openDatabase } from "../db.js";
import { createSessionContextStore } from "../session-context-store.js";
import { normalizeLiveSessionContextEvent } from "../session-context-normalizer.js";

const cleanupPaths = new Set<string>();
const copilotUsageInfoFixture = JSON.parse(
  readFileSync(new URL("./fixtures/copilot-session-usage-info.json", import.meta.url), "utf-8"),
) as unknown;

afterEach(() => {
  for (const path of [...cleanupPaths].sort((a, b) => b.length - a.length)) {
    rmSync(path, { recursive: true, force: true });
  }
  cleanupPaths.clear();
});

function createProjectScratchDir(): string {
  const dir = join(process.cwd(), ".test-session-context-store", randomUUID());
  mkdirSync(dir, { recursive: true });
  cleanupPaths.add(join(process.cwd(), ".test-session-context-store"));
  return dir;
}

describe("session context telemetry store", () => {
  it("returns per-turn measurements beyond the raw event cap identically after database reopen", () => {
    const dir = makeTestDir("context-reopen-");
    let db = openDatabase(dir);
    try {
      let store = createSessionContextStore(db);
      const record = (turn: number, id: string, tokensUsed?: number) => store.recordContextEvent({
        sessionId: "history", provider: "copilot", bridgeTurnId: `turn-${turn}`,
        providerEventId: id, attribution: "turn", type: "context_snapshot",
        occurredAt: `2026-09-09T00:00:0${turn}.000Z`, tokensUsed,
        contextWindow: 1000, modelUsage: tokensUsed === undefined ? { inputTokens: id.length + Number(id.split("-").at(-1) || 0) } : undefined,
      });
      for (let turn = 1; turn <= 4; turn++) {
        store.recordTurnStart({
          sessionId: "history", provider: "copilot", bridgeTurnId: `turn-${turn}`,
          startedAt: `2026-09-09T00:00:0${turn}.000Z`,
        });
        record(turn, `measurement-${turn}`, turn === 3 ? 0 : 400);
        record(turn, `empty-${turn}`);
      }
      record(4, "tie-newer", 600);
      for (let index = 0; index < 210; index++) record(4, `usage-${index}`);
      const before = store.getSessionContext("history", { limit: 2 });
      expect(before.totalTurns).toBe(4);
      expect(before.turns.map((turn) => turn.turnNumber)).toEqual([3, 4]);
      expect(before.events).toHaveLength(2);
      expect(before.events.every((event) => event.tokensUsed === null)).toBe(true);
      expect(before.turnMeasurements?.map((event) => event.tokensUsed)).toEqual([0, 600]);
      db.close();
      db = openDatabase(dir);
      store = createSessionContextStore(db);
      expect(store.getSessionContext("history", { limit: 2 })).toEqual(before);
      record(4, "tie-newer", 600);
      expect(store.getSessionContext("history", { limit: 2 })).toEqual(before);
      expect(store.getSessionContext("history", { limit: 3 }).turns.map((turn) => turn.turnNumber)).toEqual([2, 3, 4]);
    } finally {
      db.close();
    }
  });

  it("lists chats active on the local days asked for, each with its whole chat's main model", () => {
    const store = createSessionContextStore(setupTestDb());
    const use = (sessionId: string, at: Date, model: string, outputTokens: number, attribution: "turn" | "subagent_turn" = "turn") =>
      store.recordContextEvent({
        sessionId, provider: "copilot", providerEventId: `${sessionId}-${at.getTime()}-${model}`, attribution,
        type: "context_snapshot", occurredAt: at.toISOString(), model, modelUsage: { inputTokens: 10, outputTokens },
      });
    // Local wall-clock times, so the day boundaries hold in any time zone.
    use("chat-a", new Date(2026, 2, 1, 12), "model-b", 400, "subagent_turn");
    use("chat-a", new Date(2026, 2, 3, 23, 59), "model-a", 100);
    use("chat-b", new Date(2026, 2, 4, 0, 0), "model-a", 50);

    expect(store.listActiveChats({ from: "2026-03-02", to: "2026-03-03" })).toEqual([
      { sessionId: "chat-a", model: "model-b", date: "2026-03-03" },
    ]);
    expect(store.listActiveChats({ from: "2026-03-04" }).map((chat) => chat.sessionId)).toEqual(["chat-b"]);
    expect(store.listActiveChats({}).map((chat) => chat.sessionId)).toEqual(["chat-a", "chat-b"]);
  });

  it("counts Copilot cache and reasoning subsets once without inventing context occupancy", () => {
    const store = createSessionContextStore(setupTestDb());
    const options = { sessionId: "inclusive", provider: "copilot", bridgeTurnId: "turn-inclusive" };
    const data = {
      inputTokens: 1000, cacheReadTokens: 700, cacheWriteTokens: 200,
      outputTokens: 100, reasoningTokens: 80, contextWindow: 10000,
      apiCallId: "chatcmpl-123", providerCallId: "request-123",
    };
    const call = normalizeLiveSessionContextEvent({
      type: "assistant.usage", id: "call", timestamp: "2026-09-09T00:00:01.000Z", data,
    }, options)!;
    expect(call).toMatchObject({
      modelUsage: { totalTokens: 1100, inputTokens: 1000, outputTokens: 100 },
      tokensUsed: null, tokensRemaining: null, usageRatio: null,
      contextWindowCapability: "partial",
      metadata: { apiCallId: "chatcmpl-123", providerCallId: "request-123" },
    });
    store.recordContextEvent(call);
    expect(store.getSummary("inclusive")).toMatchObject({ tokensUsed: null, modelUsage: { totalTokens: 1100 } });
    expect(store.getSessionContext("inclusive").turnMeasurements).toEqual([]);
    const explicit = normalizeLiveSessionContextEvent({
      type: "assistant.usage", id: "explicit", timestamp: "2026-09-09T00:00:02.000Z",
      data: { ...data, tokensUsed: 2500 },
    }, options)!;
    store.recordContextEvent(explicit);
    store.recordContextEvent({
      ...call, providerEventId: "later-call", occurredAt: "2026-09-09T00:00:03.000Z",
    });
    expect(store.getSummary("inclusive")).toMatchObject({ tokensUsed: 2500, tokensRemaining: 7500 });
    const bounded = store.getSessionContext("inclusive", { limit: 1 });
    expect(bounded.events[0].tokensUsed).toBeNull();
    expect(bounded.turnMeasurements).toHaveLength(1);
    expect(bounded.turnMeasurements?.[0]).toMatchObject({
      bridgeTurnId: "turn-inclusive", tokensUsed: 2500, tokensRemaining: 7500,
    });
    store.backfillSessionContextEvents({ ...options, events: [{
      type: "session.shutdown", id: "shutdown", data: {
        contextWindow: 10000, modelMetrics: { test: { usage: data } },
      },
    }] });
    expect(store.getSummary("inclusive")).toMatchObject({ tokensUsed: 2500, modelUsage: { totalTokens: 1100 } });
    const shutdown = store.getSessionContext("inclusive").events.find((event) => event.type === "shutdown");
    expect(shutdown).toMatchObject({ tokensUsed: null, modelUsage: { totalTokens: 1100 } });
    const generic = normalizeLiveSessionContextEvent({ type: "usage_info", data }, options);
    expect(generic?.modelUsage?.totalTokens).toBe(2080);
    const otherProvider = normalizeLiveSessionContextEvent({ type: "assistant.usage", data }, { ...options, provider: "other" });
    expect(otherProvider?.modelUsage?.totalTokens).toBe(2080);
    expect(normalizeLiveSessionContextEvent({
      type: "assistant.usage", data: { ...data, totalTokens: 1234 },
    }, options)?.modelUsage?.totalTokens).toBe(1234);
  });

  it("retains cache-expiry refreshes with identical token usage and keeps child calls out of the parent summary", () => {
    const store = createSessionContextStore(setupTestDb());
    const options = { sessionId: "cache-expiry", provider: "copilot", bridgeTurnId: "parent", attribution: "turn" as const };
    const usage = { inputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 20 };
    for (const [id, expiry] of [["first", "2026-05-01T10:05:00Z"], ["refresh", "2026-05-01T10:10:00Z"]]) {
      const event = normalizeLiveSessionContextEvent({
        type: "assistant.usage", id, data: { ...usage, cacheExpiresAt: expiry },
      }, options);
      expect(store.recordContextEvent(event!)).not.toBeNull();
    }
    const parentSummary = store.getSummary("cache-expiry");
    const child = normalizeLiveSessionContextEvent({
      type: "assistant.usage", id: "child", agentId: "child-agent", data: { inputTokens: 5 },
    }, { ...options, bridgeTurnId: undefined, attribution: "subagent_turn" });
    store.recordContextEvent(child!);
    expect(store.getSummary("cache-expiry")).toEqual(parentSummary);
    const events = store.getSessionContext("cache-expiry").events;
    expect(events).toHaveLength(3);
    expect(events[1].metadata?.cacheExpiresAt).toBe("2026-05-01T10:10:00Z");
    const expiryOnly = normalizeLiveSessionContextEvent({
      type: "assistant.usage", id: "expiry-only", data: { cacheExpiresAt: "2026-05-01T10:15:00Z" },
    }, options);
    expect(expiryOnly?.metadata).toEqual({ cacheExpiresAt: "2026-05-01T10:15:00Z" });
  });

  it("normalizes and coalesces unchanged live usage snapshots", () => {
    const store = createSessionContextStore(setupTestDb());
    store.recordTurnStart({
      sessionId: "session-1",
      provider: "copilot",
      providerSessionId: "provider-session-1",
      providerTurnId: "provider-turn-1",
      bridgeTurnId: "turn-1",
      startedAt: "2026-05-01T10:00:00.000Z",
    });

    const first = normalizeLiveSessionContextEvent({
      type: "usage_info",
      id: "usage-1",
      timestamp: "2026-05-01T10:00:01.000Z",
      data: {
        model: "gpt-5.4",
        contextWindow: 100_000,
        tokensUsed: 25_000,
        usage: { inputTokens: 20_000, outputTokens: 100, cacheReadTokens: 4_900 },
      },
    }, {
      sessionId: "session-1",
      provider: "copilot",
      providerSessionId: "provider-session-1",
      bridgeTurnId: "turn-1",
    });
    const duplicate = normalizeLiveSessionContextEvent({
      type: "usage_info",
      id: "usage-2",
      timestamp: "2026-05-01T10:00:02.000Z",
      data: {
        model: "gpt-5.4",
        contextWindow: 100_000,
        tokensUsed: 25_000,
        usage: { inputTokens: 20_000, outputTokens: 100, cacheReadTokens: 4_900 },
      },
    }, {
      sessionId: "session-1",
      provider: "copilot",
      providerSessionId: "provider-session-1",
      bridgeTurnId: "turn-1",
    });

    expect(first).not.toBeNull();
    expect(duplicate).not.toBeNull();
    const summary = store.recordContextEvent(first!);
    expect(store.recordContextEvent(duplicate!)).toBeNull();

    const context = store.getSessionContext("session-1");
    expect(summary).toMatchObject({
      provider: "copilot",
      providerSessionId: "provider-session-1",
      currentModel: "gpt-5.4",
      contextWindow: 100_000,
      tokensUsed: 25_000,
      snapshotCount: 1,
    });
    expect(context.capabilities).toMatchObject({
      contextWindow: "exact",
      modelUsage: "exact",
    });
    expect(context.turns).toHaveLength(1);
    expect(context.turns[0]).toMatchObject({
      bridgeTurnId: "turn-1",
      providerTurnId: "provider-turn-1",
      attribution: "turn",
    });
    expect(context.events).toHaveLength(1);
    expect(context.events[0]).toMatchObject({
      type: "context_snapshot",
      attribution: "turn",
      bridgeTurnId: "turn-1",
      providerEventId: "usage-1",
      modelUsage: {
        inputTokens: 20_000,
        outputTokens: 100,
        cacheReadTokens: 4_900,
        totalTokens: 25_000,
      },
      provenance: {
        contextWindow: { source: "live", confidence: "exact" },
        tokensUsed: { source: "live", confidence: "exact" },
        tokensRemaining: { source: "live", confidence: "exact" },
        modelUsage: { source: "live", confidence: "exact" },
      },
    });
  });

  it("normalizes Copilot SDK session.usage_info context snapshots", () => {
    const event = normalizeLiveSessionContextEvent(copilotUsageInfoFixture, {
      sessionId: "session-usage-info",
      provider: "copilot",
      providerSessionId: "provider-session-usage-info",
      bridgeTurnId: "turn-usage-info",
    });

    expect(event).toMatchObject({
      sessionId: "session-usage-info",
      provider: "copilot",
      providerSessionId: "provider-session-usage-info",
      providerEventId: "usage-info-1",
      bridgeTurnId: "turn-usage-info",
      attribution: "turn",
      type: "context_snapshot",
      contextWindow: 200_000,
      tokensUsed: 42_000,
      tokensRemaining: 158_000,
      usageRatio: 0.21,
      contextWindowCapability: "exact",
      provenance: {
        contextWindow: { source: "live", confidence: "exact" },
        tokensUsed: { source: "live", confidence: "exact" },
        tokensRemaining: { source: "live", confidence: "exact" },
      },
    });
  });

  it("does not leave a summary that disagrees with its own event history", () => {
    const db = setupTestDb();
    const store = createSessionContextStore(db);
    const event = {
      sessionId: "session-1",
      provider: "copilot",
      providerSessionId: "session-1",
      attribution: "session_overhead" as const,
      bridgeTurnId: null,
      type: "truncation" as const,
      occurredAt: "2026-05-01T11:00:00.000Z",
      metadata: { eventId: "event-1", eventsRemoved: 3 },
      dedupeKey: "truncation:event-1:3",
    };

    // Fail the summary write that follows the event insert.
    const original = db.prepare.bind(db);
    (db as any).prepare = (sql: string) => {
      const stmt = original(sql);
      if (!sql.includes("INTO session_context_summary")) return stmt;
      return new Proxy(stmt, {
        get(target, prop, receiver) {
          if (prop === "run") return () => { throw new Error("injected summary failure"); };
          return Reflect.get(target, prop, receiver);
        },
      });
    };
    const failingStore = createSessionContextStore(db);
    try {
      expect(() => failingStore.recordContextEvent(event)).toThrow(/injected summary failure/);
    } finally {
      (db as any).prepare = original;
    }

    // The orphaned event must have rolled back with the summary.
    const context = store.getSessionContext("session-1");
    expect(context.events).toHaveLength(0);
    expect(context.summary).toBeNull();
    expect(db.isTransaction).toBe(false);

    // A later record still works normally.
    expect(store.recordContextEvent(event)).toMatchObject({ truncationCount: 1 });
    const recovered = store.getSessionContext("session-1");
    expect(recovered.capabilities.truncation).toBe("marker");
    expect(recovered.events).toHaveLength(1);
    expect(recovered.events[0]).toMatchObject({
      type: "truncation",
      attribution: "session_overhead",
      bridgeTurnId: null,
      metadata: { eventId: "event-1", eventsRemoved: 3 },
    });
  });

  it("backfills persisted shutdown and compaction markers idempotently", () => {
    const store = createSessionContextStore(setupTestDb());
    const events = [
      {
        type: "session.compaction",
        id: "compact-1",
        timestamp: "2026-05-01T12:00:00.000Z",
        data: { reason: "context pressure" },
      },
      {
        type: "session.shutdown",
        id: "shutdown-1",
        timestamp: "2026-05-01T12:05:00.000Z",
        data: {
          shutdownType: "normal",
          modelMetrics: {
            "gpt-5.4": {
              requests: { count: 2 },
              usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 1 },
            },
          },
        },
      },
    ];

    store.backfillSessionContextEvents({ sessionId: "session-1", events });
    store.backfillSessionContextEvents({ sessionId: "session-1", events });

    const context = store.getSessionContext("session-1");
    expect(context.summary).toMatchObject({
      compactionCount: 1,
      shutdownCount: 1,
      modelUsage: {
        requests: 2,
        inputTokens: 10,
        outputTokens: 5,
        reasoningTokens: 1,
        totalTokens: 15,
      },
      provenance: {
        modelUsage: { source: "backfill", confidence: "exact" },
      },
    });
    expect(context.capabilities).toMatchObject({
      modelUsage: "exact",
      compaction: "marker",
    });
    expect(context.events.map((event) => event.type)).toEqual(["compaction", "shutdown"]);
  });

  it("skips Copilot backfill when a different live provider already owns the summary", () => {
    const store = createSessionContextStore(setupTestDb());
    store.recordContextEvent({
      sessionId: "session-1",
      provider: "codex",
      providerSessionId: "codex-session-1",
      providerEventId: "codex-usage-1",
      bridgeTurnId: "turn-1",
      attribution: "turn",
      type: "context_snapshot",
      occurredAt: "2026-05-01T13:00:00.000Z",
      model: "codex-model",
      contextWindow: 80_000,
      tokensUsed: 20_000,
      contextWindowCapability: "exact",
    });

    store.backfillSessionContextEvents({
      sessionId: "session-1",
      provider: "copilot",
      providerSessionId: "copilot-session-1",
      events: [
        {
          type: "session.shutdown",
          id: "copilot-shutdown-1",
          timestamp: "2026-05-01T13:05:00.000Z",
          data: {
            modelMetrics: {
              "gpt-5.4": { usage: { inputTokens: 1 } },
            },
          },
        },
      ],
    });

    const context = store.getSessionContext("session-1");
    expect(context.provider).toBe("codex");
    expect(context.summary).toMatchObject({
      provider: "codex",
      providerSessionId: "codex-session-1",
      shutdownCount: 0,
      currentModel: "codex-model",
    });
    expect(context.events).toHaveLength(1);
    expect(context.events[0]).toMatchObject({
      provider: "codex",
      providerEventId: "codex-usage-1",
    });
  });

  it("records real SDK compactions for the main agent and reads the latest insights", () => {
    const store = createSessionContextStore(setupTestDb());
    store.backfillSessionContextEvents({
      sessionId: "session-compact",
      events: [
        {
          type: "session.compaction_complete", id: "compact-main", timestamp: "2026-09-21T14:30:45.000Z",
          data: {
            success: true, preCompactionTokens: 699_561, postCompactionTokens: 75_814, tokensRemoved: 623_750,
            trigger: "threshold", checkpointPath: "C:\\private\\checkpoint.md", summaryContent: "private summary",
          },
        },
        { type: "session.compaction_complete", id: "compact-failed", timestamp: "2026-09-21T15:00:00.000Z", data: { success: false } },
        {
          type: "session.compaction_complete", id: "compact-child", agentId: "child-agent", timestamp: "2026-09-21T16:00:00.000Z",
          data: { success: true, preCompactionTokens: 200_000, postCompactionTokens: 60_000 },
        },
      ],
    });
    const usageInfo = normalizeLiveSessionContextEvent(copilotUsageInfoFixture, {
      sessionId: "session-compact", provider: "copilot", bridgeTurnId: "turn-1",
    })!;
    expect(usageInfo.metadata).toMatchObject({ systemTokens: 20_000, toolDefinitionsTokens: 4000, conversationTokens: 18_000 });
    store.recordContextEvent({ ...usageInfo, occurredAt: "2026-09-21T17:00:00.000Z" });
    store.recordContextEvent({
      sessionId: "session-compact", provider: "copilot", providerEventId: "usage-call", bridgeTurnId: "turn-1",
      attribution: "turn", type: "context_snapshot", occurredAt: "2026-09-21T17:00:01.000Z",
      modelUsage: { inputTokens: 10 }, metadata: { cacheExpiresAt: "2026-09-21T17:05:00.000Z" },
    });

    const context = store.getSessionContext("session-compact");
    expect(context.summary).toMatchObject({ compactionCount: 1, updatedAt: "2026-09-21T17:00:01.000Z" });
    expect(context.insights).toEqual({
      breakdown: {
        observedAt: "2026-09-21T17:00:00.000Z", tokensUsed: 42_000,
        systemTokens: 20_000, toolDefinitionsTokens: 4000, conversationTokens: 18_000,
      },
      lastCompaction: {
        occurredAt: "2026-09-21T14:30:45.000Z", preCompactionTokens: 699_561, postCompactionTokens: 75_814, trigger: "threshold",
      },
      cacheExpiresAt: "2026-09-21T17:05:00.000Z",
    });
    const stored = context.events.find((event) => event.providerEventId === "compact-main");
    expect(stored?.metadata).not.toHaveProperty("checkpointPath");
    expect(stored?.metadata).not.toHaveProperty("summaryContent");
  });

  it("reads a session log again once the normalizer learns a new event type", async () => {
    const db = setupTestDb();
    const store = createSessionContextStore(db);
    const scratchDir = createProjectScratchDir();
    const eventsPath = join(scratchDir, "events.jsonl");
    writeFileSync(eventsPath, `${JSON.stringify({
      type: "session.compaction_complete", id: "compact-old-log", timestamp: "2026-09-20T10:00:00.000Z",
      data: { success: true, preCompactionTokens: 700, postCompactionTokens: 70 },
    })}\n`);
    await store.backfillSessionContextFromEventsFile({ sessionId: "session-old", eventsPath });
    // Simulate a log read by an older normalizer: same file, no compaction row, version 0.
    db.prepare("DELETE FROM session_context_events WHERE sessionId = ?").run("session-old");
    db.prepare("UPDATE session_context_summary SET compactionCount = 0 WHERE sessionId = ?").run("session-old");
    await store.backfillSessionContextFromEventsFile({ sessionId: "session-old", eventsPath });
    expect(store.getSessionContext("session-old").summary?.compactionCount).toBe(0);
    db.prepare("UPDATE session_context_backfills SET normalizerVersion = 0 WHERE sessionId = ?").run("session-old");
    await store.backfillSessionContextFromEventsFile({ sessionId: "session-old", eventsPath });
    expect(store.getSessionContext("session-old").summary?.compactionCount).toBe(1);
  });

  it("async file backfill is idempotent and leaves cached context on file errors", async () => {
    const store = createSessionContextStore(setupTestDb());
    const scratchDir = createProjectScratchDir();
    const eventsPath = join(scratchDir, "events.jsonl");
    writeFileSync(eventsPath, `${JSON.stringify({
      type: "session.compaction",
      id: "compact-file-1",
      timestamp: "2026-05-01T14:00:00.000Z",
      data: { reason: "context pressure" },
    })}\n`);

    await store.backfillSessionContextFromEventsFile({ sessionId: "session-file", eventsPath });
    await store.backfillSessionContextFromEventsFile({ sessionId: "session-file", eventsPath });
    expect(store.getSessionContext("session-file").events.map((event) => event.providerEventId)).toEqual(["compact-file-1"]);

    rmSync(eventsPath, { force: true });
    await expect(store.backfillSessionContextFromEventsFile({ sessionId: "session-file", eventsPath })).resolves.toBeUndefined();
    expect(store.getSessionContext("session-file").summary).toMatchObject({
      compactionCount: 1,
      provider: "copilot",
    });
  });

  it("resets gauge occupancy on live and replayed session.context_cleared while keeping model and window", async () => {
    const store = createSessionContextStore(setupTestDb());
    const snapshot = (id: string, timestamp: string, cacheExpiresAt?: string) => normalizeLiveSessionContextEvent({
      type: cacheExpiresAt ? "assistant.usage" : "usage_info",
      id,
      timestamp,
      data: cacheExpiresAt
        ? { model: "claude-opus-5.5", inputTokens: 150_000, cacheExpiresAt }
        : { model: "claude-opus-5.5", contextWindow: 200_000, tokensUsed: 150_000, usage: { inputTokens: 150_000 } },
    }, { sessionId: "session-clear", provider: "copilot", bridgeTurnId: "turn-1" })!;

    store.recordContextEvent(snapshot("u-1", "2026-11-01T10:00:00.000Z"));
    store.recordContextEvent(snapshot("a-1", "2026-11-01T10:00:01.000Z", "2026-11-01T10:05:00.000Z"));
    expect(store.getSessionContext("session-clear").insights?.cacheExpiresAt).toBe("2026-11-01T10:05:00.000Z");
    expect(normalizeLiveSessionContextEvent(
      { type: "session.context_cleared", id: "sub-clear", agentId: "sub-1", timestamp: "2026-11-01T10:01:00.000Z", data: { messagesCleared: 2 } },
      { sessionId: "session-clear", provider: "copilot" },
    )).toBeNull();

    const liveClear = normalizeLiveSessionContextEvent(
      { type: "session.context_cleared", id: "clear-1", timestamp: "2026-11-01T10:02:00.000Z", data: { messagesCleared: 10, initialMessage: "secret" } },
      { sessionId: "session-clear", provider: "copilot" },
    )!;
    expect(liveClear).toMatchObject({ type: "context_cleared", attribution: "session_overhead", bridgeTurnId: null, metadata: { messagesCleared: 10 } });
    expect(liveClear.metadata).not.toHaveProperty("initialMessage");

    const cleared = store.recordContextEvent(liveClear);
    expect(cleared).toMatchObject({
      provider: "copilot",
      currentModel: "claude-opus-5.5",
      contextWindow: 200_000,
      tokensUsed: null,
      tokensRemaining: null,
      usageRatio: null,
      latestSnapshotAt: null,
    });
    expect(store.getSessionContext("session-clear").capabilities).toMatchObject({
      contextWindow: "exact",
      modelUsage: "exact",
    });
    expect(store.getSessionContext("session-clear").insights?.cacheExpiresAt).toBeNull();

    // Clearing lastSnapshotHash lets an identical post-clear snapshot record again.
    expect(store.recordContextEvent(snapshot("u-2", "2026-11-01T10:05:00.000Z"))).toMatchObject({
      tokensUsed: 150_000,
      tokensRemaining: 50_000,
      usageRatio: 0.75,
      latestSnapshotAt: "2026-11-01T10:05:00.000Z",
    });

    // Older backfilled clears keep a newer snapshot; newer ones clear it.
    const scratchDir = createProjectScratchDir();
    const eventsPath = join(scratchDir, "events.jsonl");
    writeFileSync(eventsPath, [
      JSON.stringify({ type: "session.context_cleared", id: "clear-old", timestamp: "2026-11-01T10:03:00.000Z", data: { messagesCleared: 4 } }),
      JSON.stringify({ type: "session.context_cleared", id: "clear-sub", agentId: "sub-1", timestamp: "2026-11-01T10:06:00.000Z", data: { messagesCleared: 2 } }),
    ].join("\n") + "\n");
    await store.backfillSessionContextFromEventsFile({ sessionId: "session-clear", eventsPath });
    expect(store.getSummary("session-clear")).toMatchObject({ tokensUsed: 150_000, usageRatio: 0.75 });

    writeFileSync(eventsPath, JSON.stringify({
      type: "session.context_cleared", id: "clear-replay", timestamp: "2026-11-01T10:07:00.000Z", data: { messagesCleared: 7 },
    }) + "\n");
    await store.backfillSessionContextFromEventsFile({ sessionId: "session-clear", eventsPath });
    expect(store.getSummary("session-clear")).toMatchObject({
      provider: "copilot",
      currentModel: "claude-opus-5.5",
      contextWindow: 200_000,
      tokensUsed: null,
      tokensRemaining: null,
      usageRatio: null,
      latestSnapshotAt: null,
    });

    // Late-backfilled snapshots at or before lastClearedAt must not restore cleared usage.
    writeFileSync(eventsPath, [
      JSON.stringify({
        type: "session.usage_info",
        id: "u-stale-before",
        timestamp: "2026-11-01T10:06:30.000Z",
        data: { tokenLimit: 200_000, currentTokens: 140_000 },
      }),
      JSON.stringify({
        type: "session.usage_info",
        id: "u-stale-equal",
        timestamp: "2026-11-01T10:07:00.000Z",
        data: { tokenLimit: 200_000, currentTokens: 145_000 },
      }),
    ].join("\n") + "\n");
    await store.backfillSessionContextFromEventsFile({ sessionId: "session-clear", eventsPath });
    expect(store.getSummary("session-clear")).toMatchObject({
      provider: "copilot",
      currentModel: "claude-opus-5.5",
      contextWindow: 200_000,
      tokensUsed: null,
      tokensRemaining: null,
      usageRatio: null,
      latestSnapshotAt: null,
    });

    // A genuinely newer post-clear snapshot updates the gauge normally.
    expect(store.recordContextEvent(snapshot("u-after-clear", "2026-11-01T10:08:00.000Z"))).toMatchObject({
      tokensUsed: 150_000,
      tokensRemaining: 50_000,
      usageRatio: 0.75,
      latestSnapshotAt: "2026-11-01T10:08:00.000Z",
    });
  });

  it("updates occupancy and invalidates stale cache expiry on compaction, including legacy rows", () => {
    const db = setupTestDb();
    const store = createSessionContextStore(db);
    const sid = "session-compact-stale";
    const usage = (id: string, timestamp: string, currentTokens: number) => normalizeLiveSessionContextEvent({
      type: "session.usage_info",
      id,
      timestamp,
      data: { model: "example-model", tokenLimit: 900_000, currentTokens },
    }, { sessionId: sid, provider: "copilot", bridgeTurnId: "turn-1" })!;
    const cache = (id: string, timestamp: string, cacheExpiresAt: string) => normalizeLiveSessionContextEvent({
      type: "assistant.usage",
      id,
      timestamp,
      data: { model: "example-model", inputTokens: 600_000, cacheExpiresAt },
    }, { sessionId: sid, provider: "copilot", bridgeTurnId: "turn-1" })!;
    const compact = (id: string, timestamp: string, postCompactionTokens?: number) => normalizeLiveSessionContextEvent({
      type: "session.compaction_complete",
      id,
      timestamp,
      data: {
        success: true,
        preCompactionTokens: 600_000,
        ...(postCompactionTokens !== undefined ? { postCompactionTokens } : {}),
      },
    }, { sessionId: sid, provider: "copilot" })!;

    store.recordContextEvent(usage("u-pre", "2026-11-02T10:00:00.000Z", 600_000));
    store.recordContextEvent(cache("a-pre", "2026-11-02T10:00:01.000Z", "2026-11-02T10:05:00.000Z"));
    expect(store.recordContextEvent(compact("c-1", "2026-11-02T10:30:00.000Z", 45_000))).toMatchObject({
      tokensUsed: 45_000,
      tokensRemaining: 855_000,
      usageRatio: 45_000 / 900_000,
      latestSnapshotAt: null,
      compactionCount: 1,
    });
    expect(store.getSessionContext(sid).insights?.cacheExpiresAt).toBeNull();

    // Out-of-order pre-compaction and equal-timestamp snapshots must not restore stale usage.
    store.recordContextEvent(usage("u-late-pre", "2026-11-02T10:20:00.000Z", 590_000));
    store.recordContextEvent(cache("a-tie", "2026-11-02T10:30:00.000Z", "2026-11-02T10:35:00.000Z"));
    expect(store.getSummary(sid)).toMatchObject({ tokensUsed: 45_000, latestSnapshotAt: null });
    expect(store.getSessionContext(sid).insights?.cacheExpiresAt).toBeNull();

    // Compaction without postCompactionTokens clears occupancy instead of keeping stale tokens.
    expect(store.recordContextEvent(compact("c-no-post", "2026-11-02T10:31:00.000Z"))).toMatchObject({
      tokensUsed: null,
      tokensRemaining: null,
      usageRatio: null,
      latestSnapshotAt: null,
      compactionCount: 2,
    });

    // Post-compaction snapshots restore usage; older compactions do not clobber them.
    store.recordContextEvent(usage("u-post", "2026-11-02T10:40:00.000Z", 90_000));
    store.recordContextEvent(cache("a-post", "2026-11-02T10:40:01.000Z", "2026-11-02T10:45:00.000Z"));
    store.recordContextEvent(compact("c-older", "2026-11-02T10:35:00.000Z", 30_000));
    store.recordContextEvent(usage("u-mid-old", "2026-11-02T10:38:00.000Z", 70_000));
    expect(store.getSummary(sid)).toMatchObject({
      tokensUsed: 90_000,
      tokensRemaining: 810_000,
      latestSnapshotAt: "2026-11-02T10:40:01.000Z",
      compactionCount: 3,
    });
    expect(store.getSessionContext(sid).insights?.cacheExpiresAt).toBe("2026-11-02T10:45:00.000Z");

    // Simulate a legacy pre-fix summary row whose pre-compaction tokensUsed stayed stale on disk.
    db.prepare(`
      UPDATE session_context_summary
      SET tokensUsed = 600000, tokensRemaining = 300000, usageRatio = 0.6667,
          latestSnapshotAt = '2026-11-02T10:00:01.000Z', lastClearedAt = NULL
      WHERE sessionId = ?
    `).run(sid);
    db.prepare("DELETE FROM session_context_events WHERE sessionId = ? AND occurredAt > '2026-11-02T10:30:00.000Z'").run(sid);
    const healed = store.getSessionContext(sid);
    expect(healed.summary).toMatchObject({
      tokensUsed: 45_000,
      tokensRemaining: 855_000,
      latestSnapshotAt: null,
    });
    expect(healed.insights?.cacheExpiresAt).toBeNull();
  });
});
