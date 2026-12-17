import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionError, ConnectionErrors } from "vscode-jsonrpc/node";
import { SessionCapacityError, SessionManager } from "../session-manager.js";
import { createEventBusRegistry } from "../event-bus.js";
import { createSessionTitlesStore } from "../session-titles.js";
import { createSessionPlaybookStore } from "../session-playbook-store.js";
import { createTelemetryStore } from "../telemetry-store.js";
import { createTestBus, freezeLifecycleDeadlines, makeAgentSessionStub, makeTestDir, setupTestDb } from "./helpers.js";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { readSessionLaunchContext } from "../session-launch-context.js";
import { PLACEHOLDER_TITLE_GUIDANCE } from "../session-context-block.js";
import type { AgentBackendDisconnect, AgentSessionConfig } from "../agent-backend/types.js";
import { AppliedPromptFingerprints } from "../session-prompt-fingerprint.js";
import { BACKEND_DISCONNECTED_MESSAGE, BACKEND_DISCONNECTED_NOT_RESUMED_MESSAGE } from "../backend-availability.js";
import { createSkillCatalog } from "../skill-catalog.js";
import { createTagStore } from "../tag-store.js";
import * as distributionMode from "../distribution-mode.js";

type FakeSession = {
  sessionId?: string;
  disconnect: ReturnType<typeof vi.fn>;
};

function fakeSession(sessionId?: string): FakeSession {
  return makeAgentSessionStub({
    sessionId: sessionId as string,
    disconnect: vi.fn().mockResolvedValue(undefined),
  });
}

function fakeSessionWithAgent(
  sessionId: string,
  initialStatus: "running" | "idle" | "completed" = "idle",
): FakeSession & {
  listTasks: ReturnType<typeof vi.fn>;
  cancelTask: ReturnType<typeof vi.fn>;
  removeTask: ReturnType<typeof vi.fn>;
  setStatus(status: "running" | "idle" | "completed" | "cancelled"): void;
} {
  let status: "running" | "idle" | "completed" | "cancelled" | "removed" = initialStatus;
  return makeAgentSessionStub({
    sessionId,
    disconnect: vi.fn().mockResolvedValue(undefined),
    listTasks: vi.fn(async () => ({
      tasks: status === "removed"
        ? []
        : [{ kind: "agent", id: `${sessionId}-agent`, status, executionMode: "background" }],
    })),
    cancelTask: vi.fn(async () => {
      status = "cancelled";
      return { cancelled: true };
    }),
    removeTask: vi.fn(async () => {
      status = "removed";
      return { removed: true };
    }),
    setStatus(nextStatus) {
      status = nextStatus;
    },
  });
}

function createManager(options: { telemetry?: boolean } = {}): {
  manager: any;
  telemetryStore?: ReturnType<typeof createTelemetryStore>;
} {
  const db = setupTestDb();
  const telemetryStore = options.telemetry ? createTelemetryStore(db) : undefined;
  const manager = new SessionManager({
    globalBus: createTestBus(),
    eventBusRegistry: createEventBusRegistry(),
    sessionTitles: createSessionTitlesStore(db),
    taskStore: {
      findTaskBySessionId: vi.fn().mockReturnValue(null),
      getTask: vi.fn().mockReturnValue(null),
    } as any,
    settingsStore: {
      getMcpServers: () => ({}),
      getSettings: () => ({ model: "claude-opus-4.7" }),
    } as any,
    telemetryStore,
    sessionPlaybookStore: createSessionPlaybookStore(db),
    config: { sessionMcpServers: {} },
    clientEnv: { BRIDGE_COPILOT_GITHUB_TOKEN: "" },
  }) as any;
  const stateRoot = makeTestDir("prompt-session-state");
  manager.getSessionStateDir = (sessionId: string) => join(stateRoot, sessionId);
  return { manager, telemetryStore };
}

