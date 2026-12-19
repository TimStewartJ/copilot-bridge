/** Default threshold for optional compaction, not a limit on the model's window. */
export const SMART_COMPACT_MIN_TOKENS = 180_000;

/** Lower bound for the configurable compaction threshold. */
export const SMART_COMPACT_MIN_ALLOWED_TOKENS = 50_000;

/** Upper bound for the configurable compaction threshold. */
export const SMART_COMPACT_MAX_ALLOWED_TOKENS = 800_000;

/** Minimum time between attempts unless context has grown substantially. */
export const SMART_COMPACT_COOLDOWN_MS = 10 * 60_000;

/** Idle time required to infer a cold cache when the provider does not report a valid expiry. */
export const COLD_CACHE_FALLBACK_IDLE_MS = 10 * 60_000;

/** Context growth needed to rearm compaction before the cooldown elapses. */
export const SMART_COMPACT_REARM_GROWTH_TOKENS = 30_000;

/** Optional overrides for idle compaction. */
export interface ContextHygieneSettings {
  autoCompactAtPhaseBoundaries?: boolean;
  autoCompactOnColdWake?: boolean;
  minTokens?: number;
}

/** Effective policy after applying defaults to the saved overrides. */
export interface ResolvedContextHygieneSettings {
  autoCompactAtPhaseBoundaries: boolean;
  autoCompactOnColdWake: boolean;
  minTokens: number;
}

/** Shared defaults for server eligibility and the client controls. */
export function resolveContextHygieneSettings(
  settings?: ContextHygieneSettings | null,
): ResolvedContextHygieneSettings {
  return {
    autoCompactAtPhaseBoundaries: settings?.autoCompactAtPhaseBoundaries ?? true,
    autoCompactOnColdWake: settings?.autoCompactOnColdWake ?? true,
    minTokens: settings?.minTokens ?? SMART_COMPACT_MIN_TOKENS,
  };
}

interface CompactCandidate {
  tokensUsed?: number | null;
  minTokens?: number;
}

/** A phase boundary needs a known token count at or above the configured threshold. */
export function isPhaseBoundaryCompactCandidate(input: CompactCandidate): boolean {
  const { tokensUsed, minTokens = SMART_COMPACT_MIN_TOKENS } = input;
  return typeof tokensUsed === "number" && Number.isFinite(tokensUsed) && tokensUsed >= minTokens;
}

/** A valid provider expiry takes precedence over the idle fallback. */
export function isColdCacheCompactCandidate(input: CompactCandidate & {
  cacheExpiresAt?: string | null;
  lastActivityAt?: string | null;
  lastCompactionAt?: string | null;
  nowMs?: number;
}): boolean {
  if (!isPhaseBoundaryCompactCandidate(input)) return false;
  const now = input.nowMs ?? Date.now();
  if (input.cacheExpiresAt) {
    const expiresAt = Date.parse(input.cacheExpiresAt);
    if (Number.isFinite(expiresAt)) return expiresAt < now;
  }
  if (input.lastActivityAt) {
    const lastAt = Date.parse(input.lastActivityAt);
    if (!Number.isFinite(lastAt)) return false;
    const compactedAt = input.lastCompactionAt ? Date.parse(input.lastCompactionAt) : Number.NaN;
    if (Number.isFinite(compactedAt) && lastAt <= compactedAt) return false;
    return now - lastAt >= COLD_CACHE_FALLBACK_IDLE_MS;
  }
  return false;
}
