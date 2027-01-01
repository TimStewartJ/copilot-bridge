
import { randomUUID } from "node:crypto";
import type { AppContext } from "./app-context.js";
import { browserFailureAdvice, safeRecordBrowserSpan } from "./agent-browser.js";
import { agentBrowserMissingFailure, captureFinalBrowserState } from "./browser-automation.js";
import type { BrowserBrokerLease, BrowserContext } from "./browser-broker.js";
import { getBrowserRuntime } from "./browser-runtime.js";
import { openPage, pageReportText, reportPage, waitUntilStill, type PageReport } from "./browser-page-check.js";
import { joinFailureSections, toolFailure, toolFailureWithContext } from "./tool-results.js";
import { defineBridgeTool, registerBridgeToolDefinitions } from "./agent-tools-mcp/adapter.js";
import type { BridgeToolDefinition } from "./agent-tools-mcp/server.js";
import type { BridgeToolsMcpServer } from "./agent-tools-mcp/server.js";

function safeHost(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

function browserFetchFailure(
  summary: string,
  context: { url: string; selector?: string; commandOutput?: string },
  page: PageReport = {},
) {
  return toolFailureWithContext(summary, page, {
    // A failure reaches the agent as its text alone, so what the page turned out to be goes there.
    detail: pageReportText(page) ?? browserFailureAdvice(context.commandOutput ?? summary),
    sessionLog: joinFailureSections(
      `URL: ${context.url}`,
      context.selector ? `Selector: ${context.selector}` : undefined,
      summary,
    ),
  });
}

type BrowserFetchArgs = { url: string; selector?: string; context?: BrowserContext; reason?: string };

export function createBrowserFetchTools(ctx: AppContext): BridgeToolDefinition[] {
  const browserBroker = getBrowserRuntime(ctx).broker;
  return [
    defineBridgeTool("browser_fetch", {
      description:
        "Read a rendered accessibility snapshot. Confirm canonical results from web_search/browser_web_search or use instead " +
        "of web_fetch for JavaScript/SPAs, bot blocks or blank/broken content. Public (default) is signed out; cookies are kept and shared by all agents. " +
        "Use authenticated only if the page explicitly needs the dedicated signed-in Bridge profile; reason is required. " +
        "blocked means the site refused the page; pageText is all a nearly empty page says, for you to judge. Refs aren't reusable; use browser_exec within one call or browser_session_* " +
        "across calls, with explicit context. Use the browser skill only for unsupported low-level public workflows.",
      parameters: {
        type: "object" as const,
        properties: {
          url: {
            type: "string",
          },
          selector: {
            type: "string",
            description: "CSS selector to scope the snapshot.",
          },
          context: {
            type: "string",
            enum: ["public", "authenticated"],
          },
          reason: {
            type: "string",
          },
        },
        required: ["url"],
      },
      handler: async (args: BrowserFetchArgs) => {
        const url: string = args.url;
        const selector: string | undefined = args.selector;
        const context: BrowserContext = args.context ?? "public";
        if (context !== "public" && context !== "authenticated") {
          return toolFailure("context must be public or authenticated");
        }
        const reason = typeof args.reason === "string" ? args.reason.trim() : "";
        if (context === "authenticated" && !reason) {
          return toolFailure("reason is required for authenticated browser access");
        }
        const browserOpId = randomUUID();
        const urlHost = safeHost(url);
        const toolStart = Date.now();
        let success = false;
        let browserSession: string | undefined;

        const missing = await agentBrowserMissingFailure();
        if (missing) return missing;

        const runFlow = async (lease: BrowserBrokerLease) => {
          browserSession = lease.browserTarget.sessionName;
          const commandOptions = {
            telemetryStore: ctx.telemetryStore,
            toolName: "browser_fetch",
            browserOpId,
            browserTarget: lease.browserTarget,
            metadata: {
              urlHost,
              selectorPresent: !!selector,
              browserContext: context,
              publicSlot: lease.publicSlot,
              authenticatedReason: reason || undefined,
            },
          };

          const opened = await openPage(url, undefined, commandOptions);
          if (!opened.ok) {
            return browserFetchFailure(`Failed to open URL: ${opened.output.slice(0, 200)}`, {
              url,
              selector,
              commandOutput: opened.output,
            }, await reportPage(commandOptions));
          }
          await waitUntilStill(commandOptions);

          const page = await reportPage(commandOptions);
          const state = await captureFinalBrowserState({ url: true, title: true, snapshot: true, selector }, commandOptions);
          if (!state.snapshot.ok) {
            return browserFetchFailure(`Failed to capture page: ${state.snapshot.output.slice(0, 200)}`, {
              url,
              selector,
              commandOutput: state.snapshot.output,
            }, page);
          }

          success = true;
          return {
            ...page,
            url: state.url.ok ? state.url.output : url,
            title: state.title.ok ? state.title.output : undefined,
            snapshot: state.snapshot.output,
            context,
          };
        };

        try {
          return await browserBroker.withEphemeralContext(context, {
            browserOpId,
            toolName: "browser_fetch",
            metadata: {
              browserOpId,
              browserContext: context,
              authenticatedReason: reason || undefined,
              urlHost,
            },
          }, runFlow);
        } catch (err) {
          return browserFetchFailure(`Browser fetch failed: ${String(err).slice(0, 400)}`, {
            url,
            selector,
          });
        } finally {
          const duration = Date.now() - toolStart;
          safeRecordBrowserSpan(ctx.telemetryStore, "browser.tool.browser_fetch", duration, {
            browserOpId,
            browserSession,
            success,
            urlHost,
            selectorPresent: !!selector,
            browserContext: context,
            authenticatedReason: reason || undefined,
          });
          if (!success) {
            safeRecordBrowserSpan(ctx.telemetryStore, "browser.tool.browser_fetch.failed", duration, {
              browserOpId,
              browserSession,
              urlHost,
              browserContext: context,
            });
          }
        }
      },
    }),
  ];
}

export function registerBrowserFetchTools(server: BridgeToolsMcpServer, ctx: AppContext): void {
  registerBridgeToolDefinitions(server, createBrowserFetchTools(ctx));
}