describe("SessionManager retirement fencing", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  function runtime(manager: any, fence = vi.fn(async () => {})) {
    const backend = { fence, deleteSession: vi.fn(), resumeSession: vi.fn(), createSession: vi.fn(), stop: vi.fn(async () => {}) };
    const next = { start: vi.fn(async () => {}), fence: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
    manager.installBackend(backend);
    manager.deps.createBackend = vi.fn(() => next);
    return { backend, next };
  }

  it("fences a stuck idle lease by 60s, with no repeated cleanup or transcript deletion", async () => {
    const { manager, telemetryStore } = createManager({ telemetry: true });
    const { backend, next } = runtime(manager);
    const stuck = makeAgentSessionStub({
      listTasks: vi.fn(() => new Promise(() => {})),
      release: vi.fn(() => new Promise(() => {})),
      disconnect: vi.fn(),
    });
    await manager.cacheResumedSession("stuck", stuck);
    const cleanup = manager.evictAllCachedSessions();
    await vi.advanceTimersByTimeAsync(5_000);
    await cleanup;
    expect(stuck.listTasks).not.toHaveBeenCalled();
    expect(stuck.release).toHaveBeenCalledOnce();
    expect(stuck.disconnect).not.toHaveBeenCalled();
    expect(manager.cleanupOwnership.get(stuck)).toMatchObject({ phase: "quarantined" });
    await expect(manager.awaitSessionCleanup("stuck")).rejects.toThrow("could not complete");
    await vi.advanceTimersByTimeAsync(54_999);
    expect(backend.fence).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(backend.fence).toHaveBeenCalledOnce();
    expect(next.start).toHaveBeenCalledOnce();
    expect(manager.cleanupOwnership.size).toBe(0);
    expect(manager.getBackendStatus().lastDisconnect.reason).toBe("cleanup-stalled");
    expect(backend.deleteSession).not.toHaveBeenCalled();
    expect(telemetryStore!.querySpans({ name: "session.cache.disconnect" })[0].metadata)
      .toMatchObject({ outcome: "timed-out", generation: 1 });
  });

  it("keeps all barriers until fencing resolves and coalesces concurrent retirement deadlines", async () => {
    const { manager } = createManager();
    let finishFence!: () => void;
    const { backend, next } = runtime(manager, vi.fn(() => new Promise<void>((resolve) => { finishFence = resolve; })));
    let finishRelease!: () => void;
    const first = makeAgentSessionStub({
      disconnect: vi.fn(() => new Promise<void>((resolve) => { finishRelease = resolve; })),
    });
    const second = makeAgentSessionStub({ disconnect: vi.fn(() => new Promise(() => {})) });
    await manager.cacheResumedSession("one", first);
    await manager.cacheResumedSession("two", second);
    const cleanup = manager.evictAllCachedSessions();
    await vi.advanceTimersByTimeAsync(60_000);
    await cleanup;
    expect(backend.fence).toHaveBeenCalledOnce();
    expect(next.start).not.toHaveBeenCalled();
    expect(manager.cleanupOwnership.size).toBe(2);
    await expect(manager.awaitSessionCleanup("one")).rejects.toThrow();
    finishRelease();
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.cleanupOwnership.size).toBe(2);
    finishFence();
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.cleanupOwnership.size).toBe(0);
    expect(next.start).toHaveBeenCalledOnce();
    expect(first.disconnect).toHaveBeenCalledOnce();
    expect(second.disconnect).toHaveBeenCalledOnce();
  });

  it("fails closed without retrying when process fencing is uncertain", async () => {
    const { manager } = createManager();
    const { backend, next } = runtime(manager, vi.fn(async () => { throw new Error("process still alive"); }));
    const stuck = makeAgentSessionStub({ disconnect: vi.fn().mockRejectedValue(new Error("detach failed")) });
    await manager.cacheResumedSession("stuck", stuck);
    await manager.evictAllCachedSessions();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(backend.fence).toHaveBeenCalledOnce();
    expect(next.start).not.toHaveBeenCalled();
    expect(manager.cleanupOwnership.get(stuck)).toMatchObject({ phase: "operator-blocked" });
    expect(manager.getBackendStatus().lastRecoveryError).toContain("fencing rejected");
    expect(manager.backendRecoveryRetryTimer).toBeNull();
  });

  it("accepts late release before the deadline without retrying detach or recycling", async () => {
    const { manager } = createManager();
    const { backend } = runtime(manager);
    let finish!: () => void;
    const stuck = makeAgentSessionStub({
      disconnect: vi.fn(() => new Promise<void>((resolve) => { finish = resolve; })),
    });
    await manager.cacheResumedSession("stuck", stuck);
    const cleanup = manager.evictAllCachedSessions();
    await vi.advanceTimersByTimeAsync(5_000);
    await cleanup;
    expect(manager.cleanupOwnership.get(stuck).phase).toBe("quarantined");
    finish();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(manager.cleanupOwnership.size).toBe(0);
    expect(backend.fence).not.toHaveBeenCalled();
    expect(stuck.disconnect).toHaveBeenCalledOnce();
  });

  it("leaves 'agent' task 'running' cleanup to the runtime during retirement", async () => {
    const { manager } = createManager();
    runtime(manager);
    const stuck = makeAgentSessionStub({
      listTasks: vi.fn(async () => ({ tasks: [{ kind: "agent", status: "running", id: "child" }] })),
      cancelTask: vi.fn(async () => ({ cancelled: false })),
      removeTask: vi.fn(async () => ({ removed: false })),
      disconnect: vi.fn(async () => {}),
    });
    await manager.cacheResumedSession("stuck", stuck);
    await manager.evictAllCachedSessions();
    expect(stuck.listTasks).not.toHaveBeenCalled();
    expect(stuck.cancelTask).not.toHaveBeenCalled();
    expect(stuck.removeTask).not.toHaveBeenCalled();
    expect(stuck.disconnect).toHaveBeenCalledOnce();
    expect(manager.cleanupOwnership.size).toBe(0);
  });

  it("rejects a late no-timeout resume from a fenced generation before cache admission", async () => {
    const { manager } = createManager();
    const { backend } = runtime(manager);
    let finish!: (session: ReturnType<typeof makeAgentSessionStub>) => void;
    backend.resumeSession.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const resume = manager.withSessionResumeLifecycle({
      backend, sessionId: "late", sessionConfig: {}, cancellationMessage: "cancelled",
    });
    const rejected = expect(resume).rejects.toThrow("backend disconnected");
    await vi.advanceTimersByTimeAsync(0);
    manager.handleBackendDisconnect(backend, { at: new Date().toISOString(), reason: "connection-closed" });
    await vi.advanceTimersByTimeAsync(0);
    finish(makeAgentSessionStub({ sessionId: "late" }));
    await rejected;
    expect(manager.sessionObjects.has("late")).toBe(false);
    expect(backend.deleteSession).not.toHaveBeenCalled();
  });

  it("fails an interactive run inside the auto-resume cooldown with a clear message and marks it for attention", async () => {
    const { manager } = createManager();
    const { backend } = runtime(manager);
    const controller = () => ({ isCompleted: () => false, completeError: vi.fn() });
    const cooled = controller();
    const fresh = controller();
    manager.activeRunControllers.set("cooled", cooled);
    manager.activeRunControllers.set("fresh", fresh);
    vi.spyOn(manager, "getActiveRuns").mockReturnValue([
      { sessionId: "cooled", promptAccepted: true, attentionMode: "normal" },
      { sessionId: "fresh", promptAccepted: true, attentionMode: "normal" },
    ]);
    manager.backendAutoResumeAt.set("cooled", Date.now());
    const markAttention = vi.spyOn(manager, "markSessionAttention").mockImplementation(() => {});
    const recover = vi.spyOn(manager, "recoverBackendAfterDisconnect").mockResolvedValue(undefined);

    manager.handleBackendDisconnect(backend, { at: new Date().toISOString(), reason: "connection-closed" });

    expect(cooled.completeError).toHaveBeenCalledWith(BACKEND_DISCONNECTED_NOT_RESUMED_MESSAGE);
    expect(fresh.completeError).toHaveBeenCalledWith(BACKEND_DISCONNECTED_MESSAGE);
    expect(markAttention).toHaveBeenCalledExactlyOnceWith("cooled");
    expect(recover).toHaveBeenCalledWith(backend, [expect.objectContaining({ sessionId: "fresh" })], 0);
  });

  it("fences a failed replacement before attempting another and bounds recovery attempts", async () => {
    const { manager } = createManager();
    const { backend, next } = runtime(manager);
    const candidates = [next, ...Array.from({ length: 2 }, () => ({
      start: vi.fn(async () => {}), fence: vi.fn(async () => {}),
    }))];
    for (const candidate of candidates) candidate.start.mockRejectedValue(new Error("startup failed"));
    const queued = [...candidates];
    manager.deps.createBackend = vi.fn(() => queued.shift());
    manager.handleBackendDisconnect(backend, { at: new Date().toISOString(), reason: "connection-closed" });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(backend.fence).toHaveBeenCalledOnce();
    expect(next.fence).toHaveBeenCalledOnce();
    expect(next.fence.mock.invocationCallOrder[0]).toBeLessThan(candidates[1].start.mock.invocationCallOrder[0]);
    for (const candidate of candidates) {
      expect(candidate.start).toHaveBeenCalledOnce();
      expect(candidate.fence).toHaveBeenCalledOnce();
    }
    expect(manager.backendRecoveryRetryTimer).toBeNull();
  });

  it("does not recreate cleanup ownership from a late finally after acknowledged fencing", async () => {
    const { manager } = createManager();
    const { backend } = runtime(manager);
    const old = makeAgentSessionStub({ disconnect: vi.fn().mockRejectedValue(new Error("old transport closed")) });
    await manager.cacheResumedSession("old", old);
    manager.handleBackendDisconnect(backend, { at: new Date().toISOString(), reason: "connection-closed" });
    await vi.advanceTimersByTimeAsync(0);
    await manager.disposeSession("old", old, "late temporary name RPC finally");
    expect(old.disconnect).not.toHaveBeenCalled();
    expect(manager.cleanupOwnership.size).toBe(0);
    expect(manager.getBackendUnavailableReason()).toBeUndefined();
    expect(manager.getSessionCacheState().retainedContextWeight).toBe(0);
  });

  it("releases create and resume reservations after fencing even when raw RPCs never settle", async () => {
    const { manager } = createManager();
    const { backend } = runtime(manager);
    backend.resumeSession.mockImplementation(() => new Promise(() => {}));
    backend.createSession.mockImplementation(() => new Promise(() => {}));
    const resume = manager.withSessionResumeLifecycle({
      backend, sessionId: "never-resumed", sessionConfig: {}, cancellationMessage: "cancelled",
    });
    const resumeRejected = expect(resume).rejects.toThrow("backend disconnected");
    const reservation = await manager.beginSessionCreation({});
    const creation = manager.finishSessionCreation({
      client: backend, sessionConfig: {}, creationReservation: reservation, startedAt: Date.now(),
      cacheReason: "test", spanName: "test", logMessage: () => "created", cleanupLabel: "test",
    });
    const creationRejected = expect(creation).rejects.toThrow("backend disconnected");
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.getSessionCacheState().reservedContexts).toBe(2);
    manager.handleBackendDisconnect(backend, { at: new Date().toISOString(), reason: "connection-closed" });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all([resumeRejected, creationRejected]);
    expect(manager.getSessionCacheState().reservedContexts).toBe(0);
    expect(manager.isSessionBusy("never-resumed")).toBe(false);
    expect(manager.getLifecycleBlockingSessionCount()).toBe(0);
    expect(backend.deleteSession).not.toHaveBeenCalled();
  });

  it("retains an unfenced failed replacement for operator shutdown", async () => {
    const { manager } = createManager();
    const { backend, next } = runtime(manager);
    next.start.mockRejectedValue(new Error("startup failed"));
    next.fence.mockRejectedValue(new Error("candidate still alive"));
    manager.handleBackendDisconnect(backend, { at: new Date().toISOString(), reason: "connection-closed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.backendTransition).toMatchObject({ owner: next, phase: "blocked", blockedAtMs: expect.any(Number) });
    expect(manager.getBackendStatus().recoveryBlockedAt).toEqual(expect.any(String));
    await manager.gracefulShutdown();
    expect(next.stop).toHaveBeenCalledOnce();
    expect(backend.stop).not.toHaveBeenCalled();
  });

  it("does not lose a candidate disconnect reported during lifecycle publication", async () => {
    const { manager } = createManager();
    const { backend, next } = runtime(manager);
    const disconnected = {
      ...next,
      onDisconnect: vi.fn((handler: (info: AgentBackendDisconnect) => void) => {
        handler({ at: new Date().toISOString(), reason: "connection-closed" });
        expect(manager.getBackendUnavailableReason()).toBeDefined();
        return () => {};
      }),
    };
    const healthy = { start: vi.fn(async () => {}), fence: vi.fn(async () => {}) };
    manager.deps.createBackend = vi.fn().mockReturnValueOnce(disconnected).mockReturnValueOnce(healthy);
    manager.handleBackendDisconnect(backend, { at: new Date().toISOString(), reason: "connection-closed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(disconnected.fence).toHaveBeenCalledOnce();
    expect(healthy.start).toHaveBeenCalledOnce();
    expect(manager.backend).toBe(healthy);
    expect(manager.getBackendStatus().disconnectCount).toBe(2);
    expect(manager.getBackendUnavailableReason()).toBeUndefined();
  });

  it("keeps candidate ownership when lifecycle registration itself throws", async () => {
    const { manager } = createManager();
    const { backend, next } = runtime(manager);
    const candidate = { ...next, onDisconnect: vi.fn(() => { throw new Error("registration failed"); }) };
    manager.deps.createBackend = vi.fn(() => candidate);
    manager.handleBackendDisconnect(backend, { at: new Date().toISOString(), reason: "connection-closed" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(candidate.fence).toHaveBeenCalledOnce();
    expect(manager.backendTransition).toMatchObject({ owner: candidate, phase: "blocked" });
    expect(manager.deps.createBackend).toHaveBeenCalledOnce();
    expect(manager.getBackendUnavailableReason()).toContain("blocked");
  });

  it("quarantines a typed unsupported release without falling back to disconnect", async () => {
    const { manager } = createManager();
    runtime(manager);
    const session = makeAgentSessionStub({
      release: vi.fn(async () => ({ status: "unsupported" as const })),
      disconnect: vi.fn(),
    });
    await manager.cacheResumedSession("typed", session);
    await manager.evictAllCachedSessions();
    expect(session.release).toHaveBeenCalledOnce();
    expect(session.disconnect).not.toHaveBeenCalled();
    expect(manager.cleanupOwnership.get(session)).toMatchObject({ phase: "quarantined" });
  });

  describe("when the release deadline passes on a runtime that reported no failure", () => {
    function gate<T>() {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((yes) => { resolve = yes; });
      return { promise, resolve };
    }

    /** A cached session whose release stays open until `finish()`, past the 5 s quarantine. */
    async function stalledRelease(manager: any) {
      const release = gate<void>();
      const session = makeAgentSessionStub({ disconnect: vi.fn(() => release.promise) });
      await manager.cacheResumedSession("stuck", session);
      const cleanup = manager.evictAllCachedSessions();
      await vi.advanceTimersByTimeAsync(5_000);
      await cleanup;
      return { session, finish: () => release.resolve() };
    }

    it("fences one ping after the deadline when the runtime answers and the lease is still held", async () => {
      const { manager } = createManager();
      const { backend, next } = runtime(manager);
      const diagnosticPing = vi.fn(async () => "responsive");
      const probeHealth = vi.fn(async () => true);
      Object.assign(backend, { diagnosticPing, probeHealth });
      await stalledRelease(manager);
      await vi.advanceTimersByTimeAsync(54_999);
      expect(diagnosticPing).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(diagnosticPing).toHaveBeenCalledOnce();
      expect(probeHealth).not.toHaveBeenCalled();
      expect(backend.fence).toHaveBeenCalledOnce();
      expect(next.start).toHaveBeenCalledOnce();
      expect(manager.getBackendStatus().lastDisconnect.reason).toBe("cleanup-stalled");
    });

    it("keeps a runtime whose release reply arrives once the Bridge has caught up", async () => {
      const { manager } = createManager();
      const { backend } = runtime(manager);
      const caughtUp = gate<boolean>();
      const diagnosticPing = vi.fn(async () => "timeout");
      const probeHealth = vi.fn((_timeoutMs?: number, _reason?: string) => caughtUp.promise);
      Object.assign(backend, { diagnosticPing, probeHealth });
      const { session, finish } = await stalledRelease(manager);
      await vi.advanceTimersByTimeAsync(55_000);
      expect(diagnosticPing).toHaveBeenCalledOnce();
      expect(probeHealth).toHaveBeenCalledWith(undefined, expect.stringMatching(/^cleanup-stalled: session stuck, lease /));
      expect(manager.cleanupOwnership.get(session)).toMatchObject({ phase: "quarantined" });

      // The backlog drains: the reply the runtime sent long ago is handled, then the probe's pong.
      finish();
      await vi.advanceTimersByTimeAsync(0);
      caughtUp.resolve(true);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(backend.fence).not.toHaveBeenCalled();
      expect(diagnosticPing).toHaveBeenCalledOnce();
      expect(manager.cleanupOwnership.size).toBe(0);
      expect(manager.getSessionCacheState()).toMatchObject({ retainedParents: 0, failedCleanup: 0 });
      expect(manager.getBackendUnavailableReason()).toBeUndefined();
    });

    it("gives a release whose later step waited on the Bridge one more budget, and only one", async () => {
      const { manager } = createManager();
      const { backend } = runtime(manager);
      const diagnosticPing = vi.fn(async () => "timeout");
      // Healthy at once, like an in-flight probe answered by an earlier ping.
      const probeHealth = vi.fn(async () => true);
      Object.assign(backend, { diagnosticPing, probeHealth });
      await stalledRelease(manager);
      await vi.advanceTimersByTimeAsync(55_000);
      // The pong proves nothing about a reply to a request sent after it, so nothing is fenced yet.
      expect(diagnosticPing.mock.invocationCallOrder[0]).toBeLessThan(probeHealth.mock.invocationCallOrder[0]!);
      expect(backend.fence).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(59_999);
      expect(diagnosticPing).toHaveBeenCalledOnce();
      expect(backend.fence).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      // Behind again at the second deadline: the wait is not extended a second time.
      expect(diagnosticPing).toHaveBeenCalledTimes(2);
      expect(probeHealth).toHaveBeenCalledTimes(2);
      expect(backend.fence).toHaveBeenCalledOnce();
      expect(manager.getBackendStatus().lastDisconnect.reason).toBe("cleanup-stalled");
    });

    it("keeps the runtime when the release completes inside the extra budget", async () => {
      const { manager } = createManager();
      const { backend } = runtime(manager);
      const diagnosticPing = vi.fn(async () => "timeout");
      Object.assign(backend, { diagnosticPing, probeHealth: vi.fn(async () => true) });
      const { finish } = await stalledRelease(manager);
      await vi.advanceTimersByTimeAsync(55_000 + 30_000);
      finish();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(backend.fence).not.toHaveBeenCalled();
      expect(diagnosticPing).toHaveBeenCalledOnce();
      expect(manager.cleanupOwnership.size).toBe(0);
    });

    it("fences after the extra budget when the runtime then answers and the lease is still held", async () => {
      const { manager } = createManager();
      const { backend } = runtime(manager);
      const diagnosticPing = vi.fn().mockResolvedValueOnce("timeout").mockResolvedValue("responsive");
      const probeHealth = vi.fn(async () => true);
      Object.assign(backend, { diagnosticPing, probeHealth });
      await stalledRelease(manager);
      await vi.advanceTimersByTimeAsync(55_000 + 59_999);
      expect(backend.fence).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(backend.fence).toHaveBeenCalledOnce();
      expect(probeHealth).toHaveBeenCalledOnce();
    });

    it.each(["rejected", "refused"] as const)("fences a %s release at the deadline without sending a ping", async (kind) => {
      const { manager } = createManager();
      const { backend } = runtime(manager);
      const diagnosticPing = vi.fn(async () => "timeout");
      const probeHealth = vi.fn(() => new Promise<boolean>(() => {}));
      Object.assign(backend, { diagnosticPing, probeHealth });
      const session = makeAgentSessionStub(kind === "rejected"
        ? { disconnect: vi.fn().mockRejectedValue(new Error("detach failed")) }
        : { release: vi.fn(async () => ({ status: "uncertain" as const })), disconnect: vi.fn() });
      await manager.cacheResumedSession("stuck", session);
      await manager.evictAllCachedSessions();
      expect(manager.cleanupOwnership.get(session)).toMatchObject({ phase: "quarantined", failed: true });
      await vi.advanceTimersByTimeAsync(59_999);
      expect(backend.fence).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(backend.fence).toHaveBeenCalledOnce();
      expect(diagnosticPing).not.toHaveBeenCalled();
      expect(probeHealth).not.toHaveBeenCalled();
      expect(manager.getBackendStatus().lastDisconnect.reason).toBe("cleanup-stalled");
    });

    it("leaves the recovery to the probe when it declares the runtime lost", async () => {
      const { manager, telemetryStore } = createManager({ telemetry: true });
      let reportLoss!: (info: { at: string; reason: string; detail: string }) => void;
      const backend = {
        fence: vi.fn(async () => {}), stop: vi.fn(async () => {}),
        onDisconnect: vi.fn((handler: typeof reportLoss) => { reportLoss = handler; return () => {}; }),
        diagnosticPing: vi.fn(async () => "timeout"),
        probeHealth: vi.fn(async (_timeoutMs?: number, reason?: string) => {
          reportLoss({ at: new Date().toISOString(), reason: "health-probe-failed", detail: `${reason}: 3 consecutive pings` });
          return false;
        }),
      };
      const next = { start: vi.fn(async () => {}), fence: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
      manager.installBackend(backend);
      manager.deps.createBackend = vi.fn(() => next);
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      await stalledRelease(manager);
      await vi.advanceTimersByTimeAsync(55_000);
      expect(backend.fence).toHaveBeenCalledOnce();
      expect(next.start).toHaveBeenCalledOnce();
      expect(manager.cleanupOwnership.size).toBe(0);
      expect(manager.getBackendStatus()).toMatchObject({
        disconnectCount: 1,
        lastDisconnect: { reason: "health-probe-failed", detail: expect.stringMatching(/^cleanup-stalled: session stuck, /) },
      });
      expect(telemetryStore!.querySpans({ name: "backend.disconnect" }).map((span) => span.metadata))
        .toEqual([expect.objectContaining({ origin: "runtime", reason: "health-probe-failed" })]);
      expect(error.mock.calls.flat().join("\n")).not.toContain("Cannot fence unowned runtime lease");
    });

    it("stands aside for a recovery that starts while it waits for the ping", async () => {
      const { manager } = createManager();
      let finishFence!: () => void;
      const { backend, next } = runtime(manager, vi.fn(() => new Promise<void>((resolve) => { finishFence = resolve; })));
      const ping = gate<string>();
      Object.assign(backend, { diagnosticPing: vi.fn(() => ping.promise) });
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const { session } = await stalledRelease(manager);
      await vi.advanceTimersByTimeAsync(55_000);
      manager.handleBackendDisconnect(backend, { at: new Date().toISOString(), reason: "connection-closed" });
      await vi.advanceTimersByTimeAsync(0);
      ping.resolve("responsive");
      await vi.advanceTimersByTimeAsync(0);
      expect(manager.cleanupOwnership.get(session)).toMatchObject({ phase: "quarantined" });
      expect(manager.getBackendStatus()).toMatchObject({ disconnectCount: 1, lastDisconnect: { reason: "connection-closed" } });
      expect(error.mock.calls.flat().join("\n")).not.toContain("Cannot fence unowned runtime lease");
      finishFence();
      await vi.advanceTimersByTimeAsync(0);
      expect(backend.fence).toHaveBeenCalledOnce();
      expect(next.start).toHaveBeenCalledOnce();
      expect(manager.cleanupOwnership.size).toBe(0);
    });
  });
});


describe("SessionManager bounded session lifecycle", () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.useRealTimers());

  it("persists launch context and renders the same schedule prompt on resume", async () => {
    const { manager } = createManager();
    const task = {
      id: "task-1", title: "New Task", kind: "task", muted: false, status: "active",
      notes: "", workItems: [], pullRequests: [{ repoId: "repo", repoName: "owner/repo", prId: 42, provider: "github" }],
    };
    manager.deps.taskStore.getTask.mockReturnValue(task);
    const createSession = vi.fn(async (_config: unknown) => fakeSession("launch-test"));
    manager.backend = { createSession };
    await manager.createTaskSession("task-1", "New Task", [], "", undefined,
      { name: "Daily", type: "cron", runCount: 2 });
    const initial = createSession.mock.calls[0]?.[0] as any;
    const persisted = readSessionLaunchContext(manager.getSessionStateDir("launch-test"));
    expect(persisted).toEqual({ scheduleContext: { name: "Daily", type: "cron", runCount: 2 } });
    // A chat no one chose a playbook for has none until the agent or the user picks one.
    expect(manager.getSessionPlaybook("launch-test")).toEqual({});
    const resumed = manager.buildSessionConfig({ sessionId: "launch-test", task, forResume: true });
    expect(resumed.systemMessage).toEqual(initial.systemMessage);
    // Links are task state: they travel in bridge_context with user messages, not in the prompt.
    expect(resumed.systemMessage.content).not.toContain("owner/repo");
    expect(resumed.systemMessage.content).toContain("run #3");
    // The naming request follows the live title, so it never outlives the placeholder.
    expect(resumed.systemMessage.content).not.toContain(PLACEHOLDER_TITLE_GUIDANCE);
    manager.findLinkedTask = () => task;
    const first = manager.prepareTurnContext("launch-test");
    expect(first.block).toContain("Linked PRs: owner/repo #42");
    expect(first.block).toContain(PLACEHOLDER_TITLE_GUIDANCE);
    first.commit();
    manager.findLinkedTask = () => ({ ...task, title: "Weekly report" });
    const afterRename = manager.prepareTurnContext("launch-test").block;
    expect(afterRename).toContain('Task: "Weekly report"');
    expect(afterRename).not.toContain(PLACEHOLDER_TITLE_GUIDANCE);
    await manager.evictAllCachedSessions();
  });

  it.each([
    ["Bridge", join(import.meta.dirname, ".."), false],
    ["other", join(import.meta.dirname, "..", "..", "..", "..", "example-workspace"), true],
  ] as const)("uses the disposable worker's %s cwd for staging eligibility", async (_label, cwd, excluded) => {
    const { manager } = createManager();
    vi.spyOn(distributionMode, "isBridgeSourceManagementAvailable").mockReturnValue(true);
    const createSession = vi.fn(async (config: AgentSessionConfig) => fakeSession(String(config.sessionId)));
    manager.backend = { createSession, listModels: async () => [], deleteSession: async () => undefined };
    const tagStore = createTagStore(setupTestDb());
    const tag = tagStore.createTag("Example worker");
    tagStore.setEntityTags("task", "task-1", [tag.id]);
    manager.deps.tagStore = tagStore;
    const pack = { id: "worker", name: "Worker", root: makeTestDir("worker-pack") };
    manager.deps.skillPacks = { activeRoots: (tags?: string[]) => tags?.includes(tag.name) ? [pack] : [] };

    const worker = await manager.createDisposableWorkerSession({
      clientName: "Example Worker",
      systemPrompt: "Check the workspace.",
      tools: [],
      task: { id: "task-1", cwd },
    });
    try {
      const config = createSession.mock.calls[0]![0];
      expect(config.workingDirectory).toBe(cwd);
      expect(config.excludedTools).toContain("ask_user");
      expect((config.excludedTools as string[]).includes("staging_init")).toBe(excluded);
      expect(manager.getSessionSkillPacks(worker.session.sessionId)).toEqual([pack]);
    } finally {
      await worker.dispose();
    }
    expect(manager.getSessionSkillPacks(worker.session.sessionId)).toEqual([]);
  });

  describe("playbooks", () => {
    const baseTask = { id: "task-1", title: "Playbook task", kind: "task", muted: false, status: "active", notes: "", workItems: [], pullRequests: [] };
    const PLAYBOOKS: Record<string, any> = {
      watch: { id: "watch", kind: "playbook", label: "Watch", description: "Playbook: watch one source.", comparePrevious: true, evidence: ["baseline"], extends: [], roles: [] },
      research: { id: "research", kind: "playbook", label: "Research", description: "Playbook: answer with sources.", comparePrevious: false, evidence: ["sourced"], extends: [], roles: [] },
    };
    const catalog = {
      current: () => [...Object.values(PLAYBOOKS), { id: "local-notes", kind: undefined, extends: ["research"], roles: [], evidence: [] }],
      findPlaybook: (name: string | undefined) => (name ? PLAYBOOKS[name] : undefined),
    };

    async function createTaskSessionConfig(
      manager: any,
      sessionId: string,
      task: Record<string, unknown>,
      scheduleContext?: Record<string, unknown>,
      options: Record<string, unknown> = {},
    ) {
      manager.deps.skillCatalog = catalog;
      manager.deps.taskStore.getTask.mockReturnValue(task);
      const createSession = vi.fn(async (_config: unknown) => fakeSession(sessionId));
      manager.backend = { createSession };
      await manager.createTaskSession("task-1", String(task.title), [], "", task.cwd, scheduleContext, options);
      return createSession.mock.calls[0]?.[0] as any;
    }

    it("starts a chat on its launch choice, else its schedule's pin, and lets the task pin outrank the schedule", async () => {
      const { manager } = createManager();
      await createTaskSessionConfig(manager, "scheduled", baseTask, { name: "Watch", type: "cron", runCount: 0, playbook: "watch" });
      expect(manager.getSessionPlaybook("scheduled")).toEqual({ playbook: "watch", source: "schedule", label: "Watch" });

      await createTaskSessionConfig(manager, "explicit", baseTask,
        { name: "Watch", type: "cron", runCount: 0, playbook: "watch" }, { playbook: "research" });
      expect(manager.getSessionPlaybook("explicit")).toEqual({ playbook: "research", source: "user", label: "Research" });

      manager.findLinkedTask = () => ({ ...baseTask, playbook: "research" });
      expect(manager.getSessionPlaybook("scheduled")).toEqual({ playbook: "research", source: "task", label: "Research" });
      await manager.evictAllCachedSessions();
    });

    it("gives a scheduled run of a comparing playbook the previous run's final report and keeps it for resume", async () => {
      const { manager } = createManager();
      const previousDir = manager.getSessionStateDir("previous-run");
      mkdirSync(previousDir, { recursive: true });
      writeFileSync(join(previousDir, "events.jsonl"), [
        { type: "assistant.message", data: { content: "Checking listings.", toolRequests: [{ name: "web_fetch" }] } },
        { type: "assistant.turn_end", data: {} },
        { type: "assistant.message", timestamp: "2026-09-25T15:00:00.000Z", data: { content: "Three units open at Maple Court.", toolRequests: [] } },
        { type: "assistant.message", agentId: "child", data: { content: "Sub-agent notes" } },
        { type: "assistant.turn_end", data: {} },
      ].map((event) => JSON.stringify(event)).join("\n"));

      const config = await createTaskSessionConfig(manager, "watch-run", baseTask,
        { name: "Watch", type: "cron", runCount: 3, playbook: "watch", previousSessionId: "previous-run" });
      expect(config.systemMessage.content).toContain('<previous_run_report completed_at="2026-09-25T15:00:00.000Z">');
      expect(config.systemMessage.content).toContain("Three units open at Maple Court.");
      expect(config.systemMessage.content).not.toContain("Sub-agent notes");

      const resumed = manager.buildSessionConfig({ sessionId: "watch-run", task: baseTask, forResume: true });
      expect(resumed.systemMessage).toEqual(config.systemMessage);

      const researchConfig = await createTaskSessionConfig(manager, "research-run", baseTask,
        { name: "Digest", type: "cron", runCount: 3, playbook: "research", previousSessionId: "previous-run" });
      expect(researchConfig.systemMessage.content).not.toContain("<previous_run_report");
      await manager.evictAllCachedSessions();
    });

    it("never treats an unfinished previous run as a finished report", async () => {
      const { manager } = createManager();
      const unfinishedDir = manager.getSessionStateDir("unfinished-run");
      mkdirSync(unfinishedDir, { recursive: true });
      writeFileSync(join(unfinishedDir, "events.jsonl"), [
        { type: "assistant.message", data: { content: "Interim: two of five sites checked.", toolRequests: [] } },
      ].map((event) => JSON.stringify(event)).join("\n"));
      await expect(manager.readPreviousRunReport("unfinished-run")).resolves.toEqual({ status: "running" });

      const busy = vi.spyOn(manager, "isSessionBusy").mockReturnValue(true);
      await expect(manager.readPreviousRunReport("previous-busy")).resolves.toEqual({ status: "running" });
      busy.mockRestore();
      await expect(manager.readPreviousRunReport("never-ran")).resolves.toBeUndefined();
    });

    it("refuses unknown chats, failed creations, uninstalled playbooks and chats that do not use playbooks", async () => {
      const { manager } = createManager();
      manager.deps.skillCatalog = catalog;
      await expect(manager.setSessionPlaybook("missing", "watch", "user")).rejects.toThrow("Session not found");

      const failed = Promise.reject(new Error("create failed"));
      failed.catch(() => undefined);
      manager.pendingSessionCreations.set("failed-create", failed);
      await expect(manager.setSessionPlaybook("failed-create", "watch", "user")).rejects.toThrow(/creation failed/);
      manager.pendingSessionCreations.delete("failed-create");

      mkdirSync(manager.getSessionStateDir("chat"), { recursive: true });
      await expect(manager.setSessionPlaybook("chat", "unknown-playbook", "user")).rejects.toThrow(/not installed/);

      mkdirSync(manager.getSessionStateDir("helm-chat"), { recursive: true });
      manager.deps.resolveSessionProfile = (sessionId: string) => (sessionId === "helm-chat" ? { apply: (cfg: unknown) => cfg } : undefined);
      await expect(manager.setSessionPlaybook("helm-chat", "watch", "user")).rejects.toThrow(/does not use playbooks/);
      expect(manager.getSessionPlaybook("helm-chat")).toBeUndefined();
    });

    it("lets Helm's chat use playbooks and offers the Helm playbook only there", async () => {
      const { manager } = createManager();
      const helm = { id: "helm", kind: "playbook", label: "Helm", description: "Playbook: Helm's own chat.", comparePrevious: false, evidence: [], extends: [], roles: [] };
      manager.deps.skillCatalog = {
        current: () => [...Object.values(PLAYBOOKS), helm],
        findPlaybook: (name: string | undefined) => (name === "helm" ? helm : name ? PLAYBOOKS[name] : undefined),
      };
      manager.findLinkedTask = () => undefined;
      for (const id of ["chat", "helm-chat"]) mkdirSync(manager.getSessionStateDir(id), { recursive: true });
      manager.deps.resolveSessionProfile = (sessionId: string) => (sessionId === "helm-chat"
        ? { usesPlaybooks: true, apply: (cfg: unknown) => cfg, conversationContext: () => "<helm_task_index/>" }
        : undefined);

      expect(manager.prepareTurnContext("chat").block).not.toContain("- helm (Helm)");
      const first = manager.prepareTurnContext("helm-chat");
      expect(first.block).toContain("<helm_task_index/>");
      expect(first.block).toContain("- helm (Helm)");
      expect(first.block).not.toContain("not linked to a Bridge task");
      first.commit();
      await expect(manager.setSessionPlaybook("helm-chat", "helm", "user")).resolves.toMatchObject({ playbook: "helm" });
      const next = manager.prepareTurnContext("helm-chat").block;
      expect(next).toContain('Active playbook: helm ("Helm")');
      expect(next).not.toContain("<helm_task_index/>");
    });

    it("offers a bundled playbook at startup and after an inactive pack shadows it globally", async () => {
      const { manager } = createManager();
      const home = makeTestDir("playbook-home");
      const pack = { id: "inactive", name: "Inactive", root: makeTestDir("inactive-pack") };
      mkdirSync(join(pack.root, "research"));
      writeFileSync(join(pack.root, "research", "SKILL.md"), "---\nname: research\nmetadata:\n  bridge-kind: helper\n---\nHelper.");
      const skillCatalog = createSkillCatalog({ getCopilotHome: () => home, listPackRoots: () => [pack] });
      manager.deps.skillCatalog = skillCatalog;
      mkdirSync(manager.getSessionStateDir("chat"), { recursive: true });

      expect(manager.prepareTurnContext("chat").block).toContain("- research:");
      await skillCatalog.refresh();
      expect(skillCatalog.findPlaybook("research")).toBeUndefined();
      expect(manager.prepareTurnContext("chat").block).toContain("- research (Research):");
      await expect(manager.setSessionPlaybook("chat", "research", "agent")).resolves.toMatchObject({ playbook: "research" });
    });

    it("tells the agent about a playbook change in the next message without evicting the chat", async () => {
      const { manager } = createManager();
      manager.deps.skillCatalog = catalog;
      mkdirSync(manager.getSessionStateDir("chat"), { recursive: true });
      manager.findLinkedTask = () => undefined;
      const evict = vi.spyOn(manager, "evictCachedSession");
      const emitted: unknown[] = [];
      manager.deps.globalBus.subscribe((event: unknown) => emitted.push(event));

      // The first message names the installed playbooks and asks for a choice.
      const first = manager.prepareTurnContext("chat");
      expect(first.block).toContain("call playbook_select");
      expect(first.block).toContain("- watch (Watch):");
      expect(first.block).toContain("- research (Research):");
      first.commit();
      expect(manager.prepareTurnContext("chat").block).toBeUndefined();
      await expect(manager.setSessionPlaybook("chat", "research", "user"))
        .resolves.toEqual({ playbook: "research", source: "user", label: "Research" });
      expect(evict).not.toHaveBeenCalled();
      expect(emitted).toContainEqual(expect.objectContaining({ type: "session:playbook", sessionId: "chat" }));
      const delivery = manager.prepareTurnContext("chat");
      expect(delivery.block).toContain('Active playbook: research ("Research"); the user chose it.');
      expect(delivery.block).toContain("local-notes");
      delivery.commit();

      await manager.setSessionPlaybook("chat", null, "user");
      expect(manager.prepareTurnContext("chat").block).toContain("No playbook is chosen for this chat yet.");
    });
  });

  it("records only accepted applied configs and retains comparison across handle eviction", async () => {
    const { manager, telemetryStore } = createManager({ telemetry: true });
    const config = { systemMessage: { mode: "customize", content: "first" }, mcpServers: {} };
    const spans = () => telemetryStore!.querySpans({ name: "session.prompt.applied", sessionId: "fingerprint" });
    const session = fakeSession("fingerprint");
    await manager.cacheSession("fingerprint", session, config, "create");
    manager.buildSessionConfig({ sessionId: "fingerprint", forResume: true });
    await manager.cacheSession("fingerprint", session, { ...config, systemMessage: { content: "not applied" } });
    const backend = { resumeSession: vi.fn() };
    manager.backend = backend;
    await manager.withSessionResumeLifecycle({
      backend, sessionId: "fingerprint", sessionConfig: config,
      reuseCachedSession: true, cancellationMessage: "cancelled",
    });
    expect(backend.resumeSession).not.toHaveBeenCalled();
    expect(spans()).toHaveLength(1);
    await manager.evictAllCachedSessions();
    // Simulate losing all process-local fingerprints while retaining telemetry.
    manager.appliedPromptFingerprints = new AppliedPromptFingerprints(telemetryStore!);
    await manager.cacheResumedSession("fingerprint", fakeSession("fingerprint"), config);
    expect(spans()).toHaveLength(2);
    expect(spans()[0].metadata).toMatchObject({ previousRead: "persisted" });
    expect(spans().map((span) => span.metadata)).toContainEqual(expect.objectContaining({
      comparison: "previous_applied", cacheBreakCandidate: false, changedCategories: [],
    }));
    await manager.evictAllCachedSessions();
    await manager.cacheResumedSession("fingerprint", fakeSession("fingerprint"), {
      ...config, systemMessage: { mode: "customize", content: "changed" },
    });
    expect(spans().map((span) => span.metadata)).toContainEqual(expect.objectContaining({
      cacheBreakCandidate: true, changedCategories: ["systemMessage", "content"],
    }));
    expect(JSON.stringify(spans())).not.toContain('"content":"changed"');
    await manager.evictAllCachedSessions();
  });

  it("forcibly evicts only idle cached session trees", async () => {
    const { manager } = createManager();
    const idle = fakeSession("idle");
    const active = fakeSession("active");
    const running = fakeSessionWithAgent("running", "running");
    manager.sessionObjects.set("idle", idle);
    manager.sessionObjects.set("active", active);
    manager.sessionObjects.set("running", running);
    manager.getActiveSessions = () => ["active"];
    await manager.agentRegistry.refresh("running", "test");

    await expect(manager.evictIdleCachedSessions()).resolves.toEqual({
      evictedSessions: 1,
      protectedSessions: 2,
    });

    expect(idle.disconnect).toHaveBeenCalledTimes(1);
    expect(active.disconnect).not.toHaveBeenCalled();
    expect(running.disconnect).not.toHaveBeenCalled();
    expect([...manager.sessionObjects.keys()]).toEqual(["active", "running"]);
  });

  it("defers a catalog refresh through an idle parent's running agent and its delayed wake", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { manager } = createManager();
    const id = "waiting";
    const parent = fakeSessionWithAgent(id, "running");
    await manager.cacheResumedSession(id, parent);
    await manager.agentRegistry.refresh(id, "launched");
    await expect(manager.setSessionContext(id, { taskId: null })).rejects.toThrow("agents to finish");
    expect(() => manager.resetSessionWorkspace(id)).toThrow("agents to finish");
    await manager.evictAllCachedSessions();
    await manager.awaitPendingConfigRefresh(id);
    expect(parent.disconnect).not.toHaveBeenCalled();

    parent.listTasks.mockResolvedValue({ tasks: [{
      kind: "agent", id: `${id}-agent`, status: "idle", executionMode: "background", idleSince: new Date().toISOString(),
    }] });
    await manager.agentRegistry.refresh(id, "finished");
    expect(manager.getLifecycleBlockingSessionIds()).toContain(id);
    await manager.awaitPendingConfigRefresh(id);
    expect(parent.disconnect).not.toHaveBeenCalled();

    // Even a lost notification cannot pin the handle or lose the catalog change.
    vi.setSystemTime(Date.now() + 75_000);
    expect(manager.getLifecycleBlockingSessionIds()).toContain(id);
    vi.setSystemTime(Date.now() + 45_000);
    await manager.agentRegistry.refresh(id, "settled");
    expect(manager.getLifecycleBlockingSessionIds()).not.toContain(id);
    await manager.awaitPendingConfigRefresh(id);
    await manager._drainCacheQueue();
    expect(parent.disconnect).toHaveBeenCalledTimes(1);
  });

  it("evicts by total parent plus agent context weight", async () => {
    const { manager } = createManager();
    manager.maxCachedSessions = 10;
    manager.maxCachedContexts = 2;
    const first = fakeSessionWithAgent("first");
    const second = fakeSession("second") as FakeSession & { sessionId: string };

    await manager.cacheResumedSession("first", first);
    await manager.agentRegistry.refresh("first", "test");
    await manager._drainCacheQueue();
    await manager.cacheResumedSession("second", second);
    await manager._drainCacheQueue();

    expect([...manager.sessionObjects.keys()]).toEqual(["second"]);
    expect(first.disconnect).toHaveBeenCalledTimes(1);
    expect(manager.getSessionCacheState()).toMatchObject({
      readyParents: 1,
      trackedAgents: 0,
      readyContextWeight: 1,
    });
  });

  it("protects a tree with a running agent until the agent becomes idle", async () => {
    const { manager } = createManager();
    manager.maxCachedSessions = 10;
    manager.maxCachedContexts = 2;
    const first = fakeSessionWithAgent("first", "running");
    const second = fakeSession("second") as FakeSession & { sessionId: string };

    await manager.cacheResumedSession("first", first);
    await manager.agentRegistry.refresh("first", "running");
    await manager.cacheResumedSession("second", second);
    await manager._drainCacheQueue();
    expect(manager.sessionObjects.has("first")).toBe(true);
    expect(manager.sessionObjects.has("second")).toBe(true);

    first.setStatus("idle");
    await manager.agentRegistry.refresh("first", "idle");
    await manager._drainCacheQueue();

    expect(manager.sessionObjects.has("first")).toBe(true);
    expect(manager.sessionObjects.has("second")).toBe(false);
    expect(second.disconnect).toHaveBeenCalledTimes(1);
  });

  it("keeps a session tree the runtime is still working on past the idle TTL", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { manager, telemetryStore } = createManager({ telemetry: true });
    manager.sessionCacheIdleTtlMs = 60 * 60_000;
    const working = Object.assign(fakeSession("working"), {
      getActivity: vi.fn(async () => ({ processing: true })),
    });
    const idle = Object.assign(fakeSession("idle"), {
      getActivity: vi.fn(async () => ({ processing: false })),
    });
    const silent = Object.assign(fakeSession("silent"), {
      getActivity: vi.fn(async () => { throw new Error("rpc channel closed"); }),
    });
    await manager.cacheResumedSession("working", working);
    await manager.cacheResumedSession("idle", idle);
    await manager.cacheResumedSession("silent", silent);

    // Far from the TTL nobody is asked.
    vi.setSystemTime(30 * 60_000);
    await manager.sweepIdleSessionTrees();
    expect(working.getActivity).not.toHaveBeenCalled();

    vi.setSystemTime(60 * 60_000 + 1);
    await manager.sweepIdleSessionTrees();
    await manager._drainCacheQueue();

    expect(manager.sessionObjects.has("working")).toBe(true);
    expect(working.disconnect).not.toHaveBeenCalled();
    expect(manager.sessionObjects.has("idle")).toBe(false);
    expect(manager.sessionObjects.has("silent")).toBe(false);
    expect(telemetryStore!.querySpans({ name: "session.cache.kept_working_tree", sessionId: "working" })).toHaveLength(1);

    // The kept tree starts a fresh TTL and goes once its runtime is idle too.
    working.getActivity.mockResolvedValue({ processing: false });
    vi.setSystemTime(2 * 60 * 60_000 + 2);
    await manager.sweepIdleSessionTrees();
    await manager._drainCacheQueue();
    expect(manager.sessionObjects.has("working")).toBe(false);
  });

  it("refreshes the general TTL when the parent session is active", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { manager } = createManager();
    manager.sessionCacheIdleTtlMs = 1_000;
    const session = fakeSession();

    await manager.cacheResumedSession("active", session);
    vi.setSystemTime(900);
    manager.sessionRunner.touchSessionRun("active", 900);
    vi.setSystemTime(1_500);
    await manager.trimSessionCache("before refreshed TTL");
    expect(manager.sessionObjects.has("active")).toBe(true);

    vi.setSystemTime(1_901);
    await manager.trimSessionCache("after refreshed TTL");
    await manager._drainCacheQueue();
    expect(manager.sessionObjects.has("active")).toBe(false);
  });

  it("starts a fresh idle TTL when a stale active run completes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { manager } = createManager();
    manager.sessionCacheIdleTtlMs = 1_000;
    const completed = fakeSession("completed");
    const expired = fakeSession("expired");
    await manager.cacheResumedSession("completed", completed);
    await manager.cacheResumedSession("expired", expired);
    manager.setSessionRunState("completed", "busy", { now: 0, lastEventAt: 0 });

    vi.setSystemTime(1_001);
    manager.setSessionRunState("completed", "idle", { now: 1_001 });
    await manager.trimSessionCache("completion grace period");
    await manager._drainCacheQueue();

    expect(manager.sessionObjects.has("completed")).toBe(true);
    expect(completed.disconnect).not.toHaveBeenCalled();
    expect(manager.sessionObjects.has("expired")).toBe(false);
    expect(expired.disconnect).toHaveBeenCalledTimes(1);

    vi.setSystemTime(2_000);
    await manager.trimSessionCache("inside completion grace period");
    expect(manager.sessionObjects.has("completed")).toBe(true);

    vi.setSystemTime(2_001);
    await manager.trimSessionCache("completed grace period");
    await manager._drainCacheQueue();
    expect(manager.sessionObjects.has("completed")).toBe(false);
    expect(completed.disconnect).toHaveBeenCalledTimes(1);
  });

  it("keeps fresh scheduled-session creation responsive while cleanup runs independently", async () => {
    freezeLifecycleDeadlines();
    const { manager } = createManager();
    manager.maxCachedSessions = 2;
    let releaseOldest!: () => void;
    const sessions: Array<FakeSession & { sessionId: string }> = [];
    manager.backend = {
      createSession: vi.fn(async () => {
        const session = fakeSession(`scheduled-${sessions.length}`) as FakeSession & { sessionId: string };
        if (sessions.length === 0) {
          session.disconnect.mockImplementation(() => new Promise<void>((resolve) => {
            releaseOldest = resolve;
          }));
        }
        sessions.push(session);
        return session;
      }),
    };

    await manager.createTaskSession("task-1", "Scheduled task", [], "");
    await manager.createTaskSession("task-1", "Scheduled task", [], "");
    await manager.createTaskSession("task-1", "Scheduled task", [], "");
    await vi.waitFor(() => expect(sessions[0].disconnect).toHaveBeenCalledTimes(1));

    expect([...manager.sessionObjects.keys()]).toEqual(["scheduled-1", "scheduled-2"]);
    expect(manager.cleanupOwnership.has(sessions[0])).toBe(true);

    releaseOldest();
    await manager._drainCacheQueue();
    expect(manager.cleanupOwnership.size).toBe(0);
  });

  it("returns concurrent cache insertions before a hung disconnect finishes", async () => {
    freezeLifecycleDeadlines();
    const { manager } = createManager();
    manager.maxCachedSessions = 1;
    let releaseFirst!: () => void;
    const first = makeAgentSessionStub({
      disconnect: vi.fn(() => new Promise<void>((resolve) => {
        releaseFirst = resolve;
      })),
    });
    const second = fakeSession();
    const third = fakeSession();
    await manager.cacheResumedSession("first", first);

    await manager.cacheResumedSession("second", second);
    await manager.cacheResumedSession("third", third);

    expect([...manager.sessionObjects.keys()]).toEqual(["third"]);
    expect(manager.cleanupOwnership.has(first)).toBe(true);
    await vi.waitFor(() => expect(first.disconnect).toHaveBeenCalled());
    await vi.waitFor(() => expect(second.disconnect).toHaveBeenCalledOnce());
    releaseFirst();
    await manager._drainCacheQueue();
    expect(second.disconnect).toHaveBeenCalledTimes(1);
    expect(manager.cleanupOwnership.size).toBe(0);
  });

  it("keeps the existing same-id owner without disconnecting a duplicate handle", async () => {
    const { manager } = createManager();
    const existing = fakeSession();
    const duplicate = fakeSession();

    await manager.cacheResumedSession("same", existing);
    const cached = await manager.cacheResumedSession("same", duplicate);

    expect(cached).toBe(existing);
    expect(manager.sessionObjects.get("same")).toBe(existing);
    expect(existing.disconnect).not.toHaveBeenCalled();
    expect(duplicate.disconnect).not.toHaveBeenCalled();
    expect(manager.sessionObjects.get("same")).toBe(existing);
  });

  it("never retries a rejected disconnect during later cache sweeps", async () => {
    const { manager } = createManager();
    manager.maxCachedSessions = 1;
    const first = makeAgentSessionStub({
      disconnect: vi.fn()
        .mockRejectedValueOnce(new Error("transient"))
        .mockResolvedValue(undefined),
    });

    await manager.cacheResumedSession("first", first);
    await manager.cacheResumedSession("second", fakeSession());
    await manager._drainCacheQueue();

    await manager.trimSessionCache("later sweep");
    await manager._drainCacheQueue();
    expect(first.disconnect).toHaveBeenCalledTimes(1);
    expect(manager.cleanupOwnership.get(first)).toMatchObject({ phase: "quarantined" });
    expect(manager.cumulativeCleanupFailures).toBe(1);
  });

  it("retains agent capacity until a pending release completes without polling tasks", async () => {
    freezeLifecycleDeadlines();
    const { manager } = createManager();
    manager.maxCachedSessions = 1;
    const vanished = fakeSessionWithAgent("vanished");
    let releaseDisconnect!: () => void;
    vanished.disconnect.mockImplementation(() => {
      return new Promise<void>((resolve) => {
        releaseDisconnect = resolve;
      });
    });
    await manager.cacheResumedSession("vanished", vanished);
    await manager.agentRegistry.refresh("vanished", "test");
    expect(manager.agentRegistry.getTrackedAgentCount("vanished")).toBe(1);
    vanished.listTasks.mockClear();

    await manager.cacheResumedSession("next", fakeSession());
    await vi.waitFor(() => expect(vanished.disconnect).toHaveBeenCalledTimes(1));

    expect(vanished.listTasks).not.toHaveBeenCalled();
    expect(vanished.cancelTask).not.toHaveBeenCalled();
    expect(vanished.removeTask).not.toHaveBeenCalled();
    expect(manager.cleanupOwnership.has(vanished)).toBe(true);
    expect(manager.agentRegistry.getTrackedAgentCount("vanished")).toBe(1);

    releaseDisconnect();
    await manager._drainCacheQueue();

    expect(manager.cleanupOwnership.has(vanished)).toBe(false);
    expect(manager.agentRegistry.getTrackedAgentCount("vanished")).toBe(0);
    expect(manager.cumulativeCleanupFailures).toBe(0);
    expect(() => manager.assertSessionCapacityAvailable({
      capacityUnits: 1,
      localMcpInstances: 0,
    })).not.toThrow();
  });

  it("does not mistake an untyped missing-session error for release acknowledgement", async () => {
    const { manager } = createManager();
    manager.maxCachedSessions = 1;
    const vanished = makeAgentSessionStub({
      disconnect: vi.fn().mockRejectedValue(new Error("Session not found: vanished")),
    });
    await manager.cacheResumedSession("vanished", vanished);
    await manager.cacheResumedSession("next", fakeSession());
    await manager._drainCacheQueue();

    expect(vanished.disconnect).toHaveBeenCalledTimes(1);
    expect(manager.cleanupOwnership.has(vanished)).toBe(true);
    expect(manager.cumulativeCleanupFailures).toBe(1);

    const createSession = vi.fn().mockResolvedValue(fakeSession("created"));
    manager.maxCachedSessions = 16;
    manager.backend = { createSession };
    await expect(manager.createTaskSession("task-1", "Scheduled task", [], ""))
      .rejects.toThrow("reconnecting");
    expect(createSession).not.toHaveBeenCalled();
  });

  it("retains cleanup after the SDK connection closes without process fencing", async () => {
    const { manager } = createManager();
    manager.maxCachedSessions = 1;
    const disconnected = makeAgentSessionStub({
      disconnect: vi.fn().mockRejectedValue(
        new ConnectionError(ConnectionErrors.Closed, "Connection is closed."),
      ),
    });
    await manager.cacheResumedSession("disconnected", disconnected);
    await manager.cacheResumedSession("next", fakeSession());
    await manager._drainCacheQueue();

    expect(disconnected.disconnect).toHaveBeenCalledTimes(1);
    expect(manager.cleanupOwnership.has(disconnected)).toBe(true);
    expect(manager.cumulativeCleanupFailures).toBe(1);
    expect(() => manager.assertSessionCapacityAvailable({
      capacityUnits: 1,
      localMcpInstances: 0,
    })).toThrow();
  });

  it("retains timed-out cleanup ownership without blocking the cache insertion", async () => {
    vi.useFakeTimers();
    const { manager } = createManager();
    manager.maxCachedSessions = 1;
    const stuck = makeAgentSessionStub({ disconnect: vi.fn(() => new Promise<void>(() => {})) });
    await manager.cacheResumedSession("stuck", stuck);

    await manager.cacheResumedSession("next", fakeSession());
    expect([...manager.sessionObjects.keys()]).toEqual(["next"]);

    const drain = manager._drainCacheQueue();
    await vi.advanceTimersByTimeAsync(10_500);
    await drain;
    expect(stuck.disconnect).toHaveBeenCalledTimes(1);
    expect(manager.cleanupOwnership.get(stuck)).toMatchObject({
      sessionId: "stuck",
      phase: "quarantined",
    });
  });

  it("blocks new SDK sessions when the cleanup backlog reaches its cap", async () => {
    freezeLifecycleDeadlines();
    const { manager } = createManager();
    manager.sessionCapacityWaitTimeoutMs = 0;
    manager.maxCachedSessions = 1;
    manager.maxPendingSessionCleanups = 1;
    let release!: () => void;
    const first = makeAgentSessionStub({
      disconnect: vi.fn(() => new Promise<void>((resolve) => {
        release = resolve;
      })),
    });
    await manager.cacheResumedSession("first", first);
    await manager.cacheResumedSession("second", fakeSession());
    await vi.waitFor(() => expect(first.disconnect).toHaveBeenCalledTimes(1));

    const createSession = vi.fn();
    manager.backend = { createSession };
    await expect(manager.createTaskSession("task-1", "Scheduled task", [], ""))
      .rejects.toMatchObject({ reason: "cleanup-demand" });
    expect(createSession).not.toHaveBeenCalled();

    release();
    await manager._drainCacheQueue();
  });

  it("blocks new SDK sessions while retained context weight exceeds the budget", async () => {
    freezeLifecycleDeadlines();
    const { manager } = createManager();
    manager.sessionCapacityWaitTimeoutMs = 0;
    manager.maxCachedSessions = 1;
    manager.maxCachedContexts = 1;
    manager.maxPendingSessionCleanups = 10;
    let release!: () => void;
    const first = makeAgentSessionStub({
      disconnect: vi.fn(() => new Promise<void>((resolve) => {
        release = resolve;
      })),
    });
    await manager.cacheResumedSession("first", first);
    await manager.cacheResumedSession("second", fakeSession());
    await vi.waitFor(() => expect(first.disconnect).toHaveBeenCalledTimes(1));

    const createSession = vi.fn();
    manager.backend = { createSession };
    await expect(manager.createTaskSession("task-1", "Scheduled task", [], ""))
      .rejects.toMatchObject({ reason: "context-limit" });
    expect(createSession).not.toHaveBeenCalled();

    release();
    await manager._drainCacheQueue();
  });

  it("reaps idle sync agents before rejecting a new resume for context pressure", async () => {
    const { manager } = createManager();
    manager.sessionCapacityWaitTimeoutMs = 0;
    manager.maxCachedContexts = 2;
    let status: "idle" | "cancelled" | "removed" = "idle";
    const parent = makeAgentSessionStub({
      sessionId: "parent",
      disconnect: vi.fn().mockResolvedValue(undefined),
      listTasks: vi.fn(async () => ({
        tasks: status === "removed"
          ? []
          : [{
              kind: "agent",
              id: "sync-agent",
              status,
              executionMode: "sync",
            }],
      })),
      cancelTask: vi.fn(async () => {
        status = "cancelled";
        return { cancelled: true };
      }),
      removeTask: vi.fn(async () => {
        if (status !== "cancelled") return { removed: false };
        status = "removed";
        return { removed: true };
      }),
    });
    await manager.cacheResumedSession("parent", parent);
    await manager.agentRegistry.refresh("parent", "test");
    manager.getActiveSessions = () => ["parent"];

    const lease = await manager.beginSessionResume("next", { mcpServers: {} });

    expect(parent.cancelTask).toHaveBeenCalledWith("sync-agent");
    expect(parent.removeTask).toHaveBeenCalledWith("sync-agent");
    expect(manager.getSessionCacheState()).toMatchObject({
      trackedAgents: 0,
      readyContextWeight: 1,
      reservedContexts: 1,
    });
    manager.endSessionResume(lease);
  });

  it("rechecks admission after a capacity sweep refreshes stale sync-agent accounting", async () => {
    const { manager } = createManager();
    manager.sessionCapacityWaitTimeoutMs = 0;
    manager.maxCachedContexts = 2;
    let taskPresent = true;
    const parent = makeAgentSessionStub({
      sessionId: "parent",
      disconnect: vi.fn().mockResolvedValue(undefined),
      listTasks: vi.fn(async () => ({
        tasks: taskPresent
          ? [{
              kind: "agent",
              id: "already-removed",
              status: "idle",
              executionMode: "sync",
            }]
          : [],
      })),
      cancelTask: vi.fn().mockResolvedValue({ cancelled: false }),
      removeTask: vi.fn().mockResolvedValue({ removed: false }),
    });
    await manager.cacheResumedSession("parent", parent);
    await manager.agentRegistry.refresh("parent", "test");
    manager.getActiveSessions = () => ["parent"];
    taskPresent = false;

    const lease = await manager.beginSessionResume("next", { mcpServers: {} });

    expect(parent.cancelTask).not.toHaveBeenCalled();
    expect(parent.removeTask).not.toHaveBeenCalled();
    expect(manager.getSessionCacheState()).toMatchObject({
      trackedAgents: 0,
      readyContextWeight: 1,
      reservedContexts: 1,
    });
    manager.endSessionResume(lease);
  });

  it("counts uncached resume reservations against the hard context limit", async () => {
    const { manager } = createManager();
    manager.sessionCapacityWaitTimeoutMs = 0;
    manager.maxCachedContexts = 1;

    const firstLease = await manager.beginSessionResume("first", { mcpServers: {} });
    await expect(manager.beginSessionResume("second", { mcpServers: {} }))
      .rejects.toMatchObject({
        name: "SessionCapacityError",
        reason: "context-limit",
        snapshot: {
          contexts: 2,
          contextLimit: 1,
        },
      });
    manager.endSessionResume(firstLease);
  });

  it("weights local MCP instances across every context in a session tree", async () => {
    const { manager } = createManager();
    manager.maxCachedSessions = 10;
    manager.maxCachedContexts = 10;
    manager.maxSessionCapacityUnits = 3;
    manager.localMcpCapacityWeight = 0.25;
    const session = fakeSessionWithAgent("weighted");
    const sessionConfig = {
      mcpServers: {
        localOne: { command: "one", args: [] },
        localTwo: { type: "stdio", command: "two", args: [] },
        remote: { type: "http", url: "https://example.test/mcp" },
      },
    };

    await manager.cacheResumedSession("weighted", session, sessionConfig);
    await manager.agentRegistry.refresh("weighted", "test");

    expect(manager.getSessionCacheState()).toMatchObject({
      readyContextWeight: 2,
      readyLocalMcpInstances: 4,
      readyCapacityUnits: 3,
    });
  });

  it("retains the creation capacity profile when a mismatched session is rejected", async () => {
    const { manager } = createManager();
    manager.maxCachedSessions = 10;
    manager.maxCachedContexts = 10;
    manager.maxSessionCapacityUnits = 10;
    manager.localMcpCapacityWeight = 0.25;

    const sessionConfig = {
      mcpServers: {
        localOne: { command: "one", args: [] },
        remote: { type: "http", url: "https://example.test/mcp" },
      },
    };

    // The backend returns another session ID and disconnect never settles: cleanup stays pending.
    const rejected = makeAgentSessionStub({
      sessionId: "backend-chose-this",
      disconnect: vi.fn(() => new Promise<void>(() => {})),
    });

    manager.rejectMismatchedCreatedSession(
      "bridge-requested-this",
      rejected,
      sessionConfig,
    ).catch(() => {});

    await vi.waitFor(() => {
      const state = manager.getSessionCacheState();
      expect(state.cleanupOwnershipCount ?? manager.cleanupOwnership.size).toBeGreaterThan(0);
    });

    const state = manager.getSessionCacheState();
    // One context plus one local MCP (remote never counts): 1 + 0.25, not an empty profile's 1.0.
    expect(state.retainedLocalMcpInstances).toBe(1);
    expect(state.retainedCapacityUnits).toBe(1.25);
  });

  it("blocks on weighted capacity before the hard context limit", async () => {
    const { manager } = createManager();
    manager.sessionCapacityWaitTimeoutMs = 0;
    manager.maxCachedContexts = 10;
    manager.maxSessionCapacityUnits = 2.5;
    const config = {
      mcpServers: {
        one: { command: "one", args: [] },
        two: { command: "two", args: [] },
        remote: { type: "http", url: "https://example.test/mcp" },
      },
    };

    const firstLease = await manager.beginSessionResume("first", config);
    await expect(manager.beginSessionResume("second", config))
      .rejects.toMatchObject({
        reason: "weighted-capacity",
        snapshot: {
          contexts: 2,
          localMcpInstances: 4,
          capacityUnits: 3,
          capacityLimit: 2.5,
        },
      });
    manager.endSessionResume(firstLease);
  });

  it("tells deferred work whether a Copilot context is free, without reserving one", async () => {
    const { manager } = createManager();
    manager.maxCachedContexts = 1;
    manager.sessionObjects.set("loaded-chat", fakeSession("loaded-chat"));

    // A loaded chat that nothing protects can be evicted, so one more context still fits.
    expect(manager.getSessionCapacityWait()).toBeUndefined();
    expect(manager.getSessionCapacityWait("unloaded-chat")).toBeUndefined();

    const lease = await manager.beginSessionResume("resuming-chat", {});
    const full = "All 1 live Copilot contexts are currently in use.";
    // A check needs its own context, and so does a message for a chat that must be loaded.
    expect(manager.getSessionCapacityWait()).toContain(full);
    expect(manager.getSessionCapacityWait("unloaded-chat")).toContain(full);
    // A message for a chat that is already loaded needs none.
    expect(manager.getSessionCapacityWait("loaded-chat")).toBeUndefined();

    manager.endSessionResume(lease);
    expect(manager.getSessionCapacityWait()).toBeUndefined();
  });

  it("refuses a trigger worker at once when no context is free, instead of waiting for one", async () => {
    const { manager, telemetryStore } = createManager({ telemetry: true });
    manager.maxCachedContexts = 1;
    const lease = await manager.beginSessionResume("resuming-chat", {});

    // The configured wait is for chats a person waits on; a check goes back to its queue.
    expect(manager.sessionCapacityWaitTimeoutMs).toBeGreaterThan(0);
    await expect(manager.triggerWorker.deps.reserveCapacity({}))
      .rejects.toBeInstanceOf(SessionCapacityError);
    // It is retried on the runner's own schedule, so a span for each try would be noise.
    expect(telemetryStore!.querySpans({ name: "session.capacity.wait" })).toEqual([]);

    manager.endSessionResume(lease);
    const release = await manager.triggerWorker.deps.reserveCapacity({});
    expect(manager.getSessionCapacityWait()).toContain("All 1 live Copilot contexts are currently in use.");
    release();
    expect(manager.getSessionCapacityWait()).toBeUndefined();
  });

  it("waits for capacity and admits the next resume when a slot is released", async () => {
    freezeLifecycleDeadlines();
    const { manager } = createManager();
    manager.maxCachedContexts = 1;
    manager.sessionCapacityWaitTimeoutMs = 5_000;

    const firstLease = await manager.beginSessionResume("first", { mcpServers: {} });
    const second = manager.beginSessionResume("second", { mcpServers: {} });
    await vi.waitFor(() => expect(manager.getSessionCacheState().waitingForCapacity).toBe(1));

    manager.endSessionResume(firstLease);
    const secondLease = await second;

    expect(manager.resumingSessions.has("second")).toBe(true);
    manager.endSessionResume(secondLease);
  });

  it("does not double count a session that is already marked active", async () => {
    const { manager } = createManager();
    manager.sessionCapacityWaitTimeoutMs = 0;
    manager.maxCachedContexts = 1;
    manager.sessionHolds.start("switching", "model-switching");

    const switchingLease = await manager.beginSessionResume(
      "switching",
      { mcpServers: {} },
    );

    manager.endSessionResume(switchingLease);
    manager.sessionHolds.end("switching");
  });

  it("rejects concurrent and queued duplicate resumes for the same session id", async () => {
    freezeLifecycleDeadlines();
    // rejects concurrent resume admission for the same session id
    {
      const { manager } = createManager();
      const firstLease = await manager.beginSessionResume("same", { mcpServers: {} });

      await expect(manager.beginSessionResume("same", { mcpServers: {} }))
        .rejects.toThrow("Session same already has a resume in progress");

      manager.endSessionResume(firstLease);
    }

    // rejects a duplicate resume while the first admission is waiting for capacity
    {
      const { manager } = createManager();
      manager.maxCachedContexts = 1;
      manager.sessionCapacityWaitTimeoutMs = 5_000;
      const blockerLease = await manager.beginSessionResume("blocker", { mcpServers: {} });
      const pendingLease = manager.beginSessionResume("same", { mcpServers: {} });
      await vi.waitFor(() => expect(manager.pendingSessionResumeAdmissions.has("same")).toBe(true));

      await expect(manager.beginSessionResume("same", { mcpServers: {} }))
        .rejects.toThrow("Session same already has a resume in progress");

      manager.endSessionResume(blockerLease);
      manager.endSessionResume(await pendingLease);
    }
  });
  it("releases only the capacity lease owned by each overlapping cached operation", async () => {
    const { manager } = createManager();
    manager.maxCachedContexts = 2;
    await manager.cacheResumedSession("cached", fakeSession(), { mcpServers: {} });

    const reloadLease = await manager.beginSessionResume(
      "cached",
      { mcpServers: {} },
      { reserveCachedSession: true },
    );
    const cachedLease = await manager.beginSessionResume("cached", { mcpServers: {} });
    expect(manager.getSessionCacheState().reservedContexts).toBe(1);

    manager.endSessionResume(cachedLease);
    expect(manager.getSessionCacheState().reservedContexts).toBe(1);

    manager.endSessionResume(reloadLease);
    expect(manager.getSessionCacheState().reservedContexts).toBe(0);
  });

  it("reserves cleanup capacity across concurrent session creation", async () => {
    const { manager } = createManager();
    manager.sessionCapacityWaitTimeoutMs = 0;
    manager.maxPendingSessionCleanups = 1;
    let resolveCreate!: (session: FakeSession & { sessionId: string }) => void;
    const createSession = vi.fn(() => new Promise<FakeSession & { sessionId: string }>((resolve) => {
      resolveCreate = resolve;
    }));
    manager.backend = { createSession };

    const first = manager.createTaskSession("task-1", "Scheduled task", [], "");
    await vi.waitFor(() => expect(createSession).toHaveBeenCalledTimes(1));
    await expect(manager.createTaskSession("task-1", "Scheduled task", [], ""))
      .rejects.toMatchObject({ reason: "cleanup-demand" });

    resolveCreate(fakeSession("created") as FakeSession & { sessionId: string });
    await first;
    expect(createSession).toHaveBeenCalledTimes(1);
  });

  it("protects active, resuming, and model-switching sessions, then trims after protection ends", async () => {
    const { manager } = createManager();
    manager.maxCachedSessions = 1;
    const active = fakeSession();
    const resuming = fakeSession();
    const switching = fakeSession();
    manager.sessionObjects.set("active", active);
    manager.sessionObjects.set("resuming", resuming);
    manager.sessionObjects.set("switching", switching);
    manager.sessionRuns.set("active", { state: "busy", startedAt: Date.now(), lastEventAt: Date.now() });
    manager.resumingSessions.set("resuming", 1);
    manager.sessionHolds.start("switching", "model-switching");

    await manager.cacheResumedSession("new", fakeSession());
    expect(manager.sessionObjects.size).toBe(4);
    expect(active.disconnect).not.toHaveBeenCalled();

    manager.sessionRuns.delete("active");
    manager.resumingSessions.clear();
    manager.sessionHolds.end("switching");
    await manager.trimSessionCache("test protection ended");
    await manager._drainCacheQueue();

    expect([...manager.sessionObjects.keys()]).toEqual(["new"]);
    expect(active.disconnect).toHaveBeenCalledTimes(1);
    expect(resuming.disconnect).toHaveBeenCalledTimes(1);
    expect(switching.disconnect).toHaveBeenCalledTimes(1);
  });

  it("records state operations separately from cleanup duration", async () => {
    const { manager, telemetryStore } = createManager({ telemetry: true });
    manager.maxCachedSessions = 1;
    manager.lastProcessTreeSampleAt = Date.now();
    await manager.cacheResumedSession("first", fakeSession());
    await manager.cacheResumedSession("second", fakeSession());

    const operation = telemetryStore!.querySpans({ name: "session.cache.operation" })[0];
    expect(operation.metadata).toMatchObject({
      operation: "insert",
      outcome: "succeeded",
      ready: 1,
    });

    await manager._drainCacheQueue();
    const disconnect = telemetryStore!.querySpans({ name: "session.cache.disconnect" })[0];
    expect(disconnect.metadata).toMatchObject({
      outcome: "fulfilled",
      reason: "enforcing session-tree cache limit",
    });
  });

  it("defaults limits from environment variables", () => {
    vi.stubEnv("BRIDGE_MAX_CACHED_SESSIONS", "4");
    vi.stubEnv("BRIDGE_MAX_CACHED_CONTEXTS", "6");
    vi.stubEnv("BRIDGE_SESSION_CACHE_IDLE_TTL_SECONDS", "120");
    vi.stubEnv("BRIDGE_MAX_PENDING_SESSION_CLEANUPS", "3");
    vi.stubEnv("BRIDGE_MAX_SESSION_CAPACITY_UNITS", "40");
    vi.stubEnv("BRIDGE_LOCAL_MCP_CAPACITY_WEIGHT", "0.5");
    vi.stubEnv("BRIDGE_SESSION_CAPACITY_WAIT_SECONDS", "9");
    try {
      const { manager } = createManager();
      expect(manager.maxCachedSessions).toBe(4);
      expect(manager.maxCachedContexts).toBe(6);
      expect(manager.sessionCacheIdleTtlMs).toBe(120_000);
      expect(manager.maxPendingSessionCleanups).toBe(3);
      expect(manager.maxSessionCapacityUnits).toBe(40);
      expect(manager.localMcpCapacityWeight).toBe(0.5);
      expect(manager.sessionCapacityWaitTimeoutMs).toBe(9_000);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
