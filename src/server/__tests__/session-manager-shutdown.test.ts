import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { SessionManager } from "../session-manager.js";
import { BRIDGE_RESTARTING_MESSAGE } from "../backend-availability.js";
import { CopilotBackend } from "../agent-backend/copilot-backend.js";
import { createEventBusRegistry } from "../event-bus.js";
import { createSessionTitlesStore } from "../session-titles.js";
import { createDeferredPromptStore } from "../deferred-prompt-store.js";
import { createSessionMetaStore } from "../session-meta-store.js";
import { createInterruptedRunStore } from "../interrupted-run-store.js";
import { queueBootRecoveryPrompts } from "../restart-resume.js";
import { setupTestDb, createTestBus, makeAgentSessionStub, testPath } from "./helpers.js";
import type { BrowserLifecycle, BrowserShutdownOutcome } from "../browser-lifecycle.js";

function createFakeBrowserLifecycle(overrides: Partial<{ result: BrowserShutdownOutcome; error: Error }> = {}) {
  const shutdown = vi.fn(async (): Promise<BrowserShutdownOutcome> => {
    if (overrides.error) throw overrides.error;
    return overrides.result ?? { skipped: true, reason: "disabled" };
  });
  return { shutdown } satisfies BrowserLifecycle;
}

describe("SessionManager graceful shutdown", () => {
  beforeEach(async () => {

  });

  afterEach(async () => {

  });

  function createManager(overrides: Record<string, unknown> = {}) {
    const db = setupTestDb();
    return new SessionManager({
      globalBus: createTestBus(),
      eventBusRegistry: createEventBusRegistry(),
      sessionTitles: createSessionTitlesStore(db),
      taskStore: {
        findTaskBySessionId: vi.fn().mockReturnValue(null),
      } as any,
      settingsStore: {
        getMcpServers: () => ({}),
        getSettings: () => ({ mcpServers: {} }),
      } as any,
      config: { sessionMcpServers: {} },
      ...overrides,
    });
  }

  function makeSession() {
    const handlers: Array<(event: any) => void> = [];
    const session = makeAgentSessionStub({
      setSendMode: vi.fn().mockResolvedValue(undefined),
      on: vi.fn((handler: (event: any) => void) => {
        handlers.push(handler);
        return vi.fn(() => {
          const index = handlers.indexOf(handler);
          if (index >= 0) handlers.splice(index, 1);
        });
      }),
      send: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn(async () => {
        for (const handler of [...handlers]) {
          handler({
            type: "abort",
            data: { reason: "shutdown" },
            timestamp: "2026-05-19T17:00:00.000Z",
          });
        }
      }),
      disconnect: vi.fn(),
    });
    return session;
  }

  it("waits for cached runtime work even after its visible run has ended", async () => {
    const manager = createManager() as any;
    const getActivity = vi.fn(async () => ({ processing: true }));
    const session = makeAgentSessionStub({ getActivity });
    manager.sessionObjects.set("session-a", session);
    expect(manager.getActiveSessions()).toEqual([]);
    expect(await manager.isRuntimeIdle()).toBe(false);
    getActivity.mockResolvedValueOnce({ processing: false });
    expect(await manager.isRuntimeIdle()).toBe(true);
    await manager.gracefulShutdown();
  });

  it("does not assume an unknown cached runtime is idle", async () => {
    const manager = createManager() as any;
    manager.sessionObjects.set("session-a", makeAgentSessionStub({ getActivity: async () => undefined }));
    expect(await manager.isRuntimeIdle()).toBe(false);
    await manager.gracefulShutdown();
  });

  it("refuses new work synchronously only after shutdown begins", async () => {
    const manager = createManager();
    manager.stopAdmittingWork();
    expect(() => manager.startWork("session-a", "hello")).toThrow(BRIDGE_RESTARTING_MESSAGE);
    await expect(manager.createSession()).rejects.toThrow("shutting down");
    await manager.gracefulShutdown();
  });

  it("closes browser sessions and the primary bridge browser during graceful shutdown", async () => {
    const closeAll = vi.fn().mockResolvedValue(undefined);
    const stop = vi.fn().mockResolvedValue(undefined);
    const copilotHome = testPath("bridge-shutdown-home");
    const browserLifecycle = createFakeBrowserLifecycle();
    const manager = createManager({
      browserSessionStore: { closeAll },
      browserLifecycle,
      copilotHome,
    }) as any;
    manager.backend = { stop };

    await manager.gracefulShutdown();

    expect(closeAll).toHaveBeenCalledTimes(1);
    expect(browserLifecycle.shutdown).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(manager.backend).toBeNull();
  });

  it("continues shutdown when primary bridge browser cleanup fails", async () => {
    const closeAll = vi.fn().mockResolvedValue(undefined);
    const stop = vi.fn().mockResolvedValue(undefined);
    const browserLifecycle = createFakeBrowserLifecycle({ error: new Error("close failed") });
    const manager = createManager({
      browserSessionStore: { closeAll },
      browserLifecycle,
    }) as any;
    manager.backend = { stop };

    await manager.gracefulShutdown();

    expect(closeAll).toHaveBeenCalledTimes(1);
    expect(browserLifecycle.shutdown).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(manager.backend).toBeNull();
  });

  it("aborts active runs and trigger workers during shutdown", async () => {
    const session = makeSession();
    const stop = vi.fn().mockResolvedValue(undefined);
    const manager = createManager() as any;
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
      stop,
    };
    const abortTriggerWorkers = vi.spyOn(manager.triggerWorker, "abortAll");

    manager.startWork("session-1", "hello");
    await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
    expect(manager.getActiveRuns()).toEqual([
      expect.objectContaining({ sessionId: "session-1", attentionMode: "normal" }),
    ]);

    await manager.gracefulShutdown();

    expect(session.abort).toHaveBeenCalledTimes(1);
    expect(abortTriggerWorkers).toHaveBeenCalledOnce();
    expect(manager.getActiveSessions()).toEqual([]);
    expect(stop).toHaveBeenCalledOnce();
  });

  describe("a reply cut off by shutdown", () => {
    async function startReply(options?: { attentionMode?: "quiet" }) {
      const db = setupTestDb();
      const markers = createInterruptedRunStore(db);
      const prompts = createDeferredPromptStore(db);
      const meta = createSessionMetaStore(db);
      const archiveAndRestore = () => {
        meta.setArchived("session-1", true);
        meta.setArchived("session-1", false);
      };
      const manager = createManager({
        interruptedRunStore: markers, deferredPromptStore: prompts, chatGeneration: prompts.chatGeneration,
      }) as any;
      const session = makeSession();
      manager.backend = { resumeSession: vi.fn().mockResolvedValue(session), stop: vi.fn().mockResolvedValue(undefined) };
      manager.startWork("session-1", "hello", undefined, options);
      await vi.waitFor(() => expect(markers.list()).toHaveLength(1));
      const boot = () => {
        queueBootRecoveryPrompts({ deferredPromptStore: prompts, globalBus: createTestBus() }, markers);
        return prompts.listForSession("session-1").filter((prompt) => prompt.status === "pending").length;
      };
      const emit = (event: object) => {
        for (const [handler] of [...session.on.mock.calls]) handler(event as any);
      };
      return { manager, session, markers, boot, emit, archiveAndRestore };
    }

    it("resumes once on the next boot, also when that boot exits before delivery", async () => {
      const { manager, boot } = await startReply();
      await manager.gracefulShutdown();
      expect(boot()).toBe(1);
      expect(boot()).toBe(1);
    });

    it("does not resume an automated turn", async () => {
      const { manager, boot } = await startReply({ attentionMode: "quiet" });
      await manager.gracefulShutdown();
      expect(boot()).toBe(0);
    });

    it.each(["before", "during"])("does not resume when the user pressed Stop %s shutdown", async (when) => {
      const { manager, session, markers, boot, emit } = await startReply();
      let confirmAbort!: () => void;
      session.abort.mockImplementation(() => new Promise<void>((resolve) => { confirmAbort = resolve; }));
      const steps = [() => manager.abortSession("session-1"), () => manager.gracefulShutdown()];
      if (when === "during") steps.reverse();
      const work = steps.map((step) => step());
      await vi.waitFor(() => expect(session.abort).toHaveBeenCalled());
      // A late acknowledgement of the prompt must not bring the marker back.
      emit({ type: "user.message", data: { content: "hello" }, timestamp: new Date().toISOString() });
      expect(markers.list()).toEqual([]);
      emit({ type: "abort", data: {}, timestamp: new Date().toISOString() });
      confirmAbort();
      await Promise.all(work);
      expect(boot()).toBe(0);
    });

    it.each(["before shutdown", "after shutdown", "after boot"])("does not resume a chat archived and restored %s", async (when) => {
      const { manager, boot, emit, archiveAndRestore } = await startReply();
      if (when === "before shutdown") {
        archiveAndRestore();
        emit({ type: "user.message", data: { content: "hello" }, timestamp: new Date().toISOString() });
      }
      await manager.gracefulShutdown();
      if (when === "after boot") expect(boot()).toBe(1);
      if (when !== "before shutdown") archiveAndRestore();
      expect(boot()).toBe(0);
    });

    it("does not resume a reply that finished while shutdown was stopping it", async () => {
      const { manager, session, markers, boot, emit } = await startReply();
      session.abort.mockImplementation(async () => {
        emit({ type: "session.idle", data: {}, timestamp: new Date().toISOString() });
      });
      await manager.gracefulShutdown();
      expect(markers.list()).toEqual([]);
      expect(boot()).toBe(0);
    });
  });

  it("bounds a hung backend stop and forces stop without blocking shutdown", async () => {
    vi.useFakeTimers();
    try {
      const stop = vi.fn(() => new Promise<void>(() => {})); // never resolves
      const forceStop = vi.fn().mockResolvedValue(undefined);
      const manager = createManager() as any;
      manager.backend = { stop, forceStop };

      const shutdownPromise = manager.gracefulShutdown();
      // Advance past the bounded backend-stop window (4s) within the overall budget.
      await vi.advanceTimersByTimeAsync(5_000);
      await shutdownPromise;

      expect(stop).toHaveBeenCalledTimes(1);
      expect(forceStop).toHaveBeenCalledTimes(1);
      expect(manager.backend).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("forces stop when the Copilot SDK reports cleanup errors", async () => {
    const cleanupErrors = [new Error("runtime cleanup failed")];
    const client = {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => cleanupErrors),
      forceStop: vi.fn(async () => undefined),
    };
    const manager = createManager() as any;
    manager.backend = new CopilotBackend(client as any);

    await manager.gracefulShutdown();

    expect(client.stop).toHaveBeenCalledOnce();
    expect(client.forceStop).toHaveBeenCalledOnce();
    expect(manager.backend).toBeNull();
  });

  it("bounds a hung session abort and finalizes the run locally", async () => {
    vi.useFakeTimers();
    try {
      const session = makeSession();
      session.abort.mockImplementation(() => new Promise<void>(() => {}));
      const stop = vi.fn().mockResolvedValue(undefined);
      const manager = createManager() as any;
      manager.backend = {
        resumeSession: vi.fn().mockResolvedValue(session),
        stop,
      };

      manager.startWork("session-hung-abort", "hello");
      await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
      const shutdownPromise = manager.gracefulShutdown();
      await vi.advanceTimersByTimeAsync(5_000);
      await shutdownPromise;

      expect(session.abort).toHaveBeenCalledTimes(1);
      expect(manager.getActiveSessions()).toEqual([]);
      expect(stop).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds a hung backend forceStop within the overall shutdown deadline", async () => {
    vi.useFakeTimers();
    try {
      const stop = vi.fn(() => new Promise<void>(() => {}));
      const forceStop = vi.fn(() => new Promise<void>(() => {}));
      const manager = createManager() as any;
      manager.backend = { stop, forceStop };

      const shutdownPromise = manager.gracefulShutdown();
      await vi.advanceTimersByTimeAsync(14_000);
      await shutdownPromise;

      expect(stop).toHaveBeenCalledTimes(1);
      expect(forceStop).toHaveBeenCalledTimes(1);
      expect(manager.backend).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
