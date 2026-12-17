import { useMemo, useState, type ReactNode } from "react";
import type { ChatEntry, McpLoginResponse, McpServerStatus, SessionToolReadinessSnapshot, SessionUsageMetrics } from "../api";
import type { SessionContextResponse, SessionContextSummary } from "../../shared/session-context.js";
import { Activity, AlertTriangle, CheckCircle2, ChevronDown, Loader2, Plug, XCircle } from "lucide-react";
import { getContextPressure, getSummaryMetrics, summarizeContext } from "./SessionContextHelpers";
import SessionContextPanel from "./SessionContextPanel";
import { mcpObservationLabel, mcpObservationTitle, recentToolFailures } from "./mcp-status-display";
import { DS, cx } from "../design/tokens";
import { Button, Details, Notice } from "../design/primitives";
import { formatUsageUsd } from "../lib/usage-presentation";

interface McpStatusBarProps {
  chatEntries?: ChatEntry[];
  context?: SessionContextResponse | null;
  contextError?: string | null;
  contextLoading?: boolean;
  liveContextSummary?: SessionContextSummary | null;
  sessionCostLoading?: boolean;
  sessionCostUsd?: number | null;
  sessionCostError?: string;
  /** Live SDK counters for the loaded session: messages, model calls, tokens, code changes. */
  sessionUsage?: SessionUsageMetrics | null;
  sessionUsageUpdatedAt?: number;
  /** On a routed model (Copilot Fusion) the meter follows the window its last step used. */
  routedModel?: boolean;
  onAuthenticate?: (serverName: string, options?: { forceReauth?: boolean }) => Promise<McpLoginResponse>;
  onRefresh?: () => Promise<void>;
  servers: McpServerStatus[];
  toolReadiness?: SessionToolReadinessSnapshot;
  statusError?: string;
  statusState: "loading" | "ready" | "error" | "stale";
  /** The session and its model; shown even with nothing to report. */
  leading?: ReactNode;
  /** Actions that belong to the session, such as opening its plan. */
  actions?: ReactNode;
  /** An action inside Session details, available even without live metrics. */
  detailAction?: ReactNode;
  /** Context-management actions shown inside the Context window section. */
  contextActions?: ReactNode;
  /** Extra records shown in the details panel, such as a finished model comparison. */
  records?: ReactNode;
}

const MCP_STATUS_DISPLAY = {
  connected: { label: "Connected", icon: CheckCircle2, className: "text-success" },
  failed: { label: "Failed", icon: XCircle, className: "text-error" },
  "needs-auth": { label: "Needs sign-in", icon: AlertTriangle, className: "text-warning" },
  pending: { label: "Connecting...", icon: Loader2, className: "text-warning animate-spin" },
  disabled: { label: "Disabled", icon: XCircle, className: "text-text-muted" },
  not_configured: { label: "Not configured", icon: XCircle, className: "text-text-muted" },
  unknown: { label: "Unknown", icon: AlertTriangle, className: "text-warning" },
} satisfies Record<McpServerStatus["status"], { label: string; icon: typeof CheckCircle2; className: string }>;

