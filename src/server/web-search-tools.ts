// Browser web search (Google, Bing, DuckDuckGo); returns an a11y snapshot, not scraped selectors.

import { createHash, randomUUID } from "node:crypto";
import type { AppContext } from "./app-context.js";
import { safeRecordBrowserSpan } from "./agent-browser.js";
import { agentBrowserMissingFailure, captureFinalBrowserState } from "./browser-automation.js";
import type { BrowserBrokerLease } from "./browser-broker.js";
import { getBrowserRuntime } from "./browser-runtime.js";
import { openPage, pageReportText, reportPage, waitUntilStill } from "./browser-page-check.js";
import { joinFailureSections, toolFailure } from "./tool-results.js";
import { defineBridgeTool, registerBridgeToolDefinitions } from "./agent-tools-mcp/adapter.js";
import type { BridgeToolDefinition } from "./agent-tools-mcp/server.js";
import type { BridgeToolsMcpServer } from "./agent-tools-mcp/server.js";

function hasResults(snapshot: string): boolean {
  const linkCount = (snapshot.match(/^- link /gm) || []).length;
  const headingCount = (snapshot.match(/heading /gm) || []).length;
  return linkCount >= 3 && headingCount >= 2;
}

function queryFingerprint(query: string): string {
  return createHash("sha256").update(query).digest("hex").slice(0, 12);
}

const PROVIDER_COOLDOWN_MS = 15 * 60 * 1000;
const ALL_PROVIDERS_EXHAUSTED_GUIDANCE =
  "All browser web search providers failed to return usable results. Do not retry browser_web_search with the same or alternate queries; use a different research tool/source or ask the user for guidance.";
const ALL_PROVIDERS_COOLDOWN_GUIDANCE =
  "All browser web search providers refused this browser or are cooling down after they did. Do not retry browser_web_search until the cooldown expires; use a different research tool/source.";

interface SearchProvider {
  /** Names the provider in results and telemetry. */
  id: "google" | "bing" | "duckduckgo";
  label: string;
  resultsSelector?: string;
  getUrl: (query: string) => string;
}

interface SearchProviderSuccess {
  ok: true;
  source: string;
  query: string;
  url: string;
  snapshot: string;
}

interface SearchProviderFailure {
  ok: false;
  summary: string;
  refused: boolean;
}

const SEARCH_PROVIDERS: readonly SearchProvider[] = [
  {
    id: "google",
    label: "Google",
    resultsSelector: "#rso",
    getUrl: (query) => `https://www.google.com/search?q=${encodeURIComponent(query)}`,
  },
  {
    id: "bing",
    label: "Bing",
    resultsSelector: "#b_results",
    getUrl: (query) => `https://www.bing.com/search?q=${encodeURIComponent(query)}`,
  },
  {
    id: "duckduckgo",
    label: "DuckDuckGo",
    getUrl: (query) => `https://duck.com/?q=${encodeURIComponent(query)}&ia=web`,
  },
];

const providerCooldowns = new Map<SearchProvider["id"], number>();

function providerSpanName(provider: SearchProvider, suffix?: "failed" | "skipped"): string {
  return `browser.tool.browser_web_search.${provider.id}${suffix ? `.${suffix}` : ""}`;
}

function getProviderCooldownUntil(provider: SearchProvider, now = Date.now()): number | undefined {
  const cooldownUntil = providerCooldowns.get(provider.id);
  if (cooldownUntil === undefined) return undefined;
  if (cooldownUntil <= now) {
    providerCooldowns.delete(provider.id);
    return undefined;
  }
  return cooldownUntil;
}

function startProviderCooldown(provider: SearchProvider, now = Date.now()): number {
  const cooldownUntil = now + PROVIDER_COOLDOWN_MS;
  providerCooldowns.set(provider.id, cooldownUntil);
  return cooldownUntil;
}

function formatCooldownRemaining(cooldownUntil: number, now = Date.now()): string {
  const remainingSeconds = Math.max(1, Math.ceil((cooldownUntil - now) / 1000));
  if (remainingSeconds < 60) return `${remainingSeconds}s`;
  return `${Math.ceil(remainingSeconds / 60)}m`;
}

function cooldownSummary(provider: SearchProvider, cooldownUntil: number, now = Date.now()): string {
  return `${provider.label} is cooling down after it refused this browser. It will be skipped for ${formatCooldownRemaining(cooldownUntil, now)}.`;
}

