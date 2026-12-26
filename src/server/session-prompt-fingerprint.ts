import { createHash } from "node:crypto";
import { isRecord } from "../shared/is-record.js";
import type {
  PromptCacheBreakReasonCategory,
  SessionContextAttribution,
  SessionContextCacheBreakSummary,
} from "../shared/session-context.js";
import type { McpServerConfig } from "./mcp-config.js";
import type { TelemetryStore } from "./telemetry-store.js";

const processStartedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();
export const promptProcessMetadata = { processStartedAt, processId: process.pid };

const CACHE_BREAK_REASONS: ReadonlyMap<string, PromptCacheBreakReasonCategory> = new Map(
  ([
    "ttl_expired", "tools_changed", "history_rewritten", "system_prompt_changed",
    "model_changed", "cache_config_changed",
  ] satisfies PromptCacheBreakReasonCategory[]).map((reason) => [reason, reason]),
);
const CACHE_BREAK_IDENTIFIER_FIELDS = [
  ["toolsAdded", "Added"],
  ["toolsRemoved", "Removed"],
  ["toolsRedefined", "Redefined"],
  ["systemSegmentsChanged", "System"],
  ["cacheConfigChangedFields", "Cache"],
] as const;
const CACHE_BREAK_INT_FIELDS = [
  "survivedTokens", "frontierTokens", "shortfallTokens", "excessTokens",
  "rewriteMessageIndex", "rewriteIndexLowerBound", "rewriteTokenOffset",
] as const;
const CACHE_BREAK_BOOL_FIELDS = [
  "toolsReordered", "rewriteIndexExact", "rewriteIsInsertion", "rewriteExplainsShortfall",
] as const;
const CACHE_BREAK_REWRITE_STRING_FIELDS = ["rewriteShape", "rewriteRole"] as const;
const CACHE_BREAK_REWRITE_LIST_FIELDS = [
  "rewriteSource", "rewritePartKinds", "rewritePreviousPartKinds", "rewriteChangedFields",
] as const;
const WARM_CACHE_MIN_INPUT_TOKENS = 50_000;

/** Max gap for judging a cache warm when the provider gives no valid expiry. */
export const WARM_CACHE_FALLBACK_MAX_GAP_MS = 60_000;
/** Minimum input size ratio to avoid treating context shrinkage as a warm drop. */
export const WARM_CACHE_FALLBACK_MIN_SIZE_RATIO = 0.75;
/** Exclusive upper bound on the token shortfall of a suppressed unknown break. */
export const CACHE_BREAK_NOISE_MAX_SHORTFALL_TOKENS = 5_000;
/** Inclusive lower bound on the retention ratio of a suppressed unknown break. */
export const CACHE_BREAK_NOISE_MIN_RETENTION_RATIO = 0.9;

export function safePromptCorrelationId(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value) ? value : undefined;
}

function cacheBreakReason(value: unknown): PromptCacheBreakReasonCategory {
  return (typeof value === "string" ? CACHE_BREAK_REASONS.get(value) : undefined) ?? "unknown";
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function safeCacheBreakIdentifier(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-zA-Z0-9_.:/-]{1,80}$/.test(value) ? value : undefined;
}

function safeCacheBreakIdentifiers(values: readonly unknown[]): string[] {
  const identifiers: string[] = [];
  for (const value of values) {
    const identifier = safeCacheBreakIdentifier(value);
    if (!identifier) continue;
    identifiers.push(identifier);
    if (identifiers.length === 20) break;
  }
  return identifiers;
}

export interface PromptFingerprintConfig {
  systemMessage?: unknown;
  /** The texts section transforms close over, which their source does not show. */
  sectionTransforms?: unknown;
  tools?: readonly unknown[];
  mcpServers?: Record<string, McpServerConfig>;
  excludedTools?: readonly string[];
  availableTools?: readonly string[];
  disabledSkills?: readonly string[];
  customAgents?: readonly unknown[];
  githubMcpToolConfig?: unknown;
  coauthorEnabled?: boolean;
}

// Hash section transforms' source, which decides the prompt text; JSON.stringify drops functions.
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    typeof item === "function" ? `[transform ${item.toString()}]` : item) ?? "null";
}

