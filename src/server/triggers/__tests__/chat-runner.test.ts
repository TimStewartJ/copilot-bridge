import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setupTestDb } from "../../__tests__/helpers.js";
import { makeMockDeferSessionManager } from "../../__tests__/defer-test-helpers.js";
import { CHAT_WORK_WATCHDOG_INTERVAL_MS, LEASE_EXPIRED_ERROR, LEASE_MS, MAX_ATTEMPTS } from "../../chat-work-runner.js";
import { createDeferredPromptStore } from "../../deferred-prompt-store.js";
import type { DatabaseSync } from "../../db.js";
import { createGlobalBus } from "../../global-bus.js";
import { createSessionMetaStore } from "../../session-meta-store.js";
import { createHelmStore } from "../../helm/helm-store.js";
import { getProcessHost, HostExecError } from "../../process-host.js";
import { createTriggerChatRunner } from "../chat-runner.js";
import { parseTriggerResultPrompt } from "../messages.js";
import { createTriggerStore } from "../store.js";
import type { TriggerCreate } from "../types.js";

let db: DatabaseSync;

beforeEach(() => {
  db = setupTestDb();
  vi.useFakeTimers();
  // Windows may have both Path and PATH; blank both so no real file lookup runs under fake timers.
  for (const key of Object.keys(process.env)) {
    if (key.toUpperCase() === "PATH") vi.stubEnv(key, "");
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const command = ["fixture-status-cli", "pr", "checks", "7"];
const workerDecision = {
  kind: "chat", via: "worker",
  decision: { question: "Does the new comment ask for a review?", notifyMessage: "A review was requested." },
} as const;
const choice = (value: "notify" | "continue" | "worker") => [{
  kind: "choice", name: "route", value, tied: false, confidence: 1,
  probabilities: ["notify", "continue", "worker"].map(v => ({ value: v, probability: v === value ? 1 : 0 })),
}];
const exited = (code: number, stdout: string) =>
  new HostExecError({ message: `Command failed with exit code ${code}`, code }, stdout, "");

function setup(input: Partial<TriggerCreate> = {}) {
  const store = createTriggerStore(db);
  const outbox = createDeferredPromptStore(db);
  const trigger = store.create({
    prompt: "Check the build",
    sessionId: "session-1",
    when: { kind: "every", seconds: 300 },
    action: { kind: "chat", via: "worker" },
    nextRunAt: new Date(Date.now() - 1_000).toISOString(),
    ...input,
  });
  const sm = makeMockDeferSessionManager({ sessions: ["session-1"], defaultAction: "continue" }) as any;
  const execFile = vi.spyOn(getProcessHost(), "execFile");
  const runner = createTriggerChatRunner(store, sm, createGlobalBus());
  return { store, outbox, trigger, sm, execFile, runner };
}

describe("trigger chat runner", () => {
  it("ignores a worker result after its Helm chat is archived, even if restored before it returns", async () => {
    const helm = createHelmStore(db);
    helm.create("session-1");
    const { store, trigger, outbox, sm, runner } = setup();
    let finish!: () => void;
    sm.runDeferWorker = () => new Promise(resolve => {
      finish = () => resolve({ action: "notify", message: "Update" });
    });
    runner.start();
    await vi.advanceTimersByTimeAsync(0);
    const meta = createSessionMetaStore(db);
    meta.setArchived("session-1", true);
    meta.setArchived("session-1", false);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.get(trigger.id)).toMatchObject({ status: "cancelled", runCount: 0 });
    expect(outbox.listDeliveriesForSession("session-1")).toEqual([]);
    runner.shutdown();
  });

  it("runs a recurring worker trigger, carries its checkpoint forward and completes at its run limit", async () => {
    const { store, trigger, sm, runner } = setup({ maxRuns: 2 });
    sm.runDeferWorker = vi.fn()
      .mockResolvedValueOnce({ action: "continue", checkpoint: { buildId: 42 } })
      .mockResolvedValueOnce({ action: "continue" });

    runner.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(sm.runDeferWorker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      triggerId: trigger.id,
      recurring: true,
      parentSessionId: "session-1",
      runCount: 1,
      maxRuns: 2,
      isFinalRun: false,
      schedule: "every 5 min",
    }));
    expect(store.get(trigger.id)).toMatchObject({ status: "active", runCount: 1, fireCount: 1, checkpoint: { buildId: 42 } });

    await vi.advanceTimersByTimeAsync(300_000);
    expect(sm.runDeferWorker).toHaveBeenNthCalledWith(2, expect.objectContaining({ checkpoint: { buildId: 42 }, isFinalRun: true }));
    expect(store.get(trigger.id)).toMatchObject({ status: "completed", runCount: 2 });
    runner.shutdown();
  });

  it("keeps the first check as a baseline, then wakes the worker with old and new output only when it changes", async () => {
    const { store, trigger, sm, execFile, runner } = setup({
      check: { command, timeoutSeconds: 60, fireOn: "change" },
    });
    const workspace = join(tmpdir(), "chat-workspace");
    sm.getEffectiveSessionCwd = () => workspace;
    sm.runDeferWorker = vi.fn(async () => ({ action: "continue" }));
    execFile
      .mockRejectedValueOnce(exited(8, "pending\r\n"))
      .mockRejectedValueOnce(exited(8, "pending\n"))
      .mockResolvedValueOnce({ stdout: "pass\n", stderr: "" });

    runner.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(execFile).toHaveBeenCalledWith("fixture-status-cli", ["pr", "checks", "7"], expect.objectContaining({ cwd: workspace }));
    expect(store.get(trigger.id)).toMatchObject({ runCount: 1, fireCount: 0, lastCheck: { outcome: "baseline" } });

    await vi.advanceTimersByTimeAsync(300_000);
    expect(store.get(trigger.id)).toMatchObject({ runCount: 2, fireCount: 0, lastCheck: { outcome: "unchanged" } });
    expect(sm.runDeferWorker).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(300_000);
    expect(sm.runDeferWorker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      check: {
        command,
        fireOn: "change",
        previous: { exitCode: 8, stdout: "pending", stderr: "" },
        current: { exitCode: 0, stdout: "pass", stderr: "" },
      },
    }));
    const settled = store.get(trigger.id)!;
    expect(settled).toMatchObject({ runCount: 3, fireCount: 1, lastCheck: { outcome: "changed", output: { exitCode: 0 } } });
    expect(settled.checkPending).toBeUndefined();
    runner.shutdown();
  });

  describe("pre-worker decisions", () => {
    it("settles clear decisions before acquiring a worker, delivering only the preset and quoted evidence", async () => {
      const { store, outbox, trigger, sm, execFile, runner } = setup({
        check: { command, timeoutSeconds: 60, fireOn: "change" }, action: workerDecision,
      });
      const lease = vi.spyOn(sm, "tryAcquireDeferWorker");
      sm.askDecision = vi.fn().mockResolvedValueOnce(choice("continue")).mockResolvedValueOnce(choice("notify"));
      execFile.mockResolvedValueOnce({ stdout: "initial", stderr: "" })
        .mockResolvedValueOnce({ stdout: "routine", stderr: "" })
        .mockResolvedValueOnce({ stdout: "<review-request>", stderr: "" });
      runner.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(sm.askDecision).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(store.get(trigger.id)).toMatchObject({
        runCount: 2, fireCount: 1, lastCheck: { outcome: "changed", decision: { route: "continue" } },
      });
      expect(outbox.listDeliveriesForSession("session-1")).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(300_000);
      const [delivery] = outbox.listDeliveriesForSession("session-1");
      expect(delivery?.prompt).toContain(workerDecision.decision.notifyMessage);
      expect(delivery?.prompt).toContain("\\u003creview-request>");
      expect(sm.askDecision.mock.calls[1][0].context.value).toEqual({
        previous: { stdout: "routine", exitCode: 0 }, current: { stdout: "<review-request>", exitCode: 0 },
      });
      expect(store.get(trigger.id)).toMatchObject({ runCount: 3, fireCount: 2, lastCheck: { decision: { route: "notify" } } });
      expect(lease).not.toHaveBeenCalled();
      runner.shutdown();
    });

    it("retains a firing check across capacity waits when decision inference fails", async () => {
      const { store, trigger, sm, execFile, runner } = setup({
        check: { command, timeoutSeconds: 60, fireOn: "exit_code" }, action: workerDecision,
      });
      sm.askDecision = vi.fn().mockRejectedValue(new Error("Unavailable"));
      sm.runDeferWorker = vi.fn(async () => ({ action: "continue" }));
      sm.getSessionCapacityWait = () => "No worker capacity";
      execFile.mockRejectedValue(exited(10, "new comment"));
      runner.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.get(trigger.id)).toMatchObject({
        runCount: 0, checkPending: { stdout: "new comment", decision: { route: "worker", reason: "unavailable" } },
      });
      expect(sm.runDeferWorker).not.toHaveBeenCalled();
      sm.getSessionCapacityWait = () => undefined;
      runner.poke();
      await vi.advanceTimersByTimeAsync(0);
      expect(sm.runDeferWorker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        check: expect.objectContaining({ current: { stdout: "new comment", exitCode: 10, stderr: "" } }),
      }));
      expect(sm.askDecision).toHaveBeenCalledOnce();
      expect(execFile).toHaveBeenCalledOnce();
      expect(store.get(trigger.id)?.lastCheck?.decision).toEqual({ route: "worker", reason: "unavailable" });
      runner.shutdown();
    });

    it("does not deliver a decision that arrives after cancellation", async () => {
      const { store, trigger, sm, execFile, runner, outbox } = setup({
        check: { command, timeoutSeconds: 60, fireOn: "exit_code" }, action: workerDecision,
      });
      let finish!: (result: ReturnType<typeof choice>) => void;
      const decision = new Promise<ReturnType<typeof choice>>(resolve => { finish = resolve; });
      sm.askDecision = vi.fn(() => decision);
      execFile.mockRejectedValue(exited(10, "new comment"));
      runner.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(sm.askDecision).toHaveBeenCalledOnce();
      expect(store.cancel(trigger.id)).toBe(true);
      finish(choice("notify"));
      await vi.advanceTimersByTimeAsync(0);
      expect(store.get(trigger.id)).toMatchObject({ status: "cancelled", runCount: 0 });
      expect(outbox.listDeliveriesForSession("session-1")).toHaveLength(0);
      runner.shutdown();
    });

    it.each([[10, 1], [11, 3]])("keeps the worker's final report for exit %i with limit %i", async (code, maxRuns) => {
      const { store, trigger, sm, execFile, runner } = setup({
        check: { command, timeoutSeconds: 60, fireOn: "exit_code" }, action: workerDecision, maxRuns,
      });
      sm.askDecision = vi.fn();
      sm.runDeferWorker = vi.fn(async () => ({ action: "return", message: "Finished" }));
      execFile.mockRejectedValue(exited(code, "final status"));
      runner.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(sm.askDecision).not.toHaveBeenCalled();
      expect(sm.runDeferWorker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ isFinalRun: true }));
      expect(store.get(trigger.id)?.status).toBe("completed");
      runner.shutdown();
    });
  });

  it("lets an exit_code check send its output straight into the chat and stop the trigger, without a worker", async () => {
    const { store, outbox, trigger, sm, execFile, runner } = setup({
      check: { command, timeoutSeconds: 60, fireOn: "exit_code" },
      action: { kind: "chat", via: "message" },
      prompt: "The PR merged; continue the release.",
    });
    sm.runDeferWorker = vi.fn();
    const acquire = vi.spyOn(sm, "tryAcquireDeferWorker");
    execFile
      .mockResolvedValueOnce({ stdout: "open\n", stderr: "" })
      .mockRejectedValueOnce(exited(11, "merged\n"));

    runner.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.get(trigger.id)).toMatchObject({ status: "active", lastCheck: { outcome: "quiet" } });
    expect(outbox.listDeliveriesForSession("session-1")).toEqual([]);

    await vi.advanceTimersByTimeAsync(300_000);
    expect(acquire).not.toHaveBeenCalled();
    expect(store.get(trigger.id)).toMatchObject({ status: "completed", fireCount: 1, lastCheck: { outcome: "fired" } });
    const [delivery] = outbox.listDeliveriesForSession("session-1");
    expect(delivery).toMatchObject({ purpose: "delivery", sourceId: `trigger:${trigger.id}`, status: "pending" });
    expect(delivery!.prompt).toContain('"stdout": "merged"');
    expect(delivery!.prompt.endsWith("The PR merged; continue the release.")).toBe(true);
    runner.shutdown();
  });

  it("queues a message trigger's prompt while its chat is busy only because it waits on a question", async () => {
    const { store, outbox, trigger, sm, runner } = setup({ action: { kind: "chat", via: "message" }, name: "Version watch" });
    sm.isSessionBusy = () => true;
    sm.getPendingUserInputCount = () => 1;

    runner.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.get(trigger.id)).toMatchObject({ fireCount: 1 });
    expect(outbox.listDeliveriesForSession("session-1")).toEqual([
      expect.objectContaining({ sourceId: `trigger:${trigger.id}`, status: "pending" }),
    ]);
    runner.shutdown();
  });

  it("fails a check with an exit code outside the contract, keeping the trigger active", async () => {
    const { store, trigger, execFile, runner } = setup({ check: { command, timeoutSeconds: 60, fireOn: "exit_code" } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    execFile.mockRejectedValueOnce(exited(2, "boom\n"));

    runner.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.get(trigger.id)).toMatchObject({ status: "active", runCount: 1, attempts: 1, lastError: expect.stringContaining("exited with 2") });
    expect(warn).toHaveBeenCalled();
    runner.shutdown();
  });

  it("retries a failing one-time worker trigger and tells the chat when its tries run out", async () => {
    const { store, outbox, trigger, sm, runner } = setup({ when: { kind: "at", at: new Date().toISOString() } });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    sm.runDeferWorker = vi.fn(async () => { throw new Error("worker crashed"); });

    runner.start();
    for (let i = 0; i < MAX_ATTEMPTS + 1; i += 1) await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(sm.runDeferWorker).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    expect(store.get(trigger.id)).toMatchObject({ status: "failed", lastError: "worker crashed" });
    const [notice] = outbox.listDeliveriesForSession("session-1");
    expect(parseTriggerResultPrompt(notice!.prompt)).toMatchObject({ triggerId: trigger.id, continues: false });
    runner.shutdown();
  });

  it("counts a run whose lease expired while the Bridge was down as failed and keeps the schedule", async () => {
    const { store, trigger, runner } = setup();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const claimed = store.claimDue(trigger.id, LEASE_MS)!;
    expect(claimed).toBeDefined();
    await vi.advanceTimersByTimeAsync(LEASE_MS + CHAT_WORK_WATCHDOG_INTERVAL_MS);

    runner.start();
    await vi.advanceTimersByTimeAsync(0);
    const after = store.get(trigger.id)!;
    expect(after).toMatchObject({ status: "active", runCount: 1, lastError: LEASE_EXPIRED_ERROR });
    expect(Date.parse(after.nextRunAt!)).toBeGreaterThan(Date.now());
    runner.shutdown();
  });

  it("runs a trigger asked to run now ahead of its time, skipping its check, and keeps a cron trigger's next slot", async () => {
    const nextSlot = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
    const { store, trigger, sm, execFile, runner } = setup({
      when: { kind: "cron", cron: "0 * * * *", timezone: "UTC" },
      check: { command, timeoutSeconds: 60, fireOn: "change" },
      action: workerDecision,
      nextRunAt: nextSlot,
    });
    sm.runDeferWorker = vi.fn(async () => ({ action: "continue" }));
    sm.askDecision = vi.fn();
    expect(store.requestRunNow(trigger.id)).toBe(true);

    runner.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(execFile).not.toHaveBeenCalled();
    expect(sm.askDecision).not.toHaveBeenCalled();
    expect(sm.runDeferWorker).toHaveBeenCalledOnce();
    expect(store.get(trigger.id)).toMatchObject({ status: "active", runNow: false, nextRunAt: nextSlot, fireCount: 1 });
    runner.shutdown();
  });
});