function webSearchFailure(
  summary: string,
  context: { query: string; source?: string; priorFailure?: string },
) {
  return toolFailure(summary, {
    sessionLog: joinFailureSections(
      context.source ? `Search engine: ${context.source}` : undefined,
      `Query: ${context.query}`,
      context.priorFailure,
      summary,
    ),
  });
}

export function createWebSearchTools(ctx: AppContext): BridgeToolDefinition[] {
  const browserBroker = getBrowserRuntime(ctx).broker;
  return [
    defineBridgeTool("browser_web_search", {
      description:
        "Search the web using the public browser, which is not signed in to anything. Returns ranked search-engine results from Google with " +
        "automatic Bing and DuckDuckGo fallbacks. Use this when web_search is unavailable or failing, " +
        "or when direct browser-backed search-engine verification is specifically needed. " +
        "After identifying promising results, " +
        "follow up with browser_fetch when you need rendered-page confirmation or the canonical " +
        "source. Requires agent-browser to be installed.",
      parameters: {
        type: "object" as const,
        properties: {
          query: {
            type: "string",
            description: "The search query",
          },
        },
        required: ["query"],
      },
      handler: async (args: { query: string }) => {
        const query: string = args.query;
        const browserOpId = randomUUID();
        const queryHash = queryFingerprint(query);
        const queryLength = query.length;
        const toolStart = Date.now();
        let success = false;
        let source: string | undefined;
        let browserSession: string | undefined;

        const missing = await agentBrowserMissingFailure();
        if (missing) return missing;
        const runFlow = async (lease: BrowserBrokerLease) => {
          browserSession = lease.browserTarget.sessionName;
          const commandOptions = {
            telemetryStore: ctx.telemetryStore,
            toolName: "browser_web_search",
            browserOpId,
            browserTarget: lease.browserTarget,
            metadata: {
              queryHash,
              queryLength,
              browserContext: "public",
              publicSlot: lease.publicSlot,
            },
          };

          const providerTelemetry = (provider: SearchProvider, extra: Record<string, unknown> = {}) => ({
            browserOpId,
            browserSession: lease.browserTarget.sessionName,
            browserContext: "public",
            publicSlot: lease.publicSlot,
            queryHash,
            ...extra,
          });

          const recordFallback = (fromProvider: SearchProvider, toProvider: SearchProvider) => {
            console.log(`[browser] ${JSON.stringify({
              event: "browser_web_search.fallback",
              browserOpId,
              browserSession: lease.browserTarget.sessionName,
              browserContext: "public",
              publicSlot: lease.publicSlot,
              from: fromProvider.id,
              to: toProvider.id,
              queryHash,
              queryLength,
            })}`);
            safeRecordBrowserSpan(ctx.telemetryStore, "browser.tool.browser_web_search.fallback", 0, {
              browserOpId,
              browserSession: lease.browserTarget.sessionName,
              browserContext: "public",
              publicSlot: lease.publicSlot,
              from: fromProvider.id,
              to: toProvider.id,
              queryHash,
            });
          };

          const recordFailure = (
            provider: SearchProvider,
            duration: number,
            failureCode: string,
            extra: Record<string, unknown> = {},
          ) => {
            safeRecordBrowserSpan(ctx.telemetryStore, providerSpanName(provider, "failed"), duration, providerTelemetry(provider, {
              failureCode,
              ...extra,
            }));
          };

          const searchProvider = async (provider: SearchProvider): Promise<SearchProviderSuccess | SearchProviderFailure> => {
            const providerUrl = provider.getUrl(query);
            const providerStart = Date.now();
            const open = await openPage(providerUrl, undefined, commandOptions);
            if (!open.ok) {
              const refused = open.refused === true;
              recordFailure(provider, Date.now() - providerStart, refused ? "search.refused" : "navigation.open_failed");
              return {
                ok: false,
                refused,
                summary: joinFailureSections(
                  `Failed to open ${provider.label}: ${open.output.slice(0, 200)}`,
                  refused ? pageReportText(await reportPage(commandOptions)) : undefined,
                )!,
              };
            }

            await waitUntilStill(commandOptions);
            const { snapshot } = await captureFinalBrowserState({ snapshot: true, selector: provider.resultsSelector }, commandOptions);
            const providerDuration = Date.now() - providerStart;
            safeRecordBrowserSpan(ctx.telemetryStore, providerSpanName(provider), providerDuration, providerTelemetry(provider, {
              success: snapshot.ok && hasResults(snapshot.output),
            }));

            if (!snapshot.ok) {
              recordFailure(provider, providerDuration, "extraction.snapshot_failed");
              return {
                ok: false,
                refused: false,
                summary: `Failed to capture ${provider.label} results: ${snapshot.output.slice(0, 200)}`,
              };
            }

            if (!hasResults(snapshot.output)) {
              recordFailure(provider, providerDuration, "search.no_results");
              return {
                ok: false,
                refused: false,
                summary: `${provider.label} did not return recognizable search results.`,
              };
            }

            return {
              ok: true,
              source: provider.id,
              query,
              url: providerUrl,
              snapshot: snapshot.output,
            };
          };

          let priorFailure: string | undefined;
          let lastFailure: string | undefined;
          let lastAttemptedProvider: SearchProvider | undefined;
          let attemptedProviderCount = 0;
          let refusedCount = 0;
          let cooldownSkipCount = 0;

          const rememberFailure = (provider: SearchProvider, summary: string) => {
            if (lastFailure) priorFailure = joinFailureSections(priorFailure, lastFailure);
            lastFailure = summary;
          };

          for (const provider of SEARCH_PROVIDERS) {
            const cooldownUntil = getProviderCooldownUntil(provider);
            if (cooldownUntil !== undefined) {
              cooldownSkipCount += 1;
              const summary = cooldownSummary(provider, cooldownUntil);
              safeRecordBrowserSpan(ctx.telemetryStore, providerSpanName(provider, "skipped"), 0, providerTelemetry(provider, {
                reason: "cooldown",
                cooldownUntil: new Date(cooldownUntil).toISOString(),
                cooldownRemainingMs: Math.max(0, cooldownUntil - Date.now()),
              }));
              rememberFailure(provider, summary);
              continue;
            }

            if (lastAttemptedProvider) recordFallback(lastAttemptedProvider, provider);
            attemptedProviderCount += 1;
            const result = await searchProvider(provider);
            if (result.ok) {
              source = result.source;
              success = true;
              return result;
            }

            let summary = result.summary;
            if (result.refused) {
              refusedCount += 1;
              const cooldownUntil = startProviderCooldown(provider);
              summary = `${summary} ${provider.label} will be skipped for ${formatCooldownRemaining(cooldownUntil)}.`;
            }
            rememberFailure(provider, summary);
            lastAttemptedProvider = provider;
          }

          if (attemptedProviderCount === 0 && cooldownSkipCount === SEARCH_PROVIDERS.length) {
            return webSearchFailure(ALL_PROVIDERS_COOLDOWN_GUIDANCE, {
              query,
              priorFailure: joinFailureSections(priorFailure, lastFailure),
            });
          }
          if (
            attemptedProviderCount > 0
            && refusedCount === attemptedProviderCount
            && attemptedProviderCount + cooldownSkipCount === SEARCH_PROVIDERS.length
          ) {
            return webSearchFailure(ALL_PROVIDERS_COOLDOWN_GUIDANCE, {
              query,
              priorFailure: joinFailureSections(priorFailure, lastFailure),
            });
          }

          return webSearchFailure(ALL_PROVIDERS_EXHAUSTED_GUIDANCE, {
            query,
            priorFailure: joinFailureSections(priorFailure, lastFailure),
          });
        };

        try {
          return await browserBroker.withEphemeralContext("public", {
            browserOpId,
            toolName: "browser_web_search",
            metadata: {
              browserOpId,
              browserContext: "public",
              queryHash,
            },
          }, runFlow);
        } catch (err) {
          return webSearchFailure(`Search failed: ${String(err).slice(0, 400)}`, { query });
        } finally {
          const duration = Date.now() - toolStart;
          safeRecordBrowserSpan(ctx.telemetryStore, "browser.tool.browser_web_search", duration, {
            browserOpId,
            browserSession,
            success,
            source,
            queryHash,
            queryLength,
            browserContext: "public",
          });
          if (!success) {
            safeRecordBrowserSpan(ctx.telemetryStore, "browser.tool.browser_web_search.failed", duration, {
              browserOpId,
              browserSession,
              queryHash,
              browserContext: "public",
            });
          }
        }
      },
    }),
  ];
}

export function registerWebSearchTools(server: BridgeToolsMcpServer, ctx: AppContext): void {
  registerBridgeToolDefinitions(server, createWebSearchTools(ctx));
}
