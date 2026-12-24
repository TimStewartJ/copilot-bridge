import { describe, expect, it, vi } from "vitest";
import { CopilotAccountSwitchError } from "../server/session-manager.js";
import { buildCopilotQuotaStatus } from "../server/copilot-quota.js";
import { createMockSessionManager, createTestApp, request } from "../test-support/api-routes.js";

describe("Copilot quota route", () => {
  it("GET /api/copilot-usage/quota returns the cached account balance until refreshed", async () => {
    let usedRequests = 99;
    const getAccountQuota = async () => buildCopilotQuotaStatus({
      quotaSnapshots: { premium_interactions: { entitlementRequests: 1000, usedRequests } },
    }, { authInfo: { login: "example-user" } });
    const { app } = createTestApp({ sessionManager: { ...createMockSessionManager(), getAccountQuota } as never });
    const read = (query = "") => request(app).get(`/api/copilot-usage/quota${query}`).expect(200);
    const first = await read();
    expect(first.body).toMatchObject({ available: true, identity: { login: "example-user" }, primary: { used: 99, usedIsPrecise: false } });
    usedRequests = 120;
    expect((await read()).body.primary.used).toBe(99);
    expect((await read("?refresh=1")).body.primary.used).toBe(120);
  });

  it("GET /api/copilot-usage/quota degrades instead of failing when the RPC is missing", async () => {
    const getAccountQuota = vi.fn().mockRejectedValue(new Error("Quota RPC unsupported by this backend"));
    const { app } = createTestApp({ sessionManager: { ...createMockSessionManager(), getAccountQuota } as never });

    const res = await request(app).get("/api/copilot-usage/quota").expect(200);
    expect(res.body).toMatchObject({
      available: false, primary: null, identity: null, snapshots: [], error: expect.stringMatching(/quota.*unsupported/i),
    });
    await request(app).get("/api/copilot-usage/quota").expect(200);
    expect(getAccountQuota).toHaveBeenCalledOnce();
  });
});

describe("Copilot account routes", () => {
  const status = {
    accounts: [{ id: "sel-1", host: "https://github.com", login: "example-user", plan: "business", organizations: [], active: true, usedPercent: 4 }],
    fixedToken: false,
  };

  it("GET /api/copilot-accounts returns the accounts", async () => {
    const { app } = createTestApp({
      sessionManager: { ...createMockSessionManager(), listCopilotAccounts: vi.fn(async () => status) } as never,
    });

    const res = await request(app).get("/api/copilot-accounts");

    expect(res.status).toBe(200);
    expect(res.body).toEqual(status);
  });

  it.each([
    ["a missing id", {}, undefined, 400],
    ["a fixed account", { id: "sel-2" }, new CopilotAccountSwitchError("Account fixed by token.", 409), 409],
  ])("POST /api/copilot-accounts/switch answers %s", async (_case, body, error, expected) => {
    const switchCopilotAccount = vi.fn(async () => { if (error) throw error; return status; });
    const { app } = createTestApp({
      sessionManager: { ...createMockSessionManager(), switchCopilotAccount } as never,
    });

    const res = await request(app).post("/api/copilot-accounts/switch").send(body);

    expect(res.status).toBe(expected);
    expect(typeof res.body.error).toBe("string");
    if (error) expect(res.body.error).toBe(error.message);
  });
});
