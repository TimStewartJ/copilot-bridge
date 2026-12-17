export type SessionContextCapability = "exact" | "partial" | "unavailable";
export type SessionContextMarkerCapability = "exact" | "marker" | "unavailable";
export type SessionContextSource = "live" | "backfill" | "estimated";
export type SessionContextProvenanceField = "contextWindow" | "tokensUsed" | "tokensRemaining" | "modelUsage";

/** Capabilities: what an adapter can report; provenance: where one value came from. Keep both. */
export interface SessionContextFieldProvenance {
  source: SessionContextSource;
  confidence: SessionContextCapability;
}

export type SessionContextProvenance = Partial<Record<SessionContextProvenanceField, SessionContextFieldProvenance>>;

export interface SessionContextCapabilities {
  contextWindow: SessionContextCapability;
  modelUsage: SessionContextCapability;
  compaction: SessionContextMarkerCapability;
  truncation: SessionContextMarkerCapability;
}

export type SessionContextAttribution = "turn" | "subagent_turn" | "session_overhead";

export type SessionContextEventType = "context_snapshot" | "compaction" | "truncation" | "context_cleared" | "shutdown";

export interface SessionContextTokenUsage {
  requests?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
}

export interface SessionContextSummary {
  sessionId: string;
  provider: string;
  providerSessionId: string | null;
  updatedAt: string;
  currentModel: string | null;
  latestBridgeTurnId: string | null;
  latestSnapshotAt: string | null;
  contextWindow: number | null;
  tokensUsed: number | null;
  tokensRemaining: number | null;
  usageRatio: number | null;
  modelUsage: SessionContextTokenUsage | null;
  provenance?: SessionContextProvenance | null;
  snapshotCount: number;
  compactionCount: number;
  truncationCount: number;
  shutdownCount: number;
}

export interface SessionContextTurn {
  turnNumber?: number;
  sessionId: string;
  bridgeTurnId: string;
  provider: string;
  providerSessionId: string | null;
  providerTurnId: string | null;
  attribution: Exclude<SessionContextAttribution, "session_overhead">;
  startedAt: string | null;
  endedAt: string | null;
  latestEventAt: string | null;
  model: string | null;
}

export interface SessionContextEvent {
  id: number;
  sessionId: string;
  provider: string;
  providerSessionId: string | null;
  providerEventId: string | null;
  providerTurnId: string | null;
  bridgeTurnId: string | null;
  attribution: SessionContextAttribution;
  type: SessionContextEventType;
  occurredAt: string;
  model: string | null;
  contextWindow: number | null;
  tokensUsed: number | null;
  tokensRemaining: number | null;
  usageRatio: number | null;
  modelUsage: SessionContextTokenUsage | null;
  provenance?: SessionContextProvenance | null;
  metadata: Record<string, unknown> | null;
}

/** The SDK's InfiniteSessionConfig defaults, which the Bridge does not override for chats. */
export const SESSION_CONTEXT_COMPACTION_THRESHOLDS = { background: 0.8, blocking: 0.95 } as const;

/** What the window held at one reading, as the runtime split it. */
export interface SessionContextBreakdown {
  observedAt: string;
  tokensUsed: number | null;
  systemTokens: number | null;
  toolDefinitionsTokens: number | null;
  conversationTokens: number | null;
}

export interface SessionContextCompactionRecord {
  occurredAt: string;
  preCompactionTokens: number | null;
  postCompactionTokens: number | null;
  /** `threshold` for the automatic 80% run, `context_limit_retry` when the window overflowed. */
  trigger: string | null;
}

/** Known SDK cache-break codes, with a fallback for unrecognized reasons. */
export type PromptCacheBreakReasonCategory =
  | "ttl_expired"
  | "tools_changed"
  | "history_rewritten"
  | "system_prompt_changed"
  | "model_changed"
  | "cache_config_changed"
  | "unknown";

/** Cache breaks from retained main-agent telemetry. */
export interface SessionContextCacheBreakSummary {
  count: number;
  shortfallTokens: number;
  byReason: Partial<Record<PromptCacheBreakReasonCategory, number>>;
  lastBreakAt: string | null;
  lastReason: PromptCacheBreakReasonCategory | null;
  lastShortfallTokens: number | null;
  lastDetail: string | null;
}

/** Derived readings for the context panel, computed from the stored event history. */
export interface SessionContextInsights {
  breakdown: SessionContextBreakdown | null;
  lastCompaction: SessionContextCompactionRecord | null;
  /** Latest prompt-cache expiry the main agent reported. */
  cacheExpiresAt: string | null;
  /** SDK-reported breaks, not inferred warm drops. */
  cacheBreaks?: SessionContextCacheBreakSummary | null;
}

export interface SessionContextResponse {
  provider: string;
  summary: SessionContextSummary | null;
  turns: SessionContextTurn[];
  events: SessionContextEvent[];
  turnMeasurements?: SessionContextEvent[];
  totalTurns?: number;
  capabilities: SessionContextCapabilities;
  insights?: SessionContextInsights;
}
