import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CopilotUsageCostEstimate, CopilotUsageSummary } from "../../api";
import { COPILOT_USAGE_UNATTRIBUTED_MODEL } from "../../../shared/copilot-usage";
import { useCopilotUsageQuery } from "../../hooks/queries/useCopilotUsage";
import {
  createReactDomHarness,
  findAllByTag,
  getReactProps,
  type ReactDomHarness,
} from "../../test-react-harness";
import { CopilotUsageSection } from "./CopilotUsageSection";

vi.mock("../../hooks/queries/useCopilotUsage", () => ({
  useCopilotUsageQuery: vi.fn(),
}));

const NOW = "2026-05-01T12:00:00.000Z";

function createUsageTotals(overrides: Partial<CopilotUsageSummary["totals"]["unpricedTokens"]> = {}) {
  return {
    requests: 0,
    inputTokens: 0,
    uncachedInputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    meteredAiCredits: 0,
    meteredTokens: 0,
    ...overrides,
  };
}

function createCostEstimate(overrides: Partial<CopilotUsageCostEstimate> = {}): CopilotUsageCostEstimate {
  const costBreakdownUsd = {
    input: 0,
    cachedInput: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: 0,
    total: overrides.estimatedCostUsd ?? 0,
    ...overrides.costBreakdownUsd,
  };

  return {
    estimatedCostUsd: costBreakdownUsd.total,
    estimatedAiCredits: costBreakdownUsd.total / 0.01,
    costBreakdownUsd,
    billableOutputTokens: 0,
    reasoningPricingAssumption: "reasoning_tokens_priced_at_output_rate",
    ...overrides,
  };
}

function createUsageSummary(overrides: Partial<CopilotUsageSummary> = {}): CopilotUsageSummary {
  return {
    generatedAt: NOW,
    range: {
      key: "all",
      label: "All time",
      startAt: null,
      startDate: null,
    },
    index: {
      state: "idle",
      startedAt: NOW,
      completedAt: NOW,
      sessionsTotal: 0,
      sessionsProcessed: 0,
      sessionsUpdated: 0,
      sessionsFailed: 0,
      cachedSessions: 0,
      warning: null,
      error: null,
    },
    totals: {
      ...createUsageTotals(),
      ...createCostEstimate(),
      unpricedModelCount: 0,
      unpricedTokens: createUsageTotals(),
    },
    coverage: {
      sessionsSeen: 0,
      sessionsWithEvents: 0,
      sessionsIncluded: 0,
      sessionsSkipped: 0,
      skippedByReason: {
        no_events: 0,
        no_shutdown: 0,
        empty_model_metrics: 0,
        parse_error: 0,
      },
      earliestIncludedAt: null,
      latestIncludedAt: null,
      earliestSkippedAt: null,
      latestSkippedAt: null,
    },
    models: [],
    days: [],
    sessions: [],
    unpricedModels: [],
    deferWorkers: {
      capturedRuns: 0,
      parentSessions: 0,
      retentionDays: 90,
      ...createUsageTotals(),
    },
    ...overrides,
  };
}

function renderSection(summary: CopilotUsageSummary): string {
  vi.mocked(useCopilotUsageQuery).mockReturnValue({
    data: summary,
    error: null,
    isLoading: false,
    refresh: vi.fn(),
  } as any);
  return renderToStaticMarkup(createElement(CopilotUsageSection));
}

beforeEach(() => {
  vi.mocked(useCopilotUsageQuery).mockReset();
});

