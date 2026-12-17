import { describe, expect, it, vi } from "vitest";
import { createSessionResetJobManager } from "../session-reset-job-manager.js";
import { SessionResetError } from "../session-manager.js";
import type { SessionResetJobSummary } from "../../shared/session-reset.js";

describe("createSessionResetJobManager", () => {
  it("runs compact and fresh jobs asynchronously, emits lean summaries, and keeps full text on get()", async () => {
    let resolveCompact!: (value: { mode: "compact"; sessionId: string; summary: string; tokensRemoved: number; messagesRemoved: number }) => void;
    let resolveFresh!: (value: { mode: "fresh"; previousSessionId: string; sessionId: string; taskId: string | null; handoffSummary: string; triggersRemainOnPrevious: boolean }) => void;
    const emitted: SessionResetJobSummary[] = [];
    let nextId = 1;
    let currentTime = Date.parse("2026-10-15T12:00:00.000Z");

    const manager = createSessionResetJobManager({
      createId: () => `reset-job-${nextId++}`,
      now: () => {
        currentTime += 1_000;
        return currentTime;
      },
      onJobChanged: (job) => emitted.push(job),
      beginReset: (input) => ({
        run: () => (
          input.mode === "compact"
            ? new Promise((resolve) => { resolveCompact = resolve; })
            : new Promise((resolve) => { resolveFresh = resolve; })
        ),
        cancel: vi.fn(),
      }),
    });

    const compactStart = manager.start({ sourceSessionId: "sess-1", mode: "compact" });
    expect(compactStart.reused).toBe(false);
    expect(compactStart.job).toMatchObject({
      id: "reset-job-1",
      sourceSessionId: "sess-1",
      mode: "compact",
      carryForward: false,
      status: "queued",
    });

    // Identical options reuse the active job; different mode or options throw busy.
    expect(manager.start({ sourceSessionId: "sess-1", mode: "compact" })).toMatchObject({
      reused: true,
      job: { id: "reset-job-1" },
    });
    expect(() => manager.start({ sourceSessionId: "sess-1", mode: "fresh", carryForward: true }))
      .toThrowError(SessionResetError);
    expect(() => manager.start({ sourceSessionId: "sess-1", mode: "compact", customInstructions: "Keep IDs" }))
      .toThrowError(SessionResetError);

    await Promise.resolve();
    expect(manager.get("reset-job-1")?.status).toBe("running");

    resolveCompact({
      mode: "compact",
      sessionId: "sess-1",
      summary: "Private full compact summary",
      tokensRemoved: 24_000,
      messagesRemoved: 10,
    });
    await vi.waitFor(() => expect(manager.get("reset-job-1")?.status).toBe("succeeded"));

    expect(manager.get("reset-job-1")).toMatchObject({
      status: "succeeded",
      sessionId: "sess-1",
      tokensRemoved: 24_000,
      messagesRemoved: 10,
      summary: "Private full compact summary",
    });
    // List and bus broadcasts never carry raw summary prose.
    expect("summary" in manager.list()[0]!).toBe(false);
    expect(emitted.every((entry) => !("summary" in entry) && !("handoffSummary" in entry))).toBe(true);

    const freshStart = manager.start({ sourceSessionId: "sess-1", mode: "fresh", carryForward: true });
    expect(freshStart.reused).toBe(false);
    await Promise.resolve();
    resolveFresh({
      mode: "fresh",
      previousSessionId: "sess-1",
      sessionId: "sess-2",
      taskId: "task-1",
      handoffSummary: "Carried forward bullets",
      triggersRemainOnPrevious: true,
    });
    await vi.waitFor(() => expect(manager.get(freshStart.job.id)?.status).toBe("succeeded"));

    expect(manager.get(freshStart.job.id)).toMatchObject({
      sessionId: "sess-2",
      taskId: "task-1",
      hasHandoffSummary: true,
      handoffSummary: "Carried forward bullets",
      triggersRemainOnPrevious: true,
    });
    const listEntry = manager.list({ sessionId: "sess-2" })[0]!;
    expect(listEntry).toMatchObject({ id: freshStart.job.id, hasHandoffSummary: true });
    expect("handoffSummary" in listEntry).toBe(false);
  });

  it("records failures, releases the active slot for retry, and cancels hold if scheduling throws", async () => {
    const cancel = vi.fn();
    const broken = createSessionResetJobManager({
      createId: () => "broken-1",
      beginReset: () => ({ run: async () => ({ mode: "compact", sessionId: "s", tokensRemoved: 0, messagesRemoved: 0 }), cancel }),
      schedule: () => { throw new Error("scheduler down"); },
    });
    expect(() => broken.start({ sourceSessionId: "s", mode: "compact" })).toThrow("scheduler down");
    expect(cancel).toHaveBeenCalledOnce();
    expect(broken.get("broken-1")).toBeUndefined();

    let attempt = 0;
    const manager = createSessionResetJobManager({
      createId: () => `attempt-${++attempt}`,
      beginReset: () => ({
        run: async () => {
          if (attempt === 1) throw new Error("RPC timed out");
          return { mode: "compact", sessionId: "s", tokensRemoved: 500, messagesRemoved: 2 };
        },
        cancel: vi.fn(),
      }),
    });

    const first = manager.start({ sourceSessionId: "s", mode: "compact" });
    await vi.waitFor(() => expect(manager.get(first.job.id)?.status).toBe("failed"));
    expect(manager.get(first.job.id)?.error).toBe("RPC timed out");

    const retry = manager.start({ sourceSessionId: "s", mode: "compact" });
    expect(retry.reused).toBe(false);
    await vi.waitFor(() => expect(manager.get(retry.job.id)?.status).toBe("succeeded"));
  });
});