export default function McpStatusBar({
  chatEntries,
  context,
  contextError,
  contextLoading,
  liveContextSummary,
  sessionCostLoading,
  sessionCostUsd,
  sessionCostError,
  sessionUsage,
  sessionUsageUpdatedAt,
  routedModel = false,
  onAuthenticate,
  onRefresh,
  servers,
  toolReadiness,
  statusError,
  statusState,
  leading,
  actions,
  records,
  detailAction,
  contextActions,
}: McpStatusBarProps) {
  const [authenticatingServer, setAuthenticatingServer] = useState<string | null>(null);
  const [authLinks, setAuthLinks] = useState<Record<string, string>>({});
  const [authErrors, setAuthErrors] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState(false);
  const toolFailures = useMemo(() => recentToolFailures(chatEntries), [chatEntries]);

  const summary = context?.summary || liveContextSummary
    ? ({ ...(context?.summary ?? {}), ...(liveContextSummary ?? {}) } as SessionContextSummary)
    : null;
  const capabilities = context?.capabilities;
  const hasContextSignal = Boolean(contextLoading || contextError || summary || sessionUsage?.contextInfo);
  const hasMcpSignal = statusState !== "ready" || servers.length > 0 || Boolean(toolReadiness);
  const hasSessionCostSignal = Boolean(sessionCostLoading || sessionCostError || sessionCostUsd !== undefined);
  const hasSignals = hasMcpSignal || hasContextSignal || hasSessionCostSignal || toolFailures.length > 0;
  const hasDetails = hasSignals || !!detailAction;
  if (!hasDetails && !leading && !actions) return null;

  const connected = servers.filter((s) => s.status === "connected").length;
  const needsAuth = servers.filter((s) => s.status === "needs-auth").length;
  const failed = servers.filter((s) => s.status === "failed").length;
  const pending = servers.filter((s) => s.status === "pending").length;
  const unknown = servers.filter((s) => s.status === "unknown").length;
  const hasProblem = failed > 0 || needsAuth > 0;
  const budgetChangedAt = sessionUsage?.budgetChangedAt;
  const contextSummary = summarizeContext(summary, capabilities, contextLoading, contextError, sessionUsage?.contextInfo, sessionUsageUpdatedAt, routedModel, budgetChangedAt);
  const contextMetrics = getSummaryMetrics(summary, sessionUsage?.contextInfo, sessionUsageUpdatedAt, routedModel, budgetChangedAt);
  const contextPressure = contextError ? "room" : getContextPressure(
    contextMetrics.percent, contextMetrics.compactionPercent, contextMetrics.blockingPercent,
  );
  const sessionCostLabel = sessionCostUsd != null ? formatUsageUsd(sessionCostUsd)
    : sessionCostError ? "unavailable" : sessionCostLoading ? "..." : "Not recorded";
  const statusSummary = statusState === "loading"
    ? "MCP loading"
    : statusState === "error"
      ? "MCP status unavailable"
      : `MCP ${connected}/${servers.length}`;

  const startAuth = async (serverName: string, forceReauth = false) => {
    if (!onAuthenticate) return;
    setAuthenticatingServer(serverName);
    setAuthErrors((current) => {
      const { [serverName]: _removed, ...rest } = current;
      return rest;
    });
    try {
      const result = await onAuthenticate(serverName, { forceReauth });
      if (result.authorizationUrl) {
        setAuthLinks((current) => ({ ...current, [serverName]: result.authorizationUrl! }));
      } else {
        setAuthLinks((current) => {
          const { [serverName]: _removed, ...rest } = current;
          return rest;
        });
        await onRefresh?.();
      }
    } catch (err) {
      setAuthErrors((current) => ({
        ...current,
        [serverName]: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      setAuthenticatingServer(null);
    }
  };

  const mcpNeedsAttention = hasProblem || statusState !== "ready" || pending > 0 || unknown > 0;
  const toolsNeedAttention = Boolean(toolReadiness && toolReadiness.state !== "ready");
  const hasHeaderAttention = mcpNeedsAttention || toolFailures.length > 0
    || toolReadiness?.state === "initializing" || toolReadiness?.state === "failed";
  // In a narrow pane, problems take priority; the figures stay in Session details.
  const wideOnly = leading ? "@max-[40rem]/chat-header:hidden" : undefined;
  const metricClass = cx("flex", hasHeaderAttention && wideOnly);

  return (
    <div className="@container/chat-header shrink-0 border-b border-border">
      <div className={cx(DS.layout.headerBar, "flex-wrap gap-y-0")}>
        {leading && <div className="flex min-w-0 grow basis-28 items-center gap-2">{leading}</div>}
        {actions}
        {hasDetails && (
          <button
            type="button"
            aria-label="Session details"
            title="Session details"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            className={cx(
              "-mr-1.5 flex min-h-10 min-w-0 items-center gap-2 rounded-md px-1.5 py-1 transition-colors hover:bg-bg-hover/60 md:min-h-6",
              DS.focus,
              leading ? "ml-auto max-w-full" : "flex-1 justify-between",
            )}
          >
            <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 tabular-nums">
              {!hasSignals && "Details"}
              {hasMcpSignal && <span className={cx("flex items-center gap-1.5", !mcpNeedsAttention && wideOnly)} title={`${connected} of ${servers.length} MCP servers connected`}>
                <Plug size={12} className="text-text-faint" />
                <span>
                  {statusSummary}
                  {pending > 0 && <Loader2 size={10} className="ml-1 inline animate-spin" aria-label={`${pending} connecting`} />}
                  {statusState === "stale" && <span className="text-warning ml-1">stale</span>}
                </span>
              </span>}
              {toolReadiness?.state === "initializing" && <span role="status">Tools initializing...</span>}
              {toolReadiness?.state === "failed" && <span className="text-warning">Tool initialization failed</span>}
              {hasProblem && (
                <span className={`flex items-center gap-0.5 ${failed > 0 ? "text-error" : "text-warning"}`}>
                  <AlertTriangle size={10} />
                  {[failed > 0 && `${failed} failed`, needsAuth > 0 && `${needsAuth} sign-in`].filter(Boolean).join(", ")}
                </span>
              )}
              {toolFailures.length > 0 && (
                <span className="flex items-center gap-1 text-warning">
                  <AlertTriangle size={10} aria-hidden="true" />
                  {toolFailures.length} tool issue{toolFailures.length === 1 ? "" : "s"}
                </span>
              )}
              {hasContextSignal && <span
                className={cx(
                  metricClass,
                  "items-center gap-1.5",
                  contextPressure === "blocking" ? DS.tone.danger : contextPressure === "compacting" ? DS.tone.warning : "text-text-secondary",
                )}
                title={contextPressure === "room" ? "Context window in use" : "Context window is past the automatic compaction point"}
              >
                {contextMetrics.percent !== undefined && !contextError ? (
                  <span aria-hidden="true" className="h-1.5 w-6 overflow-hidden rounded-full bg-bg-hover">
                    <span
                      className={cx(
                        "block h-full",
                        contextPressure === "blocking" ? "bg-error" : contextPressure === "compacting" ? "bg-warning" : "bg-text-secondary",
                      )}
                      style={{ width: `${contextMetrics.percent}%` }}
                    />
                  </span>
                ) : <Activity size={12} className="text-text-faint" />}
                <span><span className={wideOnly}>Context </span>{contextSummary}</span>
              </span>}
              {hasSessionCostSignal && (
                <span
                  className={cx(metricClass, "items-center gap-1 text-text-secondary")}
                  title="SDK-reported cost for this session, not an invoice"
                >
                  <span className={wideOnly}>Cost </span>{sessionCostLabel}
                  {sessionCostError && <AlertTriangle size={10} className="text-warning" aria-label="Cost refresh failed" />}
                </span>
              )}
            </span>
            <ChevronDown size={12} aria-hidden="true" className={cx("shrink-0 text-text-faint transition-transform duration-150", expanded && "rotate-180")} />
          </button>
        )}
      </div>

      {expanded && hasDetails && (
        <div data-session-details="" className={cx("w-full min-w-0 max-h-[min(70vh,640px)] overflow-y-auto px-3 pb-3 pt-1 space-y-3 sm:px-4", DS.motion.reveal)}>
          {detailAction}
          {(hasContextSignal || hasSessionCostSignal) && (
            <SessionContextPanel
              capabilities={capabilities}
              provider={context?.provider}
              error={contextError}
              loading={contextLoading}
              summary={summary}
              insights={context?.insights}
              usage={sessionUsage}
              usageUpdatedAt={sessionUsageUpdatedAt}
              routedModel={routedModel}
              cost={hasSessionCostSignal
                ? { label: sessionCostLabel, error: sessionCostError, hasPrevious: sessionCostUsd != null }
                : undefined}
              actions={contextActions}
            />
          )}
          {records}
          {toolFailures.length > 0 && (
            <Details open label="Recent tool failures" tone="warning">
              <div className="space-y-2 text-xs leading-relaxed text-text-muted">
                {toolFailures.map(({ name, failure }) => (
                  <p key={name}><span className="font-medium text-text-primary">{name}: {failure.category}</span><br />{failure.guidance}</p>
                ))}
              </div>
            </Details>
          )}
          {hasMcpSignal && <Details
            key={mcpNeedsAttention || toolsNeedAttention ? "attention" : "healthy"}
            open={mcpNeedsAttention || toolsNeedAttention}
            label="MCP servers"
            detail={`${connected}/${servers.length} connected`}
          >
            {onRefresh && (
              <div className="mb-2 flex justify-end">
                <Button size="sm" variant="ghost" onClick={() => void onRefresh()}>Refresh</Button>
              </div>
            )}
            {/* Loaded tools are normal and go unsaid; only loading or failure is news. */}
            {toolReadiness && toolReadiness.state !== "ready" && (
              <div
                className="mb-2 text-xs text-text-muted"
                role={toolReadiness.state === "failed" ? "alert" : "status"}
                title={`Started: ${toolReadiness.startedAt}${toolReadiness.completedAt ? `; completed: ${toolReadiness.completedAt}` : ""}`}
              >
                <p>{toolReadiness.state === "initializing"
                  ? "Loading tool definitions..."
                  : "Tool initialization failed. Reload this session to retry."}</p>
                {toolReadiness.error && <p className="break-words text-error">{toolReadiness.error}</p>}
              </div>
            )}
            {statusState === "loading" ? (
              <p className="flex items-center gap-1.5 text-xs text-text-muted" role="status">
                <Loader2 size={12} className="animate-spin" />
                Loading servers...
              </p>
            ) : statusState === "error" || statusState === "stale" ? (
              <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-error" role="alert">
                <AlertTriangle size={12} />
                <span>{statusError || "MCP server status could not be loaded."}</span>
                {onRefresh && <Button size="sm" variant="danger" onClick={() => void onRefresh()}>Retry</Button>}
              </div>
            ) : null}
            {servers.length > 0 ? (
              <div className="space-y-1">
                {servers.map((server) => {
                  const { icon: Icon, label, className } = MCP_STATUS_DISPLAY[server.status] ?? MCP_STATUS_DISPLAY.unknown;
                  return (
                  <div key={server.name} className="flex flex-wrap items-center gap-2 text-xs py-0.5">
                    <Icon size={12} className={className} />
                    <span className="font-medium text-text-primary">{server.name}</span>
                    <span className="text-text-muted">{label}</span>
                    <span
                      className="basis-full pl-5 text-text-faint"
                      title={mcpObservationTitle(server)}
                    >{mcpObservationLabel(server)}</span>
                    {server.status === "needs-auth" && onAuthenticate && (
                      <>
                        <Button
                          size="sm"
                          className="ml-auto"
                          onClick={() => void startAuth(server.name)}
                          disabled={authenticatingServer === server.name}
                        >
                          {authenticatingServer === server.name ? "Starting..." : "Start sign-in"}
                        </Button>
                        {authLinks[server.name] && (
                          <>
                            <a
                              href={authLinks[server.name]}
                              target="_blank"
                              rel="noopener noreferrer"
                              className={cx(DS.button.base, DS.button.size.sm, DS.button.variant.secondary)}
                            >
                              Open sign-in
                            </a>
                            {onRefresh && <Button size="sm" variant="ghost" onClick={() => void onRefresh()}>Check status</Button>}
                          </>
                        )}
                      </>
                    )}
                    {server.error && (
                      <span className="basis-full break-words pl-5 text-error" title={server.error}>
                        {server.error}
                      </span>
                    )}
                    {authErrors[server.name] && (
                      <span className="basis-full pl-5 text-error" title={authErrors[server.name]}>
                        {authErrors[server.name]}
                      </span>
                    )}
                  </div>
                  );
                })}
              </div>
            ) : statusState === "ready" ? (
              <p className="text-xs text-text-muted">No MCP servers reported for this session.</p>
            ) : null}
          </Details>}
        </div>
      )}
    </div>
  );
}