describe("CopilotUsageSection", () => {
  it("shows background indexing progress and requests aggregate-only usage", () => {
    const html = renderSection(createUsageSummary({
      index: {
        state: "scanning",
        startedAt: NOW,
        completedAt: null,
        sessionsTotal: 100,
        sessionsProcessed: 25,
        sessionsUpdated: 20,
        sessionsFailed: 0,
        cachedSessions: 20,
        warning: null,
        error: null,
      },
    }));

    expect(html).toContain("Indexing local usage in the background");
    expect(html).toContain("Checked 25 of 100 sessions");
    expect(vi.mocked(useCopilotUsageQuery)).toHaveBeenCalledWith({ includeSessions: false, range: "all" });
  });

  it("shows the chat's starting model and the concrete models that used it", () => {
    const model = {
      ...createUsageTotals({ requests: 1, outputTokens: 20, totalTokens: 20 }),
      ...createCostEstimate({ estimatedCostUsd: 0.4 }),
      model: "gpt-6-astra",
      sessions: 1,
      pricingKey: "gpt-6-astra",
      pricedAs: "gpt-6-astra",
      pricingStatus: "exact" as const,
      normalizedPricingModel: "gpt-6-astra",
    };
    const unpricedModel = {
      ...createUsageTotals({ requests: 7, outputTokens: 70, totalTokens: 70 }),
      ...createCostEstimate(),
      model: "example-unpriced-model",
      sessions: 3,
      pricingKey: null,
      pricedAs: null,
      pricingStatus: "unpriced" as const,
      normalizedPricingModel: null,
    };
    const html = renderSection(createUsageSummary({
      chatModels: [{
        selection: { model: "auto", reasoningEffort: "max" },
        sessions: 1,
        ...createUsageTotals({ requests: 1, outputTokens: 20, totalTokens: 20 }),
        ...createCostEstimate({ estimatedCostUsd: 0.4 }),
        models: [model],
      }, {
        selection: { model: "example-unpriced-model", contextTier: "long_context" },
        sessions: 3,
        ...createUsageTotals({ requests: 7, outputTokens: 70, totalTokens: 70 }),
        ...createCostEstimate(),
        models: [unpricedModel],
      }],
    }));

    expect(html).toContain("By chat model at start");
    expect(html).toContain("auto · max");
    expect(html).toContain("example-unpriced-model · Long context");
    expect(html).toContain("gpt-6-astra");
    expect(html).toContain("<span>1 chat</span><span>$0.40 est.</span><span>1 request</span>");
    expect(html).toContain("<span>3 chats</span><span>Unpriced</span><span>7 requests</span>");
  });

  it("shows a partial indexing warning while keeping cached usage visible", () => {
    const warning = "1 local Copilot usage session failed to index. Cached results were retained when available.";
    const html = renderSection(createUsageSummary({
      index: {
        state: "idle",
        startedAt: NOW,
        completedAt: NOW,
        sessionsTotal: 3,
        sessionsProcessed: 3,
        sessionsUpdated: 2,
        sessionsFailed: 1,
        cachedSessions: 2,
        warning,
        error: null,
      },
    }));

    expect(html).toContain(warning);
    expect(html).toContain("Total tokens");
  });

  it("renders estimated cost and unpriced model diagnostics", () => {
    const pricedTotals = createUsageTotals({
      requests: 3,
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 1_000_000,
      reasoningTokens: 1_000_000,
      totalTokens: 5_000_000,
    });

    const unpricedTotals = createUsageTotals({
      requests: 1,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 5,
      cacheWriteTokens: 10,
      reasoningTokens: 25,
      totalTokens: 190,
    });
    const pricedCost = createCostEstimate({
      estimatedCostUsd: 32.75,
      estimatedAiCredits: 3_275,
      billableOutputTokens: 2_000_000,
      costBreakdownUsd: {
        input: 2.5,
        cachedInput: 0.25,
        cacheWrite: 0,
        output: 15,
        reasoning: 15,
        total: 32.75,
      },
    });

    const html = renderSection(createUsageSummary({
      totals: {
        ...createUsageTotals({
          requests: 4,
          inputTokens: 1_000_100,
          outputTokens: 1_000_050,
          cacheReadTokens: 1_000_005,
          cacheWriteTokens: 1_000_010,
          reasoningTokens: 1_000_025,
          totalTokens: 5_000_190,
        }),
        ...createCostEstimate({
          estimatedCostUsd: 32.75,
          estimatedAiCredits: 3_275,
          billableOutputTokens: 2_000_075,
          costBreakdownUsd: pricedCost.costBreakdownUsd,
        }),
        unpricedModelCount: 1,
        unpricedTokens: unpricedTotals,
      },
      coverage: {
        sessionsSeen: 1,
        sessionsWithEvents: 1,
        sessionsIncluded: 1,
        sessionsSkipped: 0,
        skippedByReason: {
          no_events: 0,
          no_shutdown: 0,
          empty_model_metrics: 0,
          parse_error: 0,
        },
        earliestIncludedAt: NOW,
        latestIncludedAt: NOW,
        earliestSkippedAt: null,
        latestSkippedAt: null,
      },
      models: [
        {
          model: "gpt-5.4",
          sessions: 1,
          ...pricedTotals,
          ...pricedCost,
          pricingKey: "gpt-5.4",
          pricedAs: "gpt-5.4",
          pricingStatus: "exact",
          normalizedPricingModel: "gpt-5.4",
        },
        {
          model: "unknown-model",
          sessions: 1,
          ...unpricedTotals,
          ...createCostEstimate({ billableOutputTokens: 75 }),
          pricingKey: null,
          pricedAs: null,
          pricingStatus: "unpriced",
          normalizedPricingModel: "unknown-model",
        },
      ],
      unpricedModels: [
        {
          model: "unknown-model",
          sessions: 1,
          ...unpricedTotals,
          pricingKey: null,
          pricedAs: null,
          pricingStatus: "unpriced",
          normalizedPricingModel: "unknown-model",
        },
      ],
    }));

    const text = html.replace(/<!-- -->/g, "");

    expect(text).toContain("Estimated cost");
    expect(text).toContain("32.75");
    expect(text).toContain("3,275");
    expect(text).toContain("Metered cost");
    expect(text).toContain("No GitHub metering in this range");
    expect(text).toContain("Unknown pricing excluded from cost totals");
    expect(text).toContain("No price card for 1 model");
    expect(text).toContain("Unpriced tokens");
    expect(text).toContain("unknown-model");
    expect(text).toContain("Price card matched");
    expect(text).toContain("Unpriced");
  });

  it("shows retained deferred-worker metering separately", () => {
    const html = renderSection(createUsageSummary({
      deferWorkers: {
        capturedRuns: 4,
        parentSessions: 2,
        retentionDays: 90,
        ...createUsageTotals({
          requests: 4,
          inputTokens: 1_000,
          outputTokens: 100,
          totalTokens: 1_100,
          meteredAiCredits: 12.5,
          meteredTokens: 1_100,
        }),
      },
    })).replace(/<!-- -->/g, "");

    expect(html).toContain("Trigger workers");
    expect(html).toContain("Included in the totals above.");
    expect(html).toContain("Kept for 90 days");
    expect(html).toContain("Captured runs");
    expect(html).toContain("Chats");
    expect(html).toContain("12.5");
    expect(html).toContain("$0.13");
    expect(html).toContain("1,100");
  });

  it("shows unattributed GitHub metering separately from estimated model credits", () => {
    const html = renderSection(createUsageSummary({
      totals: {
        ...createUsageTotals({
          inputTokens: 100,
          totalTokens: 100,
          meteredAiCredits: 223.45,
          meteredTokens: 100,
        }),
        ...createCostEstimate(),
        unpricedModelCount: 0,
        unpricedTokens: createUsageTotals(),
      },
      coverage: {
        sessionsSeen: 1,
        sessionsWithEvents: 1,
        sessionsIncluded: 1,
        sessionsSkipped: 0,
        skippedByReason: {
          no_events: 0,
          no_shutdown: 0,
          empty_model_metrics: 0,
          parse_error: 0,
        },
        earliestIncludedAt: NOW,
        latestIncludedAt: NOW,
        earliestSkippedAt: null,
        latestSkippedAt: null,
      },
      models: [
        {
          model: "gpt-5.4",
          sessions: 1,
          ...createUsageTotals({
            inputTokens: 100,
            totalTokens: 100,
            meteredAiCredits: 100,
            meteredTokens: 100,
          }),
          ...createCostEstimate(),
          pricingKey: "gpt-5.4",
          pricedAs: "gpt-5.4",
          pricingStatus: "exact",
          normalizedPricingModel: "gpt-5.4",
        },
        {
          model: COPILOT_USAGE_UNATTRIBUTED_MODEL,
          sessions: 1,
          ...createUsageTotals({ meteredAiCredits: 123.45 }),
          ...createCostEstimate(),
          pricingKey: null,
          pricedAs: null,
          pricingStatus: "unpriced",
          normalizedPricingModel: "unattributed",
        },
      ],
    }));
    const text = html.replace(/<!-- -->/g, "");

    expect(text).toContain("Metered credits");
    expect(text).toContain(COPILOT_USAGE_UNATTRIBUTED_MODEL);
    expect(text).toContain("123.45");
    expect(text).toContain("Not model-attributed");
    expect(text).toContain("metered total only");
    expect(text).not.toContain("Unknown pricing excluded from cost totals");
  });

  it("labels partial metering and keeps a recorded zero separate from no recording", () => {
    const partial = renderSection(createUsageSummary({ totals: {
      ...createUsageSummary().totals, totalTokens: 1000, meteredTokens: 250, meteredAiCredits: 12.5,
    } })).replace(/<!-- -->/g, "");
    expect(partial).toContain("covers 25% of tokens in range");
    expect(partial).toContain("SDK-reported");
    expect(partial).not.toContain("Billed by GitHub");
    const free = renderSection(createUsageSummary({ totals: {
      ...createUsageSummary().totals, totalTokens: 1000, meteredTokens: 1000, meteredAiCredits: 0,
    } }));
    expect(free).not.toContain("No GitHub metering in this range");
    expect(free).toContain("$0.00");
  });

  it("does not require a token count to display unattributed SDK credits", () => {
    const html = renderSection(createUsageSummary({ totals: {
      ...createUsageSummary().totals, totalTokens: 0, meteredTokens: 0, meteredAiCredits: 223.45,
    } }));
    expect(html).toContain("$2.23");
    expect(html).toContain("Token coverage not recorded");
    expect(html).not.toContain("No GitHub metering in this range");
  });

});

