import { describe, expect, it, vi } from "vitest";
import { buildCopilotQuotaStatus, buildGitHubQuotaStatus, createCopilotQuotaReader } from "../copilot-quota.js";

const FETCHED_AT = "2026-08-04T23:16:53.006Z";

function quotaResult(premium: Record<string, unknown> = {}) {
  return { quotaSnapshots: {
    chat: { isUnlimitedEntitlement: true, entitlementRequests: 0, usedRequests: 0 },
    premium_interactions: {
      entitlementRequests: 10_000_000,
      usedRequests: 80_000,
      remainingPercentage: 99.2,
      tokenBasedBilling: true,
      overage: 0,
      overageAllowedWithExhaustedQuota: true,
      resetDate: "2026-08-04T23:16:56.000Z",
      ...premium,
    },
  } };
}

const authResult = {
  authInfo: {
    login: "octocat_example",
    copilotUser: {
      copilot_plan: "enterprise",
      access_type_sku: "copilot_enterprise_seat_quota",
      organization_login_list: ["example-org"],
      quota_reset_date_utc: "2026-09-01T00:00:00.000Z",
      quota_snapshots: { premium_interactions: {
        entitlement: 10_000_000, quota_remaining: 9_990_000.4, percent_remaining: 99.9,
      } },
    },
  },
};

describe("buildCopilotQuotaStatus", () => {
  it("takes balances only from getQuota, even when the startup copy looks more precise", () => {
    const status = buildCopilotQuotaStatus(quotaResult(), authResult, FETCHED_AT);

    expect(status.available).toBe(true);
    expect(status.fetchedAt).toBe(FETCHED_AT);
    expect(status.snapshots).toHaveLength(2);
    expect(status.primary).toEqual({
      bucket: "premium_interactions",
      unit: "ai_credits",
      tokenBasedBilling: true,
      isUnlimitedEntitlement: false,
      entitlement: 10_000_000,
      used: 80_000,
      usedIsPrecise: false,
      remaining: null,
      remainingPercentage: 99.2,
      overage: 0,
      overagePermitted: true,
      resetAt: "2026-09-01T00:00:00.000Z",
    });
    expect(status.identity).toEqual({
      login: "octocat_example",
      plan: "enterprise",
      sku: "copilot_enterprise_seat_quota",
      organizations: ["example-org"],
    });
  });

  it.each([undefined, { premium_interactions: {} }])("never substitutes auth for missing quota", (quotaSnapshots) => {
    const status = buildCopilotQuotaStatus({ quotaSnapshots }, authResult, FETCHED_AT);
    expect(status.available).toBe(false);
    expect(status.primary).toBeNull();
    expect(status.error).toBeTruthy();
  });

  it("accepts a real RPC reset and exact remaining count, but not an expired account reset", () => {
    const nextPeriod = "2026-09-02T00:00:00Z";
    const resetDate = "2026-10-01T00:00:00Z";
    const status = buildCopilotQuotaStatus(quotaResult({ resetDate, quota_remaining: 9_920_606.1 }), authResult, nextPeriod);
    expect(status.primary).toMatchObject({ resetAt: resetDate, usedIsPrecise: true, used: 79_393.9 });
    expect(buildCopilotQuotaStatus(quotaResult(), authResult, nextPeriod).primary?.resetAt).toBeNull();
  });

  it("distinguishes a reported unlimited count from an unlimited placeholder zero", () => {
    const status = buildCopilotQuotaStatus(quotaResult({ entitlementRequests: -1, usedRequests: 12, tokenBasedBilling: false }));
    expect(status.primary).toMatchObject({ unit: "premium_requests", isUnlimitedEntitlement: true, entitlement: null, used: 12 });
    expect(status.snapshots[0]).toMatchObject({ isUnlimitedEntitlement: true, used: null });

    const user = { login: "example", quota_snapshots: { premium_interactions: {
      unlimited: true, entitlement: 0, quota_remaining: 0, token_based_billing: true,
      credits_used: 85.2, timestamp_utc: new Date().toISOString(),
    } } };
    expect(buildGitHubQuotaStatus(user)?.primary).toMatchObject({ used: 85.2, usedIsPrecise: true, remaining: null });
  });
});

describe("createCopilotQuotaReader", () => {
  it("caches within the TTL, refreshes on demand, and expires", async () => {
    let currentTime = 1_000;
    const load = vi.fn(async () => buildCopilotQuotaStatus(quotaResult()));
    const reader = createCopilotQuotaReader({ load, now: () => currentTime, cacheTtlMs: 60_000 });

    await reader.read();
    await reader.read();
    expect(load).toHaveBeenCalledTimes(1);

    await reader.read({ refresh: true });
    expect(load).toHaveBeenCalledTimes(2);

    currentTime += 60_001;
    await reader.read();
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("after an account change, even a pending reader gets the new account's quota", async () => {
    let releaseOld!: () => void;
    const oldRead = new Promise<void>((resolve) => { releaseOld = resolve; });
    const logins = ["old-user", "new-user"];
    const reader = createCopilotQuotaReader({ load: async () => {
      const login = logins.shift()!;
      if (login === "old-user") await oldRead;
      return buildCopilotQuotaStatus(quotaResult(), { authInfo: { login } });
    } });

    const stale = reader.read();
    reader.invalidate?.();
    const fresh = await reader.read({ refresh: true });
    releaseOld();
    expect((await stale).identity?.login).toBe("new-user");
    expect(fresh.identity?.login).toBe("new-user");
    expect((await reader.read()).identity?.login).toBe("new-user");
  });

  it("collapses concurrent reads into a single backend call", async () => {
    const load = vi.fn(async () => buildCopilotQuotaStatus(quotaResult()));
    const reader = createCopilotQuotaReader({ load });

    const [firstStatus, secondStatus] = await Promise.all([reader.read(), reader.read()]);
    expect(load).toHaveBeenCalledOnce();
    expect(firstStatus).toBe(secondStatus);
  });
});
