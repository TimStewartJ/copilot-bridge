/** Default threshold for optional compaction, not a limit on the model's window. */
export const SMART_COMPACT_MIN_TOKENS = 180_000;

/** Lower bound for the configurable compaction threshold. */
export const SMART_COMPACT_MIN_ALLOWED_TOKENS = 50_000;

/** Upper bound for the configurable compaction threshold. */
export const SMART_COMPACT_MAX_ALLOWED_TOKENS = 800_000;

/** Minimum time between attempts unless context has grown substantially. */
export const SMART_COMPACT_COOLDOWN_MS = 10 * 60_000;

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

/** Missing or invalid cache telemetry does not establish that the cache is cold. */
export function isColdCacheCompactCandidate(input: CompactCandidate & {
  cacheExpiresAt?: string | null;
  nowMs?: number;
}): boolean {
  if (!isPhaseBoundaryCompactCandidate(input) || !input.cacheExpiresAt) return false;
  const expiresAt = Date.parse(input.cacheExpiresAt);
  return Number.isFinite(expiresAt) && expiresAt < (input.nowMs ?? Date.now());
}
