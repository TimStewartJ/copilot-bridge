import { focusManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CopilotQuotaStatus } from "../../api";
import { getCopilotQuotaQueryOptions } from "./useCopilotQuota";

const fetchCopilotQuotaMock = vi.hoisted(() => vi.fn());

vi.mock("../../api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../api")>(),
  fetchCopilotQuota: fetchCopilotQuotaMock,
}));

const status: CopilotQuotaStatus = {
  available: false,
  fetchedAt: "2026-08-11T12:00:00.000Z",
  identity: null,
  primary: null,
  snapshots: [],
  error: null,
};

describe("getCopilotQuotaQueryOptions", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fetchCopilotQuotaMock.mockReset().mockResolvedValue(status);
  });

  afterEach(() => {
    focusManager.setFocused(undefined);
    vi.useRealTimers();
  });

  it.each([
    { reading: "an old", hiddenMs: 90_000, reads: 1 },
    { reading: "a recent", hiddenMs: 20_000, reads: 0 },
  ])("reads quota $reads time(s) on return to the page with $reading reading", async ({ hiddenMs, reads }) => {
    const client = new QueryClient();
    client.mount();
    const options = getCopilotQuotaQueryOptions();
    client.setQueryData(options.queryKey, status);
    const unsubscribe = new QueryObserver(client, options).subscribe(() => undefined);
    try {
      focusManager.setFocused(false);
      await vi.advanceTimersByTimeAsync(hiddenMs);
      expect(fetchCopilotQuotaMock).not.toHaveBeenCalled();

      focusManager.setFocused(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchCopilotQuotaMock).toHaveBeenCalledTimes(reads);
    } finally {
      unsubscribe();
      client.unmount();
      client.clear();
    }
  });
});
