import { createElement } from "react";
import { describe, expect, it } from "vitest";
import type { SessionContextCacheBreakSummary, SessionContextSummary } from "../../shared/session-context";
import type { SessionUsageMetrics } from "../api";
import { createReactDomHarness, findAllByTag, getReactProps } from "../test-react-harness";
import {
  describeCacheExpiry,
  formatCompactTokens,
  getContextPressure,
  getSummaryMetrics,
} from "./SessionContextHelpers";
import SessionContextPanel from "./SessionContextPanel";

describe("SessionContextPanel", () => {
  it("keeps loading, unknown and failed context distinct without showing an empty graph", async () => {
    const harness = await createReactDomHarness();
    await harness.render(createElement(SessionContextPanel, { loading: true }));
    expect(harness.dom.container.textContent).toContain("Loading usage...");
    await harness.render(createElement(SessionContextPanel));
    expect(harness.dom.container.textContent).toContain("Context usage unavailable");
    expect(harness.dom.container.textContent).not.toContain("No context history");
    expect(findAllByTag(harness.dom.container, "DIV").some(node => getReactProps(node)?.role === "progressbar")).toBe(false);
    await harness.render(createElement(SessionContextPanel, { error: "Context service offline" }));
    expect(harness.dom.container.textContent).toContain("Context unavailable");
    expect(harness.dom.container.textContent).toContain("Context service offline");
    expect(findAllByTag(harness.dom.container, "DIV").some(node => getReactProps(node)?.role === "alert")).toBe(true);
  });

  it("keeps derived sub-one-percent context usage small", () => {
    expect(getSummaryMetrics({ tokensUsed: 5, contextWindow: 1000, tokensRemaining: 995, usageRatio: null }).percent).toBe(0.5);
  });

  it("measures a Copilot Fusion chat against the window its last step used, not the router's budget", () => {
    const fusionBudget: SessionUsageMetrics["contextInfo"] = {
      systemTokens: 10_000, toolDefinitionsTokens: 62_000, conversationTokens: 2_000, totalTokens: 74_000,
      limit: 128_000, promptTokenLimit: 128_000, compactionThreshold: 102_400, bufferTokens: 6_400,
    };
    const step = summary({
      tokensUsed: 75_000, contextWindow: 272_000, tokensRemaining: 197_000, usageRatio: 75_000 / 272_000,
      latestSnapshotAt: "2026-10-29T16:06:12.000Z",
    });
    const before = Date.parse("2026-10-29T16:06:11.000Z");
    const after = Date.parse("2026-10-29T16:06:30.000Z");
    // Mid-turn the step's reading is newest; after the turn the runtime's count is.
    expect(getSummaryMetrics(step, fusionBudget, before, true))
      .toMatchObject({ limit: 272_000, used: 75_000, remaining: 197_000, compactionPercent: undefined });
    expect(getSummaryMetrics(step, fusionBudget, after, true))
      .toMatchObject({ limit: 272_000, used: 74_000, remaining: 198_000, percent: 74_000 / 272_000 * 100 });
    // Before any step has reported, the router's budget is all there is.
    expect(getSummaryMetrics(summary({ tokensUsed: 74_000 }), fusionBudget, after, true)).toMatchObject({ limit: 128_000 });
    // With the experimental limit, router budget and step windows agree, thresholds included.
    const raised = { ...fusionBudget, limit: 600_000, promptTokenLimit: 600_000, compactionThreshold: 480_000, bufferTokens: 30_000 };
    expect(getSummaryMetrics({ ...step, contextWindow: 600_000 }, raised, after, true))
      .toMatchObject({ limit: 600_000, compactionPercent: 80 });
    // A step from before the budget changed size ran on another window, so the runtime's stands.
    const changed = "2026-10-29T16:06:20.000Z";
    expect(getSummaryMetrics(step, raised, after, true, changed))
      .toMatchObject({ limit: 600_000, compactionPercent: 80 });
    expect(getSummaryMetrics(step, fusionBudget, after, true, changed)).toMatchObject({ limit: 128_000 });
    // With no budget from the runtime either (the chat is not loaded), only the count is known.
    expect(getSummaryMetrics(step, undefined, undefined, true, changed))
      .toEqual({ used: 75_000, limit: undefined, promptTokenLimit: undefined, remaining: undefined, percent: undefined, compactionPercent: undefined, blockingPercent: undefined });
    expect(getSummaryMetrics(step, fusionBudget, after, true).windowFromStep).toBe(true);
  });

  it("formats token counts compactly and names the compaction pressure", () => {
    expect([840, 8_400, 84_000, 1_240_000, 12_000_000].map(formatCompactTokens)).toEqual(["840", "8.4k", "84k", "1.24M", "12M"]);
    expect([undefined, 79, 80, 94, 95].map((percent) => getContextPressure(percent))).toEqual(["room", "room", "compacting", "compacting", "blocking"]);
    expect(getContextPressure(70, 65)).toBe("compacting");
    expect(getContextPressure(93, 77.44, 91.96)).toBe("blocking");
  });

  it("uses the native display allowance and thresholds instead of a stale recorded budget", async () => {
    const harness = await createReactDomHarness();
    const usage: SessionUsageMetrics = {
      available: true, totalNanoAiu: null, aiCredits: null, costUsd: null,
      totalPremiumRequestCost: 0, totalUserRequests: 0,
      contextInfo: {
        systemTokens: 10_000, toolDefinitionsTokens: 20_000, conversationTokens: 750_000, totalTokens: 780_000,
        limit: 1_000_000, promptTokenLimit: 968_000, compactionThreshold: 774_400, bufferTokens: 80_400,
        mcpToolsTokens: 9_000, mcpServerTools: [{ serverName: "tickets", tokens: 6_000 }, { serverName: "notes", tokens: 3_000 }],
      },
    };
    const stale = summary({ tokensUsed: 60_000, contextWindow: 72_000, tokensRemaining: 12_000, usageRatio: 60_000 / 72_000 });
    try {
      const metrics = getSummaryMetrics(stale, usage.contextInfo);
      expect(metrics).toMatchObject({ used: 780_000, limit: 1_000_000, remaining: 220_000, percent: 78 });
      expect(metrics.compactionPercent).toBeCloseTo(77.44);
      expect(metrics.blockingPercent).toBeCloseTo(91.96);

      await harness.render(createElement(SessionContextPanel, { summary: stale, usage }));

      expect(harness.dom.container.textContent).toContain("780k of 1M");
      expect(harness.dom.container.textContent).toContain("78% full");
      expect(harness.dom.container.textContent).toContain("Past 77%");
      expect(harness.dom.container.textContent).toContain("pauses at 92%");
      expect(harness.dom.container.textContent).toContain("MCP tools: tickets 6k · notes 3k");
      expect(findAllByTag(harness.dom.container, "SPAN").some((node) =>
        getReactProps(node)?.title?.includes("input budget 968,000 tokens"))).toBe(true);
      const bar = findAllByTag(harness.dom.container, "DIV").find((node) => getReactProps(node)?.role === "progressbar");
      expect(getReactProps(bar!)?.["aria-valuenow"]).toBe(78);

      await harness.render(createElement(SessionContextPanel, {
        summary: stale,
        usage: { ...usage, contextInfo: { ...usage.contextInfo!, totalTokens: 930_000, conversationTokens: 900_000 } },
      }));
      expect(harness.dom.container.textContent).toContain("Nearly full. The next turn waits for compaction to finish.");
    } finally {
      await harness.cleanup();
    }
  });

  it("describes whether the prompt cache is still warm", () => {
    const now = Date.UTC(2026, 8, 22, 10, 0);
    expect(describeCacheExpiry(new Date(now + 3 * 60_000).toISOString(), now)).toEqual({ warm: true, text: "cache warm for 3 more min" });
    expect(describeCacheExpiry(new Date(now - 12 * 60_000).toISOString(), now)).toEqual({ warm: false, text: "cache expired 12 min ago" });
    expect(describeCacheExpiry(null, now)).toBeUndefined();
  });

  it("keeps newer streamed counters moving and drops stale limits after a native budget change", () => {
    const live = {
      systemTokens: 1_000, toolDefinitionsTokens: 0, conversationTokens: 0, totalTokens: 1_000,
      limit: 1_000_000, promptTokenLimit: 968_000, compactionThreshold: 774_400, bufferTokens: 80_400,
    };
    const readingTime = Date.parse("2026-10-19T20:00:00Z");
    const latest = summary({
      tokensUsed: 850_000, contextWindow: 968_000, tokensRemaining: 118_000,
      usageRatio: 850_000 / 968_000, latestSnapshotAt: "2026-10-19T20:00:01Z",
    });

    expect(getSummaryMetrics(latest, live, readingTime)).toMatchObject({ used: 850_000, limit: 1_000_000, percent: 85 });
    expect(getSummaryMetrics({
      ...latest, tokensUsed: 100_000, contextWindow: 200_000, tokensRemaining: 100_000, usageRatio: 0.5,
    }, live, readingTime)).toMatchObject({ used: 100_000, limit: 200_000, percent: 50, compactionPercent: undefined });
  });

  it("splits the window, counts compactions and shows session totals", async () => {
    const harness = await createReactDomHarness();
    try {
      await harness.render(createElement(SessionContextPanel, {
        summary: summary({ tokensUsed: 420_000, contextWindow: 872_000, usageRatio: 420_000 / 872_000, compactionCount: 2 }),
        insights: {
          breakdown: {
            observedAt: "2026-09-22T12:00:00.000Z", tokensUsed: 420_000,
            systemTokens: 21_000, toolDefinitionsTokens: 30_000, conversationTokens: 369_000,
          },
          lastCompaction: {
            occurredAt: "2026-09-22T11:00:00.000Z", preCompactionTokens: 700_000, postCompactionTokens: 76_000, trigger: "threshold",
          },
          cacheExpiresAt: null,
        },
        usage: {
          available: true, totalNanoAiu: null, aiCredits: null, costUsd: 1.84, totalPremiumRequestCost: 0,
          totalUserRequests: 14, modelRequests: 37, apiDurationMs: 125_000,
          tokens: { inputTokens: 1_000_000, outputTokens: 20_000, cacheReadTokens: 910_000, cacheWriteTokens: 50_000, reasoningTokens: 0 },
          codeChanges: { linesAdded: 1204, linesRemoved: 311, filesModified: 14 },
        },
        cost: { label: "$1.84" },
      }));
      const text = harness.dom.container.textContent;
      expect(text).toContain("420k of 872k");
      expect(text).toContain("Instructions21k");
      expect(text).toContain("Tool definitions30k");
      expect(text).toContain("Conversation369k");
      expect(text).toContain("Compacted 2 times.");
      expect(text).not.toContain("700k");
      expect(text).toContain("Model calls37for 14 messages since the session was loaded");
      expect(text).toContain("91% of input reused");
      expect(text).toContain("2m 05s");
      expect(text).toContain("+1,204 −311");
      expect(text).toContain("whole session, all models and agents");
    } finally {
      await harness.cleanup();
    }
  });

  it("shows cache losses below prompt reuse, with top reasons and the latest detail", async () => {
    const harness = await createReactDomHarness();
    const reading = summary({ modelUsage: { inputTokens: 50_000, cacheReadTokens: 20_000 } });
    const insights = { breakdown: null, lastCompaction: null, cacheExpiresAt: null };
    const empty: SessionContextCacheBreakSummary = {
      count: 0, shortfallTokens: 0, byReason: {},
      lastBreakAt: null, lastReason: null, lastShortfallTokens: null, lastDetail: null,
    };
    try {
      await harness.render(createElement(SessionContextPanel, {
        summary: reading,
        insights: { ...insights, cacheBreaks: empty },
      }));
      expect(harness.dom.container.textContent).not.toContain("Cache breaks");

      await harness.render(createElement(SessionContextPanel, {
        summary: reading,
        insights: {
          ...insights,
          cacheBreaks: {
            count: 6, shortfallTokens: 420_000, byReason: { ttl_expired: 2, unknown: 1, tools_changed: 3 },
            lastBreakAt: "2026-09-22T12:00:00Z", lastReason: "tools_changed",
            lastShortfallTokens: 120_000, lastDetail: "Added: notes.find",
          },
        },
      }));
      const labels = findAllByTag(harness.dom.container, "DT").map((node) => node.textContent);
      const cacheIndex = labels.indexOf("Cache breaks");
      expect(cacheIndex).toBeGreaterThan(0);
      expect(labels[cacheIndex - 1]).toBe("Prompt cache");
      const cacheRow = findAllByTag(harness.dom.container, "DD")[cacheIndex];
      expect(cacheRow.textContent).toBe("6 · 420k tokens lost · tools changed · TTL expired");
      const reason = findAllByTag(cacheRow, "SPAN").find((node) => node.textContent === "tools changed · TTL expired");
      expect(getReactProps(reason!)?.title).toBe("Added: notes.find");
    } finally {
      await harness.cleanup();
    }
  });

  it("warns once the window is past the compaction point and ignores a split from before compaction", async () => {
    const harness = await createReactDomHarness();
    try {
      await harness.render(createElement(SessionContextPanel, {
        summary: summary({ tokensUsed: 850, contextWindow: 1000, usageRatio: 0.85, compactionCount: 1 }),
        insights: {
          breakdown: { observedAt: "2026-09-22T10:00:00.000Z", tokensUsed: 800, systemTokens: 100, toolDefinitionsTokens: 50, conversationTokens: 650 },
          lastCompaction: { occurredAt: "2026-09-22T11:00:00.000Z", preCompactionTokens: null, postCompactionTokens: null, trigger: null },
          cacheExpiresAt: null,
        },
      }));
      const text = harness.dom.container.textContent;
      expect(text).toContain("older turns are being summarised in the background");
      expect(text).not.toContain("Instructions");
    } finally {
      await harness.cleanup();
    }
  });
});

function summary(overrides: Partial<SessionContextSummary>): SessionContextSummary {
  return {
    sessionId: "s", provider: "copilot", providerSessionId: null, updatedAt: "2026-09-22T12:00:00.000Z",
    currentModel: "model", latestBridgeTurnId: null, latestSnapshotAt: null, contextWindow: null, tokensUsed: null,
    tokensRemaining: null, usageRatio: null, modelUsage: null, snapshotCount: 1, compactionCount: 0,
    truncationCount: 0, shutdownCount: 0, ...overrides,
  };
}
