import { isRecord } from "../shared/is-record.js";

export type CopilotQuotaUnit = "ai_credits" | "premium_requests";

export interface CopilotQuotaSnapshot {
  bucket: string;
  unit: CopilotQuotaUnit;
  tokenBasedBilling: boolean;
  isUnlimitedEntitlement: boolean;
  entitlement: number | null;
  used: number | null;
  usedIsPrecise: boolean;
  remaining: number | null;
  remainingPercentage: number | null;
  overage: number | null;
  overagePermitted: boolean | null;
  resetAt: string | null;
}

export interface CopilotQuotaIdentity {
  login: string | null;
  plan: string | null;
  sku: string | null;
  organizations: string[];
}

export interface CopilotQuotaStatus {
  available: boolean;
  fetchedAt: string;
  identity: CopilotQuotaIdentity | null;
  primary: CopilotQuotaSnapshot | null;
  snapshots: CopilotQuotaSnapshot[];
  error: string | null;
}

export interface CopilotQuotaReader {
  read(options?: { refresh?: boolean }): Promise<CopilotQuotaStatus>;
  /** Forgets the cached reading; a read in flight neither answers later reads nor caches. */
  invalidate?(): void;
}

export interface CreateCopilotQuotaReaderOptions {
  load: () => Promise<CopilotQuotaStatus>;
  now?: () => number;
  cacheTtlMs?: number;
}

/** Bucket carrying real numbers on token-billed accounts. */
export const PRIMARY_QUOTA_BUCKET = "premium_interactions";

const DEFAULT_QUOTA_CACHE_TTL_MS = 30_000;
const MAX_EXACT_QUOTA_AGE_MS = 5 * 60_000;
const CLOCK_SKEW_MS = 60_000;
const QUOTA_UNAVAILABLE_MESSAGE = "Copilot didn't report quota for the active account. Try Refresh.";

export function createCopilotQuotaReader({
  load,
  now = Date.now,
  cacheTtlMs = DEFAULT_QUOTA_CACHE_TTL_MS,
}: CreateCopilotQuotaReaderOptions): CopilotQuotaReader {
  let cached: { status: CopilotQuotaStatus; fetchedAtMs: number } | null = null;
  let inflight: Promise<CopilotQuotaStatus> | null = null;
  let generation = 0;

  async function fetchStatus(): Promise<CopilotQuotaStatus> {
    const startedGeneration = generation;
    const fetchedAtMs = now();
    let status: CopilotQuotaStatus;
    try {
      status = await load();
    } catch (error) {
      status = {
        available: false,
        fetchedAt: new Date(fetchedAtMs).toISOString(),
        identity: null,
        primary: null,
        snapshots: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
    // A switch can finish while GitHub is answering the previous account's request.
    if (startedGeneration !== generation) return reader.read();
    cached = { status, fetchedAtMs };
    return status;
  }

  const reader: CopilotQuotaReader = {
    async read(options) {
      const ttl = Math.max(0, cacheTtlMs);
      if (!options?.refresh && cached && now() - cached.fetchedAtMs < ttl) {
        return cached.status;
      }
      if (inflight) return inflight;
      const read = fetchStatus().finally(() => {
        if (inflight === read) inflight = null;
      });
      inflight = read;
      return read;
    },
    invalidate() {
      generation += 1;
      cached = null;
      inflight = null;
    },
  };
  return reader;
}

/** Accept a complete, recent premium reading, never individual fields from different sources. */
export function buildGitHubQuotaStatus(user: Record<string, unknown>): CopilotQuotaStatus | null {
  const now = Date.now();
  const reset = readNonEmptyString(user.quota_reset_date_utc) ?? readNonEmptyString(user.quota_reset_date);
  if (reset && !futureDate(reset, now)) return null;
  const snapshots: CopilotQuotaSnapshot[] = [];
  for (const [bucket, raw] of Object.entries(asRecord(user.quota_snapshots) ?? {})) {
    if (!isRecord(raw) || typeof raw.timestamp_utc !== "string" || typeof raw.token_based_billing !== "boolean") continue;
    const age = now - Date.parse(raw.timestamp_utc);
    if (!Number.isFinite(age) || age < -CLOCK_SKEW_MS || age > MAX_EXACT_QUOTA_AGE_MS) continue;
    const unlimited = raw.unlimited === true || raw.entitlement === -1;
    const entitlement = unlimited ? null : readFiniteNumber(raw.entitlement);
    // `remaining` can be a truncated integer; only `quota_remaining` preserves fractions.
    const remaining = unlimited ? null : readFiniteNumber(raw.quota_remaining);
    let used: number | null;
    if (unlimited) {
      used = raw.token_based_billing ? readFiniteNumber(raw.credits_used) : null;
      if (used !== null && used < 0) continue;
    } else {
      if (entitlement === null || entitlement <= 0 || remaining === null || remaining < 0 || remaining > entitlement) continue;
      used = roundQuotaAmount(entitlement - remaining);
    }
    snapshots.push({
      bucket,
      unit: raw.token_based_billing ? "ai_credits" : "premium_requests",
      tokenBasedBilling: raw.token_based_billing,
      isUnlimitedEntitlement: unlimited,
      entitlement,
      used,
      usedIsPrecise: used !== null,
      remaining,
      remainingPercentage: readFiniteNumber(raw.percent_remaining),
      overage: readFiniteNumber(raw.overage_count),
      overagePermitted: readBoolean(raw.overage_permitted),
      resetAt: reset,
    });
  }
  const primary = snapshots.find(({ bucket }) => bucket === PRIMARY_QUOTA_BUCKET);
  if (!primary?.usedIsPrecise) return null;
  return {
    available: true,
    fetchedAt: new Date(now).toISOString(),
    identity: parseIdentity(null, user),
    primary,
    snapshots,
    error: null,
  };
}

/** For the public RPC fallback, auth supplies metadata but never balances. */
export function buildCopilotQuotaStatus(
  quotaResult: unknown,
  authResult?: unknown,
  fetchedAt = new Date().toISOString(),
): CopilotQuotaStatus {
  const authInfo = asRecord(asRecord(authResult)?.authInfo);
  const copilotUser = asRecord(authInfo?.copilotUser);
  const checkedAt = Date.parse(fetchedAt);
  const accountReset = futureDate(copilotUser?.quota_reset_date_utc, checkedAt)
    ?? futureDate(copilotUser?.quota_reset_date, checkedAt);
  const buckets = asRecord(asRecord(quotaResult)?.quotaSnapshots) ?? {};
  const snapshots: CopilotQuotaSnapshot[] = [];
  for (const [bucket, raw] of Object.entries(buckets)) {
    if (!isRecord(raw)) continue;
    // Older CLIs return the sample time as resetDate, sometimes seconds ahead of our clock.
    const resetAt = futureDate(raw.resetDate, checkedAt + CLOCK_SKEW_MS) ?? accountReset;
    const billing = asRecord(asRecord(copilotUser?.quota_snapshots)?.[bucket])?.token_based_billing;
    const snapshot = parseCopilotQuotaSnapshot(bucket, raw, resetAt, billing === true);
    if (snapshot) snapshots.push(snapshot);
  }
  const primary = pickPrimarySnapshot(snapshots);
  return {
    available: primary !== null,
    fetchedAt,
    identity: parseIdentity(authInfo, copilotUser),
    primary,
    snapshots,
    error: primary ? null : QUOTA_UNAVAILABLE_MESSAGE,
  };
}

function futureDate(value: unknown, after: number): string | null {
  return typeof value === "string" && Date.parse(value) > after ? value : null;
}

function parseIdentity(
  authInfo: Record<string, unknown> | null,
  copilotUser: Record<string, unknown> | null,
): CopilotQuotaIdentity | null {
  const login = readNonEmptyString(authInfo?.login) ?? readNonEmptyString(copilotUser?.login);
  const plan = readNonEmptyString(copilotUser?.copilot_plan);
  const sku = readNonEmptyString(copilotUser?.access_type_sku);
  const organizationList = copilotUser?.organization_login_list;
  const organizations = Array.isArray(organizationList)
    ? organizationList.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim()))
    : [];
  if (!login && !plan && !sku && organizations.length === 0) return null;
  return { login, plan, sku, organizations };
}