function hash(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

export function fingerprintPromptConfig(config: PromptFingerprintConfig) {
  const message = isRecord(config.systemMessage) ? config.systemMessage : {};
  return {
    // coauthorEnabled makes the runtime add or omit its commit-trailer instruction.
    systemMessage: hash({ systemMessage: config.systemMessage, coauthorEnabled: config.coauthorEnabled, sectionTransforms: config.sectionTransforms }),
    sections: hash({ sections: message.sections, sectionTransforms: config.sectionTransforms }),
    content: hash(message.content),
    tools: hash({
      declarations: config.tools?.map((tool) => isRecord(tool)
        ? { name: tool.name, description: tool.description, parameters: tool.parameters }
        : null),
      // Transport addresses, credentials and execution settings are not prompt declarations.
      mcpToolSelection: Object.entries(config.mcpServers ?? {}).map(([name, server]) => ({ name, tools: server.tools })),
      excludedTools: config.excludedTools,
      availableTools: config.availableTools,
      disabledSkills: config.disabledSkills,
      customAgents: config.customAgents,
      githubMcpToolConfig: config.githubMcpToolConfig,
    }),
  };
}

type Fingerprint = ReturnType<typeof fingerprintPromptConfig>;

/** Keep only schema-confirmed diagnostics; never store the request snapshots. */
export function normalizePromptCacheBreak(event: unknown): Record<string, unknown> | undefined {
  if (!isRecord(event) || event.type !== "prompt_cache_break" || !isRecord(event.data)) return undefined;
  const data = event.data;
  const result: Record<string, unknown> = {};
  for (const key of ["id", "agentId"] as const) {
    const value = safePromptCorrelationId(event[key]);
    if (value) {
      result[key === "id" ? "providerEventId" : key] = value;
    }
  }
  for (const key of ["modelFrom", "modelTo", "agentName"] as const) {
    if (typeof data[key] === "string" && data[key].length <= 256) result[`${key}Hash`] = hash(data[key]);
  }
  for (const key of CACHE_BREAK_INT_FIELDS) {
    const value = nonNegativeInteger(data[key]);
    if (value !== undefined) result[key] = value;
  }
  if (typeof data.retentionRatio === "number" && Number.isFinite(data.retentionRatio)
    && data.retentionRatio >= 0 && data.retentionRatio <= 1) result.retentionRatio = data.retentionRatio;
  for (const key of CACHE_BREAK_BOOL_FIELDS) {
    if (typeof data[key] === "boolean") result[key] = data[key];
  }
  for (const key of CACHE_BREAK_REWRITE_STRING_FIELDS) {
    const value = safeCacheBreakIdentifier(data[key]);
    if (value) result[key] = value;
  }
  for (const key of CACHE_BREAK_REWRITE_LIST_FIELDS) {
    const values = data[key];
    if (!Array.isArray(values)) continue;
    const identifiers = safeCacheBreakIdentifiers(values);
    if (identifiers.length > 0) result[key] = identifiers;
  }
  if (typeof data.primaryReason === "string") {
    if (data.primaryReason.length <= 256) result.primaryReasonHash = hash(data.primaryReason);
    result.primaryReasonCategory = cacheBreakReason(data.primaryReason);
  }
  if (Array.isArray(data.contributingReasons)) result.contributingReasonsCount = data.contributingReasons.length;
  for (const [key] of CACHE_BREAK_IDENTIFIER_FIELDS) {
    const values = data[key];
    if (!Array.isArray(values)) continue;
    result[`${key}Count`] = values.length;
    const identifiers = safeCacheBreakIdentifiers(values);
    if (identifiers.length > 0) result[key] = identifiers;
  }
  return result;
}

/** A main-agent call used as the next warm-cache comparison baseline. */
export interface PromptCacheBaseline {
  inputTokens: number;
  occurredAt?: string;
  model?: string;
  cacheExpiresAt?: string;
}

/** Detect a large cache-read loss using explicit expiry or a recent, similar-sized call. */
export function detectUnexpectedWarmCacheDrop(
  previous: PromptCacheBaseline | undefined,
  current: {
    attribution: SessionContextAttribution;
    occurredAt: string;
    model?: string;
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens?: number;
  },
) {
  if (!previous || current.attribution === "subagent_turn") return undefined;
  if (previous.model && current.model && previous.model !== current.model) return undefined;
  const { inputTokens: prevInputTokens, cacheExpiresAt: prevCacheExpiresAt } = previous;
  const { inputTokens: currentInputTokens, cacheReadTokens, cacheWriteTokens } = current;
  if (!(prevInputTokens >= WARM_CACHE_MIN_INPUT_TOKENS && currentInputTokens >= WARM_CACHE_MIN_INPUT_TOKENS
    && cacheReadTokens < prevInputTokens * 0.5)) return undefined;

  const currentMs = Date.parse(current.occurredAt);
  if (!Number.isFinite(currentMs)) return undefined;
  const expiresAt = Date.parse(prevCacheExpiresAt ?? "");
  const warmBasis = Number.isFinite(expiresAt) ? "cache_expiry" : "elapsed_gap";
  let elapsedMs: number | undefined;
  if (warmBasis === "cache_expiry") {
    if (currentMs >= expiresAt) return undefined;
  } else {
    const prevMs = Date.parse(previous.occurredAt ?? "");
    if (!Number.isFinite(prevMs)) return undefined;
    elapsedMs = currentMs - prevMs;
    if (elapsedMs < 0 || elapsedMs >= WARM_CACHE_FALLBACK_MAX_GAP_MS
      || currentInputTokens < prevInputTokens * WARM_CACHE_FALLBACK_MIN_SIZE_RATIO) return undefined;
  }

  return {
    droppedTokens: Math.max(0, prevInputTokens - cacheReadTokens),
    retentionRatio: cacheReadTokens / prevInputTokens,
    prevInputTokens,
    currentInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    warmBasis,
    ...(prevCacheExpiresAt ? { prevCacheExpiresAt } : {}),
    ...(warmBasis === "elapsed_gap" ? { elapsedMs } : {}),
  };
}

function cacheBreakDetail(metadata: Record<string, unknown>): string | null {
  const details: string[] = [];
  for (const [key, label] of CACHE_BREAK_IDENTIFIER_FIELDS) {
    const values = metadata[key];
    if (!Array.isArray(values)) continue;
    const identifiers = safeCacheBreakIdentifiers(values);
    if (identifiers.length > 0) details.push(`${label}: ${identifiers.join(", ")}`);
  }
  const rewriteIndex = nonNegativeInteger(metadata.rewriteMessageIndex);
  if (rewriteIndex !== undefined) details.push(`Rewrite at message ${rewriteIndex}`);
  const detail = details.join(" · ");
  return detail.length > 80 ? `${detail.slice(0, 79)}…` : detail || null;
}

/** Summarize retained break spans without exposing arbitrary metadata to the context panel. */
export function summarizePromptCacheBreaks(
  spans: readonly { createdAt: string; metadata?: unknown }[],
): SessionContextCacheBreakSummary | null {
  const summary: SessionContextCacheBreakSummary = {
    count: 0,
    shortfallTokens: 0,
    byReason: {},
    lastBreakAt: null,
    lastReason: null,
    lastShortfallTokens: null,
    lastDetail: null,
  };
  let latestTime = -Infinity;
  for (const span of spans) {
    const metadata = isRecord(span.metadata) ? span.metadata : undefined;
    if (metadata?.attribution === "subagent_turn") continue;
    const reason = cacheBreakReason(metadata?.primaryReasonCategory);
    const shortfall = nonNegativeInteger(metadata?.shortfallTokens);
    const retentionRatio = metadata?.retentionRatio;
    if (reason === "unknown" && shortfall !== undefined && shortfall < CACHE_BREAK_NOISE_MAX_SHORTFALL_TOKENS
      && typeof retentionRatio === "number" && Number.isFinite(retentionRatio)
      && retentionRatio >= CACHE_BREAK_NOISE_MIN_RETENTION_RATIO) continue;
    summary.count++;
    summary.shortfallTokens += shortfall ?? 0;
    summary.byReason[reason] = (summary.byReason[reason] ?? 0) + 1;
    const time = Date.parse(span.createdAt);
    if (time > latestTime) {
      latestTime = time;
      summary.lastBreakAt = span.createdAt;
      summary.lastReason = reason;
      summary.lastShortfallTokens = shortfall ?? null;
      summary.lastDetail = metadata ? cacheBreakDetail(metadata) : null;
    }
  }
  return summary.count > 0 ? summary : null;
}

/** Last applied prompt hashes per session; a cold start reads the latest persisted span. */
export class AppliedPromptFingerprints {
  private readonly latest = new Map<string, Fingerprint>();

  constructor(private readonly store?: Pick<TelemetryStore, "querySpans">) {}

  record(sessionId: string, config: PromptFingerprintConfig): Record<string, unknown> {
    const next = fingerprintPromptConfig(config);
    let previous = this.latest.get(sessionId);
    let previousRead: string | undefined;
    if (!previous && this.store) {
      try {
        const metadata = this.store.querySpans({ sessionId, name: "session.prompt.applied", source: "server", limit: 1 })[0]?.metadata;
        const hashes = isRecord(metadata) && metadata.scope === "bridge_config_only" ? metadata.hashes : undefined;
        if (isRecord(hashes) && Object.keys(next).every((key) =>
          typeof hashes[key] === "string" && /^[a-f0-9]{64}$/.test(hashes[key]))) {
          previous = {
            systemMessage: String(hashes.systemMessage), sections: String(hashes.sections),
            content: String(hashes.content), tools: String(hashes.tools),
          };
          previousRead = "persisted";
        } else if (metadata != null) {
          previousRead = "invalid_metadata";
        }
      } catch {
        // Like recordSpan, optional telemetry must not fail handle acceptance.
        console.warn("[telemetry] Failed to read previous applied prompt fingerprint");
        previousRead = "unavailable";
      }
    }
    this.latest.delete(sessionId);
    this.latest.set(sessionId, next);
    if (this.latest.size > 10_000) this.latest.delete(this.latest.keys().next().value!);
    return {
      scope: "bridge_config_only",
      ...promptProcessMetadata,
      ...(previousRead ? { previousRead } : {}),
      cacheBreakCandidate: Boolean(previous && (previous.systemMessage !== next.systemMessage || previous.tools !== next.tools)),
      comparison: previous ? "previous_applied" : "baseline",
      hashes: next,
      changedCategories: previous
        ? (Object.keys(next) as (keyof Fingerprint)[]).filter((key) => previous[key] !== next[key])
        : [],
    };
  }
}