describe("CopilotUsageSection range buttons", () => {
  let harness: ReactDomHarness | null = null;

  function getHarness() {
    if (!harness) throw new Error("CopilotUsageSection harness not initialized");
    return harness;
  }

  beforeEach(async () => {
    vi.mocked(useCopilotUsageQuery).mockReset();
    vi.mocked(useCopilotUsageQuery).mockReturnValue({
      data: createUsageSummary(),
      error: null,
      isLoading: false,
      refresh: vi.fn(),
    } as any);
    harness = await createReactDomHarness();
  });

  afterEach(async () => {
    await harness?.cleanup();
    harness = null;
  });

  it("reports a failed refresh while keeping the last successful summary", async () => {
    const refresh = vi.fn().mockRejectedValue(new Error("Usage service offline"));
    await getHarness().render(createElement(CopilotUsageSection));
    const previous = vi.mocked(useCopilotUsageQuery).mock.results.at(-1);
    if (!previous || previous.type !== "return") throw new Error("Initial usage query was not rendered");
    vi.mocked(useCopilotUsageQuery).mockReturnValue({
      ...previous.value,
      data: createUsageSummary(), error: null, refresh,
      isError: false, isPending: false, isLoading: false, isLoadingError: false,
      isRefetchError: false, isSuccess: true, isPlaceholderData: false, status: "success",
    });
    await getHarness().render(createElement(CopilotUsageSection));
    const button = findAllByTag(getHarness().dom.container, "BUTTON").find((candidate) => candidate.textContent === "Refresh");
    await getHarness().act(async () => getReactProps(button)?.onClick?.());
    expect(refresh).toHaveBeenCalledOnce();
    expect(getHarness().dom.container.textContent).toContain("Last refresh failed: Usage service offline");
    expect(getHarness().dom.container.textContent).toContain("Total tokens");
  });

  it("lists the top 10 rows of each list until its Show all is pressed", async () => {
    const name = (prefix: string, index: number) => `${prefix}-${String(index + 1).padStart(2, "0")}`;
    const totals = createUsageTotals({ requests: 1, totalTokens: 10 });
    vi.mocked(useCopilotUsageQuery).mockReturnValue({
      data: createUsageSummary({
        coverage: { ...createUsageSummary().coverage, sessionsIncluded: 12 },
        models: Array.from({ length: 12 }, (_, index) => ({
          ...totals, ...createCostEstimate(), model: name("model", index), sessions: 1,
          pricingKey: null, pricedAs: null, pricingStatus: "exact" as const, normalizedPricingModel: null,
        })),
        chatModels: Array.from({ length: 11 }, (_, index) => ({
          selection: { model: name("start", index) }, sessions: 1, ...totals, ...createCostEstimate(), models: [],
        })),
      }),
      error: null,
      isLoading: false,
      refresh: vi.fn(),
    } as any);
    await getHarness().render(createElement(CopilotUsageSection));
    const text = () => getHarness().dom.container.textContent ?? "";
    expect(text()).toContain("model-10");
    expect(text()).not.toContain("model-11");
    expect(text()).toContain("start-10");
    expect(text()).not.toContain("start-11");

    for (const label of ["Show all 12", "Show all 11"]) {
      const button = findAllByTag(getHarness().dom.container, "BUTTON").find((node) => node.textContent === label);
      await getHarness().act(async () => getReactProps(button)?.onClick?.());
    }
    expect(text()).toContain("model-12");
    expect(text()).toContain("start-11");
    expect(findAllByTag(getHarness().dom.container, "BUTTON").filter((node) => node.textContent === "Show fewer")).toHaveLength(2);
  });

  it("requeries usage for the picked window", async () => {
    await getHarness().render(createElement(CopilotUsageSection));
    expect(vi.mocked(useCopilotUsageQuery).mock.calls.at(-1)?.[0]).toEqual({
      includeSessions: false,
      range: "all",
    });

    const allTime = findAllByTag(harness?.dom.container, "BUTTON").find((node) => node.textContent === "All time");
    expect(allTime?.getAttribute("aria-pressed")).toBe("true");
    const button = findAllByTag(harness?.dom.container, "BUTTON")
      .find((candidate: any) => candidate.textContent === "28 days");
    expect(button).toBeTruthy();

    await getHarness().act(async () => {
      getReactProps(button)?.onClick?.({});
    });

    expect(vi.mocked(useCopilotUsageQuery).mock.calls.at(-1)?.[0]).toEqual({
      includeSessions: false,
      range: "28d",
    });
    expect(button.getAttribute("aria-pressed")).toBe("true");
  });
});