function parseCopilotQuotaSnapshot(
  bucket: string,
  raw: Record<string, unknown>,
  resetAt: string | null,
  accountTokenBilling: boolean,
): CopilotQuotaSnapshot | null {
  const tokenBasedBilling = readBoolean(raw.tokenBasedBilling) ?? accountTokenBilling;
  const isUnlimitedEntitlement = raw.isUnlimitedEntitlement === true || raw.entitlementRequests === -1;
  const entitlement = isUnlimitedEntitlement ? null : readFiniteNumber(raw.entitlementRequests);
  const remaining = isUnlimitedEntitlement ? null : readFiniteNumber(raw.quota_remaining);
  const remainingPercentage = readFiniteNumber(raw.remainingPercentage);
  const preciseUsed = entitlement !== null && remaining !== null
    ? roundQuotaAmount(entitlement - remaining) : null;
  // usedRequests is derived from a rounded percentage; unlimited buckets can have placeholder 0s.
  const estimate = readFiniteNumber(raw.usedRequests);
  const used = preciseUsed ?? (isUnlimitedEntitlement && estimate === 0 ? null : estimate);
  if (!isUnlimitedEntitlement && used === null && remaining === null && remainingPercentage === null) return null;

  return {
    bucket,
    unit: tokenBasedBilling ? "ai_credits" : "premium_requests",
    tokenBasedBilling,
    isUnlimitedEntitlement,
    entitlement,
    used,
    usedIsPrecise: preciseUsed !== null,
    remaining,
    remainingPercentage,
    overage: readFiniteNumber(raw.overage),
    overagePermitted: readBoolean(raw.overageAllowedWithExhaustedQuota),
    resetAt,
  };
}

/** Prefers a bucket with real numbers; on seat accounts chat and completions are zeroed noise. */
function pickPrimarySnapshot(snapshots: readonly CopilotQuotaSnapshot[]): CopilotQuotaSnapshot | null {
  if (snapshots.length === 0) return null;
  const named = snapshots.find((snapshot) => snapshot.bucket === PRIMARY_QUOTA_BUCKET);
  if (named && hasMeasuredUsage(named)) return named;
  const measured = snapshots.filter(hasMeasuredUsage);
  if (measured.length > 0) {
    return measured.reduce((best, candidate) => (
      (candidate.used ?? 0) > (best.used ?? 0) ? candidate : best
    ));
  }
  return named ?? snapshots[0];
}

function hasMeasuredUsage(snapshot: CopilotQuotaSnapshot): boolean {
  if (snapshot.isUnlimitedEntitlement && (snapshot.used ?? 0) === 0) return false;
  return (snapshot.used ?? 0) > 0 || (snapshot.entitlement ?? 0) > 0;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Subtracting large float quotas leaves binary dust, e.g. 79393.90000000037. */
function roundQuotaAmount(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
