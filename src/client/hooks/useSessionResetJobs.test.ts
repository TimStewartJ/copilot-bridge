import { createElement, useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionResetJobSummary } from "../api";
import { createReactDomHarness, waitTick } from "../test-react-harness";
import {
  formatCompactOutcomeDetail,
  SessionResetJobsProvider,
  useSessionResetJobs,
  type SessionResetJobsContextValue,
  type SessionResetJobsExternalBridge,
} from "./useSessionResetJobs";

const apiMocks = vi.hoisted(() => ({
  listSessionResets: vi.fn(),
  startSessionReset: vi.fn(),
}));

const toastMocks = vi.hoisted(() => ({
  showToast: vi.fn(),
  dismissToast: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    listSessionResets: (...args: unknown[]) => apiMocks.listSessionResets(...args),
    startSessionReset: (...args: unknown[]) => apiMocks.startSessionReset(...args),
  };
});

vi.mock("../useToast", () => ({
  useToast: () => toastMocks,
}));

function makeJob(overrides: Partial<SessionResetJobSummary> = {}): SessionResetJobSummary {
  return {
    id: "reset-1",
    sourceSessionId: "sess-1",
    mode: "fresh",
    carryForward: true,
    status: "queued",
    createdAt: "2026-10-15T12:00:00.000Z",
    updatedAt: "2026-10-15T12:00:00.000Z",
    ...overrides,
  };
}

describe("useSessionResetJobs", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("formats compact outcome details and omits zero counts", () => {
    expect(formatCompactOutcomeDetail(0, 0)).toBeUndefined();
    expect(formatCompactOutcomeDetail(1, 0)).toBe("1 message");
    expect(formatCompactOutcomeDetail(12, 42_300)).toBe("12 messages · 42k tokens freed");
  });

  it("does not replay toasts or navigation when hydrating already-terminal jobs, but fires on live transitions", async () => {
    const hydratedTerminal = makeJob({
      id: "old-terminal",
      sourceSessionId: "sess-old",
      status: "succeeded",
      sessionId: "sess-new-old",
      updatedAt: "2026-10-15T11:55:00.000Z",
    });
    apiMocks.listSessionResets.mockResolvedValue({ jobs: [hydratedTerminal] });

    const onOpenSession = vi.fn();
    const completionSpy = vi.fn(() => ({ navigated: false }));
    const bridgeRef: { current: SessionResetJobsExternalBridge | null } = { current: null };
    let captured!: SessionResetJobsContextValue;

    function Probe() {
      const ctx = useSessionResetJobs();
      captured = ctx;
      useEffect(() => ctx.subscribeCompletion(completionSpy), [ctx]);
      return null;
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const harness = await createReactDomHarness();

    try {
      await harness.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(SessionResetJobsProvider, {
            activeSessionId: "other-session",
            onOpenSession,
            bridgeRef,
            children: createElement(Probe),
          }),
        ),
      );
      await harness.act(async () => { await waitTick(); });

      // Already-terminal hydrated job populates passive banner state only — no toast or navigation.
      expect(captured.getSessionJob("sess-old")?.id).toBe("old-terminal");
      expect(toastMocks.showToast).not.toHaveBeenCalled();
      expect(completionSpy).not.toHaveBeenCalled();

      // Live active -> succeeded notifies listeners and offers Open chat when elsewhere.
      const running = makeJob({ id: "live-1", sourceSessionId: "sess-1", status: "running" });
      const succeeded = makeJob({
        id: "live-1",
        sourceSessionId: "sess-1",
        status: "succeeded",
        sessionId: "sess-2",
        taskId: "task-9",
        hasHandoffSummary: true,
        updatedAt: "2026-10-15T12:01:00.000Z",
      });
      await harness.act(async () => {
        bridgeRef.current?.onStatusResetEvent(running);
        bridgeRef.current?.onStatusResetEvent(succeeded);
        await waitTick();
      });

      expect(completionSpy).toHaveBeenCalledWith(succeeded);
      expect(toastMocks.showToast).toHaveBeenCalledWith(expect.objectContaining({
        id: "session-reset-live-1",
        tone: "success",
        title: "New chat ready",
        action: expect.objectContaining({ label: "Open chat" }),
      }));

      // Stale 202 queued response after a fast SSE failure must not revert the job or toast.
      toastMocks.showToast.mockClear();
      let resolveStart!: (value: { job: SessionResetJobSummary; reused: boolean }) => void;
      apiMocks.startSessionReset.mockImplementationOnce(() => new Promise((resolve) => { resolveStart = resolve; }));
      const queuedFast = makeJob({ id: "fast-fail", sourceSessionId: "sess-fast", mode: "compact", status: "queued" });
      const failedFast = makeJob({
        id: "fast-fail",
        sourceSessionId: "sess-fast",
        mode: "compact",
        status: "failed",
        error: "Unsupported RPC",
        updatedAt: "2026-10-15T12:02:01.000Z",
      });
      await harness.act(async () => {
        const pending = captured.startReset("sess-fast", { mode: "compact" });
        bridgeRef.current?.onStatusResetEvent(queuedFast);
        bridgeRef.current?.onStatusResetEvent(failedFast);
        resolveStart({ job: queuedFast, reused: false });
        await pending;
        await waitTick();
      });
      expect(captured.getSessionJob("sess-fast")?.status).toBe("failed");
      expect(toastMocks.showToast).toHaveBeenCalledTimes(1);
      expect(toastMocks.showToast).toHaveBeenCalledWith(expect.objectContaining({
        id: "session-reset-fast-fail",
        tone: "error",
        title: "Compaction failed",
      }));
    } finally {
      await harness.cleanup();
      queryClient.clear();
    }
  });
});
