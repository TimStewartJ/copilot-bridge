import { describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AppliedPromptFingerprints,
  detectUnexpectedWarmCacheDrop,
  fingerprintPromptConfig,
  normalizePromptCacheBreak,
  summarizePromptCacheBreaks,
} from "../session-prompt-fingerprint.js";
import { readSessionLaunchContext, writeSessionLaunchContext } from "../session-launch-context.js";
import { makeTestDir, setupTestDb } from "./helpers.js";
import { createTelemetryStore } from "../telemetry-store.js";

describe("Bridge prompt fingerprints", () => {
  it("compares across tracker restart using the newest indexed retained applied span", () => {
    const db = setupTestDb();
    const store = createTelemetryStore(db);
    const config = { systemMessage: { content: "old" } };
    store.recordSpan({
      name: "session.prompt.applied", sessionId: "restart", source: "server", duration: 0,
      metadata: { scope: "bridge_config_only", hashes: fingerprintPromptConfig(config) },
    });
    const querySpans = vi.fn(store.querySpans);
    const restarted = new AppliedPromptFingerprints({ querySpans });
    expect(restarted.record("restart", { systemMessage: { content: "new" } })).toMatchObject({
      comparison: "previous_applied", previousRead: "persisted",
      cacheBreakCandidate: true, changedCategories: ["systemMessage", "content"],
    });
    restarted.record("restart", config);
    expect(querySpans).toHaveBeenCalledTimes(1);
    expect(querySpans).toHaveBeenCalledWith({ sessionId: "restart", name: "session.prompt.applied", source: "server", limit: 1 });
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT * FROM telemetry_spans WHERE sessionId = ? AND name = ? AND source = 'server' ORDER BY createdAt DESC, id DESC LIMIT 1")
      .all("restart", "session.prompt.applied");
    expect(JSON.stringify(plan)).toContain("idx_telemetry_session_name_latest");
    expect(JSON.stringify(plan)).not.toContain("TEMP B-TREE");
  });

  it("changes the system-message hash when a section transform or the coauthor option changes", () => {
    const base = { systemMessage: { mode: "customize", sections: { tone: { action: (text: string) => text.trim() } } } };
    const renamedTransform = { systemMessage: { mode: "customize", sections: { tone: { action: (text: string) => text.trimEnd() } } } };

    expect(fingerprintPromptConfig(base).systemMessage).not.toBe(fingerprintPromptConfig(renamedTransform).systemMessage);
    expect(fingerprintPromptConfig(base).sections).not.toBe(fingerprintPromptConfig(renamedTransform).sections);
    expect(fingerprintPromptConfig({ ...base, coauthorEnabled: false }).systemMessage)
      .not.toBe(fingerprintPromptConfig({ ...base, coauthorEnabled: true }).systemMessage);
    expect(fingerprintPromptConfig(base)).toEqual(fingerprintPromptConfig({
      systemMessage: { mode: "customize", sections: { tone: { action: (text: string) => text.trim() } } },
    }));
  });

  it("accepts legacy hashes but rejects malformed metadata and reports read failures without failing", () => {
    const store = createTelemetryStore(setupTestDb());
    for (const metadata of [
      { scope: "bridge_config_only", hashes: { ...fingerprintPromptConfig({}), tools: "secret" } },
      { hashes: fingerprintPromptConfig({}) },
    ]) {
      store.recordSpan({ name: "session.prompt.applied", sessionId: "bad", source: "server", duration: 0, metadata });
      expect(new AppliedPromptFingerprints(store).record("bad", {})).toMatchObject({
        comparison: "baseline", previousRead: "invalid_metadata",
      });
    }
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const tracker = new AppliedPromptFingerprints({ querySpans: () => { throw new Error("private detail"); } });
      expect(tracker.record("bad", {})).toMatchObject({ comparison: "baseline", previousRead: "unavailable" });
      expect(warning).toHaveBeenCalledWith("[telemetry] Failed to read previous applied prompt fingerprint");
    } finally {
      warning.mockRestore();
    }
  });

  it("only exposes verified envelope correlation and hashes open-ended reasons and model names", () => {
    const result = normalizePromptCacheBreak({ type: "prompt_cache_break", id: "event-1", agentId: "child-1", data: {
      primaryReason: "sensitive arbitrary text", modelTo: "private model", agentName: "private agent",
      apiCallId: "not-in-break-schema", requestId: "not-in-break-schema",
      cacheConfigChangedFields: ["sensitive field"], beforeRequest: "secret",
    } });
    expect(result).toMatchObject({
      providerEventId: "event-1", agentId: "child-1", primaryReasonCategory: "unknown",
      primaryReasonHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      cacheConfigChangedFieldsCount: 1, modelToHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(JSON.stringify(result)).not.toMatch(/sensitive|private|secret|not-in-break-schema/);
    expect(normalizePromptCacheBreak({ type: "prompt_cache_break", agentId: "a".repeat(129), data: {} })).toEqual({});
  });

  it("hashes tool names descriptions and schemas, but not handlers or MCP transport/auth", () => {
    const config = {
      systemMessage: { mode: "customize", content: "private prompt", sections: { identity: { content: "identity" } } },
      tools: [{ name: "lookup", description: "Look up", parameters: { type: "object" }, handler: () => 1 }],
      mcpServers: { remote: { type: "http" as const, url: "https://one.test", headers: { Authorization: "secret" }, tools: ["lookup"] } },
    };
    const original = fingerprintPromptConfig(config);
    expect(fingerprintPromptConfig({
      ...config,
      tools: [{ ...config.tools[0], handler: () => 2 }],
      mcpServers: { remote: { ...config.mcpServers.remote, url: "https://two.test", headers: { Authorization: "new secret" } } },
    })).toEqual(original);
    for (const tool of [
      { ...config.tools[0], name: "other" },
      { ...config.tools[0], description: "Changed" },
      { ...config.tools[0], parameters: { type: "string" } },
    ]) expect(fingerprintPromptConfig({ ...config, tools: [tool] }).tools).not.toBe(original.tools);
    expect(JSON.stringify(original)).not.toMatch(/private prompt|secret|identity/);
    const tracker = new AppliedPromptFingerprints();
    expect(tracker.record("s", config)).toMatchObject({ comparison: "baseline", cacheBreakCandidate: false });
    expect(tracker.record("s", config)).toMatchObject({ changedCategories: [], cacheBreakCandidate: false });
    expect(tracker.record("s", { ...config, disabledSkills: ["bug-fix"] })).toMatchObject({
      changedCategories: ["tools"], cacheBreakCandidate: true,
    });
  });

  it("persists only prompt-relevant launch fields and reads legacy sessions without a sidecar", () => {
    const directory = makeTestDir("launch-context");
    expect(readSessionLaunchContext(directory)).toEqual({});
    writeSessionLaunchContext(directory, { scheduleContext: { name: "Daily", type: "cron", runCount: 5 } });
    expect(readSessionLaunchContext(directory)).toEqual({
      scheduleContext: { name: "Daily", type: "cron", runCount: 5 },
    });
    // Older sidecars still carry isNewTask; it is ignored so resumed chats stop asking for a title.
    writeFileSync(join(directory, "bridge-launch-context.json"), JSON.stringify({ isNewTask: true }));
    expect(readSessionLaunchContext(directory)).toEqual({});
  });

  it.each([
    ["ttl_expired", "ttl_expired"],
    ["tools_changed", "tools_changed"],
    ["history_rewritten", "history_rewritten"],
    ["system_prompt_changed", "system_prompt_changed"],
    ["model_changed", "model_changed"],
    ["cache_config_changed", "cache_config_changed"],
    ["tools_changed ", "unknown"],
  ])("classifies SDK reason %j as %s", (primaryReason, category) => {
    expect(normalizePromptCacheBreak({ type: "prompt_cache_break", data: { primaryReason } })).toMatchObject({
      primaryReasonCategory: category,
      primaryReasonHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });

  it("preserves counts but only keeps bounded identifiers from schema-confirmed lists", () => {
    const toolIds = Array.from({ length: 20 }, (_, i) => `mcp:example/search-v1.read_${i}`);
    const segmentId = "s".repeat(80);
    const result = normalizePromptCacheBreak({ type: "prompt_cache_break", data: {
      contributingReasons: ["unbounded reason text"],
      survivedTokens: 5, frontierTokens: 10, shortfallTokens: 5, retentionRatio: 0.5,
      beforeRequest: { headers: "secret" }, afterRequest: "private prompt", modelFrom: "private model",
      toolsAddedRaw: ["private-tool"], toolsAdded: ["discard prose", ...toolIds, "overflow"],
      toolsRemoved: ["read"], toolsRedefined: ["write", "multiline\n"], toolsReordered: true,
      systemSegmentsChanged: [segmentId, `${segmentId}-`], cacheConfigChangedFields: [false, "ttl"],
    } });
    expect(result).toMatchObject({
      survivedTokens: 5, shortfallTokens: 5, retentionRatio: 0.5, contributingReasonsCount: 1,
      toolsAdded: toolIds, toolsAddedCount: 22, toolsRemoved: ["read"], toolsRemovedCount: 1,
      toolsRedefined: ["write"], toolsRedefinedCount: 2, systemSegmentsChanged: [segmentId],
      systemSegmentsChangedCount: 2, cacheConfigChangedFields: ["ttl"], cacheConfigChangedFieldsCount: 2,
    });
    expect(JSON.stringify(result)).not.toMatch(/secret|private|discard prose|unbounded reason text|overflow/);
    expect(normalizePromptCacheBreak({ type: "assistant.usage", data: {} })).toBeUndefined();
    expect(normalizePromptCacheBreak({ type: "prompt_cache_break", data: { survivedTokens: -1, retentionRatio: Infinity } })).toEqual({});
  });
});

describe("Unexpected warm cache drops", () => {
  const previous = { inputTokens: 50_000, cacheExpiresAt: "2026-05-01T10:05:00Z" };
  const current = {
    attribution: "session_overhead" as const, occurredAt: "2026-05-01T10:04:59Z",
    inputTokens: 75_000, cacheReadTokens: 12_500, cacheWriteTokens: 62_500,
  };

  it("measures early cache loss against the previous main-agent input size", () => {
    expect(detectUnexpectedWarmCacheDrop(previous, current)).toEqual({
      droppedTokens: 37_500,
      retentionRatio: 0.25,
      prevInputTokens: 50_000,
      currentInputTokens: 75_000,
      cacheReadTokens: 12_500,
      cacheWriteTokens: 62_500,
      prevCacheExpiresAt: "2026-05-01T10:05:00Z",
    });
  });

  it.each([
    ["no baseline", undefined, current],
    ["small previous input", { ...previous, inputTokens: 49_999 }, current],
    ["unknown previous expiry", { inputTokens: 50_000 }, current],
    ["invalid previous expiry", { ...previous, cacheExpiresAt: "invalid" }, current],
    ["invalid call timestamp", previous, { ...current, occurredAt: "invalid" }],
    ["expired cache", previous, { ...current, occurredAt: previous.cacheExpiresAt }],
    ["small current input", previous, { ...current, inputTokens: 49_999 }],
    ["half the previous input retained", previous, { ...current, cacheReadTokens: 25_000 }],
    ["subagent turn", previous, { ...current, attribution: "subagent_turn" as const }],
  ] as const)("ignores %s", (_label, baseline, reading) => {
    expect(detectUnexpectedWarmCacheDrop(baseline, reading)).toBeUndefined();
  });
});

describe("Prompt cache break summaries", () => {
  const subagentBreak = {
    createdAt: "2026-05-01T10:08:00Z",
    metadata: { attribution: "subagent_turn", shortfallTokens: 800_000, primaryReasonCategory: "model_changed" },
  };

  it("rolls up main-agent breaks and shows only safe detail from the newest one", () => {
    const latestAt = "2026-05-01T10:05:00Z";
    expect(summarizePromptCacheBreaks([
      { createdAt: "2026-05-01T10:01:00Z", metadata: { primaryReasonCategory: "ttl_expired", shortfallTokens: 200_000 } },
      {
        createdAt: latestAt,
        metadata: {
          attribution: "turn", primaryReasonCategory: "tools_changed", shortfallTokens: 120_000,
          toolsAdded: ["notes.find", "discard prose"], toolsRedefined: ["notes"],
          cacheConfigChangedFields: ["ttl"], rewriteMessageIndex: 0,
        },
      },
      subagentBreak,
      { createdAt: "2026-05-01T10:03:00Z", metadata: { primaryReasonCategory: "tools_changed", shortfallTokens: 100_000 } },
      { createdAt: "2026-05-01T10:04:00Z", metadata: null },
    ])).toEqual({
      count: 4, shortfallTokens: 420_000, byReason: { ttl_expired: 1, tools_changed: 2, unknown: 1 },
      lastBreakAt: latestAt, lastReason: "tools_changed", lastShortfallTokens: 120_000,
      lastDetail: "Added: notes.find · Redefined: notes · Cache: ttl · Rewrite at message 0",
    });
  });

  it("bounds tooltip detail and does not invent a shortfall for invalid metadata", () => {
    const result = summarizePromptCacheBreaks([{
      createdAt: "2026-05-01T10:05:00Z",
      metadata: { primaryReasonCategory: "constructor", shortfallTokens: -500, toolsAdded: ["a".repeat(80)] },
    }]);
    expect(result).toMatchObject({
      count: 1, shortfallTokens: 0, byReason: { unknown: 1 }, lastReason: "unknown", lastShortfallTokens: null,
      lastDetail: `Added: ${"a".repeat(72)}…`,
    });
    expect(summarizePromptCacheBreaks([subagentBreak])).toBeNull();
  });
});
