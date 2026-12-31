import { BRIDGE_RESTARTING_MESSAGE } from "../backend-availability.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTestDir, sessionsOnDisk, setupTestDb } from "./helpers.js";
import { makeMockDeferSessionManager } from "./defer-test-helpers.js";
import { createManagementJobStore } from "../management-job-store.js";
import { managementJobDeliveryId } from "../management-job-delivery.js";
import { createDeferredPromptStore } from "../deferred-prompt-store.js";
import { createDeferredPromptRunner } from "../deferred-prompt-runner.js";
import { ContextHygieneController } from "../context-hygiene.js";
import { normalizeLiveSessionContextEvent } from "../session-context-normalizer.js";
import { createSessionContextStore } from "../session-context-store.js";
import { createSessionMetaStore } from "../session-meta-store.js";
import { setSessionsArchived } from "../session-archive.js";
import {
  CHAT_WORK_WATCHDOG_INTERVAL_MS as DEFER_WATCHDOG_INTERVAL_MS,
  INITIAL_BACKOFF_MS,
  LEASE_MS,
  LEASE_RENEW_INTERVAL_MS,
  MAX_ATTEMPTS,
  MAX_TIMER_DELAY_MS,
} from "../chat-work-runner.js";
import { createGlobalBus } from "../global-bus.js";
import { createTelemetryStore } from "../telemetry-store.js";
import { createTriggerMessageDelivery, createTriggerResultDelivery } from "../triggers/messages.js";
import { queueChatMessageDelivery } from "../chat-message-outbox.js";
import { peerDelivery } from "../peer-message.js";
import { createUnsentMessageStore } from "../unsent-message-store.js";
import { createBackgroundCommandStore } from "../background-command-store.js";
import { queueStoppedCommandWake } from "../background-commands.js";
import {
  BACKEND_DISCONNECTED_MESSAGE,
  BACKEND_RECONNECTING_MESSAGE,
} from "../backend-availability.js";
import {
  PROMPT_DELIVERY_ABORTED_MESSAGE,
  PROMPT_DELIVERY_SHUTDOWN_MESSAGE,
} from "../session-manager.js";
import type { DatabaseSync } from "../db.js";

// ── Helpers ────────────────────────────────────────────────────────

let db: DatabaseSync;

beforeEach(() => {
  db = setupTestDb();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("deferred-prompt-runner", () => {
  describe("startup", () => {
    it("sends due restart notices into their chat on start", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();

      const past = new Date(Date.now() - 1000).toISOString();
      store.create("session-1", "Do something", past);

      const sm = makeMockDeferSessionManager({ sessions: ["session-1"] });
      const runner = createDeferredPromptRunner(store, sm as any, bus);

      runner.start();
      // Let async work settle
      await vi.advanceTimersByTimeAsync(0);

      expect(sm._started).toHaveLength(1);
      expect(sm._started[0]).toEqual({ sessionId: "session-1", prompt: "Do something" });
      expect(sm._deliveryOptions).toMatchObject([{ completionAttention: true, origin: "defer", promptSource: "automation-defer" }]);
      const dp = store.listForSession("session-1")[0];
      expect(dp.status).toBe("completed");

      runner.shutdown();
    });

    it("never replays a queued trigger result after archive, even if restored before delivery", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const delivery = store.enqueueDelivery(createTriggerResultDelivery(
        { triggerId: "1", parentSessionId: "session-1" },
        "Build completed.",
        { deliveryId: "delivery-1" },
      ), new Date(Date.now() + 1_000).toISOString());
      const meta = createSessionMetaStore(db);
      const sm = makeMockDeferSessionManager({ sessions: ["session-1"] });
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();
      meta.setArchived("session-1", true);
      meta.setArchived("session-1", false);
      expect(store.reactivate(delivery.id)).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sm._started).toEqual([]);
      expect(store.get(delivery.id)).toMatchObject({ status: "cancelled", retirementReason: "archived" });
      runner.shutdown();
    });

    it("sends a queued chat message under its client id even when the same text is already on disk", async () => {
      const store = createDeferredPromptStore(db);
      const id = queueChatMessageDelivery(store, "session-1", "yes", "client-1");
      const sm = makeMockDeferSessionManager({
        sessions: ["session-1"],
        busySessions: new Set(["session-1"]),
        persistedUserMessage: true,
      });
      const bus = createGlobalBus();
      const runner = createDeferredPromptRunner(store, sm as any, bus);

      runner.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(sm._started).toEqual([]);
      expect(store.get(id)?.status).toBe("pending");

      sm.isSessionBusy = () => false;
      bus.emit({ type: "session:idle", sessionId: "session-1" });
      await vi.advanceTimersByTimeAsync(0);

      expect(sm.hasPersistedUserMessage).not.toHaveBeenCalled();
      expect(sm._started).toEqual([{ sessionId: "session-1", prompt: "yes" }]);
      expect(sm._deliveryOptions[0]).toEqual({ completionAttention: true, origin: "defer", clientMessageId: "client-1" });
      expect(store.get(id)?.status).toBe("completed");
      runner.shutdown();
    });

    describe("messages queued with their files and mode", () => {
      const attachments = [{ type: "uploaded" as const, displayName: "notes.txt", mimeType: "text/plain" }];

      function setup(messages: Array<{ id: string; mode?: "autopilot" }>) {
        const store = createDeferredPromptStore(db);
        const unsentMessageStore = createUnsentMessageStore(db);
        for (const { id, mode } of messages) {
          unsentMessageStore.recordQueued({ sessionId: "session-1", id, content: id, attachments, mode });
          queueChatMessageDelivery(store, "session-1", id, id);
        }
        const sm = {
          ...makeMockDeferSessionManager({ sessions: ["session-1"], persistedUserMessage: true }),
          startWorkAndWaitForDelivery: vi.fn(async () => {}),
          steerSession: vi.fn(async () => {}),
        };
        const runner = createDeferredPromptRunner(store, sm as any, createGlobalBus(), undefined, { unsentMessageStore });
        const status = (id: string) => store.get(`chat-message:${id}`)?.status;
        return { store, unsentMessageStore, sm, runner, status };
      }

      it("starts one turn with the first and steers the rest into it, leaving another mode its own turn", async () => {
        const { sm, runner, status } = setup([{ id: "first" }, { id: "second" }, { id: "third", mode: "autopilot" }]);
        // The chat is busy with the first message's turn from the moment it is accepted.
        sm.startWorkAndWaitForDelivery.mockImplementationOnce(async () => { sm.isSessionBusy = () => true; });
        runner.start();
        await vi.advanceTimersByTimeAsync(0);

        expect(sm.startWorkAndWaitForDelivery).toHaveBeenCalledExactlyOnceWith("session-1", "first", attachments, {
          completionAttention: true, clientMessageId: "first", keepUndelivered: true,
        });
        expect(sm.steerSession).toHaveBeenCalledExactlyOnceWith(
          "session-1", "second", attachments, "second", { sender: { kind: "user" } },
        );
        expect([status("first"), status("second"), status("third")]).toEqual(["completed", "completed", "pending"]);

        sm.isSessionBusy = () => false;
        runner.poke();
        await vi.advanceTimersByTimeAsync(0);
        expect(sm.startWorkAndWaitForDelivery).toHaveBeenLastCalledWith(
          "session-1", "third", attachments, expect.objectContaining({ mode: "autopilot" }),
        );
        runner.shutdown();
      });

      it("does not send a message again after Stop, but retries one whose turn never started", async () => {
        const { sm, runner, status, unsentMessageStore } = setup([{ id: "message" }]);
        sm.startWorkAndWaitForDelivery.mockRejectedValueOnce(new Error("Session is busy processing another message"));
        runner.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(status("message")).toBe("pending");
        expect(unsentMessageStore.listQueued("session-1")).toHaveLength(1);

        sm.startWorkAndWaitForDelivery.mockImplementationOnce(async () => {
          unsentMessageStore.markUndelivered("session-1", "message", "stopped");
          throw new Error(PROMPT_DELIVERY_ABORTED_MESSAGE);
        });
        await vi.advanceTimersByTimeAsync(INITIAL_BACKOFF_MS);
        expect(status("message")).toBe("completed");
        await vi.advanceTimersByTimeAsync(DEFER_WATCHDOG_INTERVAL_MS);
        expect(sm.startWorkAndWaitForDelivery).toHaveBeenCalledTimes(2);
        expect(unsentMessageStore.list("session-1")).toEqual([expect.objectContaining({ id: "message", state: "stopped" })]);
        runner.shutdown();
      });
    });

    it("suppresses restart redelivery when the exact result is already persisted", async () => {
      const store = createDeferredPromptStore(db);
      const delivery = store.enqueueDelivery(createTriggerResultDelivery(
        { triggerId: "1", parentSessionId: "session-1" },
        "Already delivered.",
        { deliveryId: "delivery-1" },
      ));
      const sm = makeMockDeferSessionManager({
        sessions: ["session-1"],
        persistedUserMessage: true,
      });
      const runner = createDeferredPromptRunner(store, sm as any, createGlobalBus());

      runner.start();
      await vi.advanceTimersByTimeAsync(0);

      expect(sm.hasPersistedUserMessage).toHaveBeenCalledWith("session-1", delivery.prompt);
      expect(sm._started).toEqual([]);
      expect(store.get(delivery.id)?.status).toBe("completed");
      runner.shutdown();
    });

    it.each(["compacted", "failed", "cancelled"] as const)(
      "delivers a queued peer after cold-wake compaction unless its claim is lost (%s)",
      async (outcome) => {
        const sessionId = "session-1";
        const prompt = "Check status";
        const store = createDeferredPromptStore(db);
        const peer = peerDelivery({ kind: "agent", sessionId: "sender" }, "request");
        const id = queueChatMessageDelivery(store, sessionId, prompt, undefined, peer);
        const contexts = createSessionContextStore(db);
        contexts.recordContextEvent(normalizeLiveSessionContextEvent({
          type: "session.usage_info", id: "usage-1", timestamp: new Date(Date.now() - 11 * 60_000).toISOString(),
          data: { model: "example-model", tokenLimit: 900_000, currentTokens: 250_000 },
        }, { sessionId, provider: "copilot", bridgeTurnId: "turn-1" })!);

        let finishCompact!: () => void;
        const compacting = new Promise<void>((resolve) => { finishCompact = resolve; });
        const startIdleCompact = vi.fn(async () => {
          await compacting;
          if (outcome === "failed") throw new Error("Example compaction failed");
          return { compacted: true };
        });
        if (outcome === "failed") vi.spyOn(console, "warn").mockImplementation(() => {});
        const manager = makeMockDeferSessionManager({ sessions: [sessionId] });
        const sm = { ...manager, hasPersistedPeerMessage: async () => manager._started.length > 0 };
        const recordSpan = vi.fn();
        const contextHygiene = new ContextHygieneController({
          getSettings: () => ({ mcpServers: {} }),
          getSummary: contexts.getSummary,
          getInsights: () => ({ breakdown: null, lastCompaction: null, cacheExpiresAt: null }),
          isSessionBusy: sm.isSessionBusy,
          getSessionHold: () => null,
          startIdleCompact,
          recordSpan,
        });
        const runner = createDeferredPromptRunner(store, sm as any, createGlobalBus(), undefined, { contextHygiene });

        runner.start();
        try {
          await vi.advanceTimersByTimeAsync(0);
          expect(store.get(id)?.status).toBe("running");
          expect(startIdleCompact).toHaveBeenCalledExactlyOnceWith(sessionId);
          expect(sm._started).toEqual([]);
          if (outcome === "cancelled") store.cancelPendingPeers(sessionId);
        } finally {
          finishCompact();
          await vi.advanceTimersByTimeAsync(0);
          runner.shutdown();
        }

        const cancelled = outcome === "cancelled";
        expect(sm._started).toEqual(cancelled ? [] : [{ sessionId, prompt }]);
        expect(store.get(id)?.status).toBe(cancelled ? "cancelled" : "completed");
        expect(recordSpan).toHaveBeenCalledWith("session.context_hygiene.compact", 0, sessionId, expect.objectContaining({
          trigger: "cold_wake", reason: "peer", outcome: outcome === "failed" ? "failed" : "compacted",
        }));
      },
    );

    it("does not redispatch an ambiguous live peer or replay stopped work", async () => {
      const store = createDeferredPromptStore(db);
      const sender = { kind: "agent" as const, sessionId: "sender" };
      const peer = peerDelivery(sender, "request");
      const id = store.beginPeerSend("session-1", { peer, content: "Check" }, "alive");
      const sm = { ...makeMockDeferSessionManager({ sessions: ["session-1"], persistedUserMessage: true }),
        ownsPeerRuntime: () => true, hasPersistedPeerMessage: vi.fn().mockResolvedValue(false) };
      const runner = createDeferredPromptRunner(store, sm as any, createGlobalBus());
      runner.start();
      try {
        await vi.advanceTimersByTimeAsync(LEASE_MS + DEFER_WATCHDOG_INTERVAL_MS);
        expect(store.get(id)).toMatchObject({ attempts: 1, status: "pending", lastError: expect.stringContaining("unconfirmed") });
        expect(sm._attention).toHaveLength(1);
        sm.hasPersistedPeerMessage.mockResolvedValue(true);
        await vi.advanceTimersByTimeAsync(DEFER_WATCHDOG_INTERVAL_MS);
        expect(store.get(id)?.status).toBe("completed");
        const stopped = store.beginPeerSend("session-1", { peer: peerDelivery(sender, "update"), content: "Check" }, "alive");
        store.cancelPendingPeers("session-1");
        sm.ownsPeerRuntime = () => false;
        await vi.advanceTimersByTimeAsync(DEFER_WATCHDOG_INTERVAL_MS);
        expect(store.get(stopped)?.status).toBe("cancelled");
        expect(sm._started).toEqual([]);
        expect(sm.hasPersistedUserMessage).not.toHaveBeenCalled();
      } finally { runner.shutdown(); }
    });

    it("deduplicates a persisted result even after its final attempt", async () => {
      const store = createDeferredPromptStore(db);
      const delivery = store.enqueueDelivery(createTriggerResultDelivery(
        { triggerId: "1", parentSessionId: "session-1" },
        "Already delivered.",
        { deliveryId: "delivery-1" },
      ));
      db.prepare("UPDATE deferred_prompts SET attempts = ? WHERE id = ?")
        .run(MAX_ATTEMPTS, delivery.id);
      const sm = makeMockDeferSessionManager({
        sessions: ["session-1"],
        persistedUserMessage: true,
      });
      const runner = createDeferredPromptRunner(store, sm as any, createGlobalBus());

      runner.start();
      await vi.advanceTimersByTimeAsync(0);

      expect(store.get(delivery.id)).toMatchObject({
        status: "completed",
        lastError: undefined,
      });
      expect(sm._started).toEqual([]);
      runner.shutdown();
    });

    it("does not let a stale delivery complete a message that was reactivated while it ran", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const prompt = store.create(
        "session-1",
        "Check status",
        new Date(Date.now() - 1_000).toISOString(),
      );
      let resolveDelivery!: () => void;
      const sm = makeMockDeferSessionManager({ sessions: ["session-1"] }) as any;
      sm.startWorkAndWaitForDelivery = vi.fn(() => new Promise<void>((resolve) => {
        resolveDelivery = resolve;
      }));
      const runner = createDeferredPromptRunner(store, sm, bus);

      runner.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.get(prompt.id)?.status).toBe("running");
      expect(store.cancelById(prompt.id)).toBe(true);
      expect(store.reactivate(prompt.id, new Date(Date.now() + 60_000).toISOString())).toBe(true);

      resolveDelivery();
      await vi.advanceTimersByTimeAsync(0);

      expect(store.get(prompt.id)?.status).toBe("pending");
      runner.shutdown();
    });

    it("holds due prompts while defer delivery readiness is not ready and resumes later", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const telemetryStore = createTelemetryStore(db);
      const past = new Date(Date.now() - 1000).toISOString();
      const dp = store.create("session-1", "Do something", past);
      let readinessCalls = 0;

      const sm = makeMockDeferSessionManager({ sessions: ["session-1"] }) as any;
      sm.getDeferDeliveryReadiness = vi.fn(() => {
        readinessCalls += 1;
        return readinessCalls >= 3
          ? { ready: true }
          : { ready: false, reason: "agent backend startup hold", retryAfterMs: 1000 };
      });
      const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
      const runner = createDeferredPromptRunner(
        store,
        sm,
        bus,
        undefined,
        { telemetryStore },
      );

      runner.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(sm._started).toHaveLength(0);
      expect(store.get(dp.id)).toMatchObject({ status: "pending", attempts: 0 });
      expect(infoSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1000);
      expect(sm._started).toHaveLength(0);
      expect(store.get(dp.id)).toMatchObject({ status: "pending", attempts: 0 });
      expect(infoSpy).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1000);
      expect(sm._started).toEqual([{ sessionId: "session-1", prompt: "Do something" }]);
      expect(store.get(dp.id)!.status).toBe("completed");
      expect(telemetryStore.querySpans({ name: "defer.runner.hold" })).toEqual([
        expect.objectContaining({
          metadata: expect.objectContaining({
            deferKind: "outbox",
            dueCount: 1,
            reason: "agent backend startup hold",
          }),
        }),
        expect.objectContaining({
          metadata: expect.objectContaining({
            deferKind: "outbox",
            dueCount: 1,
            reason: "agent backend startup hold",
          }),
        }),
      ]);
      runner.shutdown();
    });

    it("reclaims expired running on start", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const past = new Date(Date.now() - 1000).toISOString();
      const dp = store.create("session-1", "Prompt", past);

      // Manually set the row to running with an expired lease (simulate a crashed run)
      db.exec(`
        UPDATE deferred_prompts
        SET status = 'running', claimToken = 'old-token', leaseExpiresAt = '2000-01-01T00:00:00.000Z', attempts = 1
        WHERE id = '${dp.id}'
      `);

      const sm = makeMockDeferSessionManager({ sessions: ["session-1"] });
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();
      await vi.advanceTimersByTimeAsync(0);

      // Should reclaim to pending and then process
      expect(sm._started).toHaveLength(1);
      runner.shutdown();
    });

    it("reclaims running deferrals when their lease expires after startup", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const past = new Date(Date.now() - 1000).toISOString();
      const dp = store.create("session-1", "Prompt", past);
      store.claimDue(dp.id, LEASE_MS);

      const sm = makeMockDeferSessionManager({ sessions: ["session-1"] });
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();
      await vi.advanceTimersByTimeAsync(0);

      expect(sm._started).toHaveLength(0);
      expect(store.get(dp.id)!.status).toBe("running");

      await vi.advanceTimersByTimeAsync(LEASE_MS - 1);
      expect(sm._started).toHaveLength(0);
      expect(store.get(dp.id)!.status).toBe("running");

      await vi.advanceTimersByTimeAsync(1);

      expect(sm._started).toEqual([{ sessionId: "session-1", prompt: "Prompt" }]);
      expect(store.get(dp.id)!.status).toBe("completed");
      runner.shutdown();
    });

    it("cancels every pending deferral, including one out of attempts, for a session missing from disk", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const past = new Date(Date.now() - 1000).toISOString();
      const first = store.create("ghost-session", "First", past);
      const second = store.create("ghost-session", "Second", past);
      db.prepare("UPDATE deferred_prompts SET attempts = ? WHERE id = ?")
        .run(MAX_ATTEMPTS, first.id);

      const sm = makeMockDeferSessionManager({ sessions: [] });
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();
      await vi.advanceTimersByTimeAsync(0);

      expect(sm._started).toHaveLength(0);
      expect(store.get(first.id)!.status).toBe("cancelled");
      expect(store.get(second.id)!.status).toBe("cancelled");
      expect(store.listDeliveriesForSession("ghost-session")).toEqual([]);
      runner.shutdown();
    });

    it("cancels due deferrals for sessions already archived before startup", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const past = new Date(Date.now() - 1000).toISOString();
      const archived = store.create("archived-session", "Do not send", past);
      db.prepare("UPDATE deferred_prompts SET attempts = ? WHERE id = ?")
        .run(MAX_ATTEMPTS, archived.id);

      const sm = makeMockDeferSessionManager({
        sessions: ["archived-session"],
        archivedSessions: new Set(["archived-session"]),
      });
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();
      await vi.advanceTimersByTimeAsync(0);

      expect(sm._started).toHaveLength(0);
      const dp = store.listForSession("archived-session")[0];
      expect(dp.status).toBe("cancelled");
      expect(store.listDeliveriesForSession("archived-session")).toEqual([]);
      runner.shutdown();
    });

    it("does not let one pending delivery acknowledgment block other sessions", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const past = new Date(Date.now() - 1000).toISOString();
      const first = store.create("session-1", "First", past);
      const second = store.create("session-2", "Second", past);

      let resolveFirst: (() => void) | undefined;
      const started: Array<{ sessionId: string; prompt: string }> = [];
      const sm = {
        readSessionsFromDisk: sessionsOnDisk(async () => [{ sessionId: "session-1" }, { sessionId: "session-2" }]),
        isSessionBusy: () => false,
        startWorkAndWaitForDelivery: (sessionId: string, prompt: string) => {
          started.push({ sessionId, prompt });
          if (sessionId === "session-1") {
            return new Promise<void>((resolve) => {
              resolveFirst = resolve;
            });
          }
          return Promise.resolve();
        },
      };
      const runner = createDeferredPromptRunner(store, sm as any, bus);

      runner.start();
      await vi.advanceTimersByTimeAsync(0);

      expect(started).toEqual([
        { sessionId: "session-1", prompt: "First" },
        { sessionId: "session-2", prompt: "Second" },
      ]);
      expect(store.get(first.id)?.status).toBe("running");
      expect(store.get(second.id)?.status).toBe("completed");

      resolveFirst?.();
      await vi.advanceTimersByTimeAsync(0);

      expect(store.get(first.id)?.status).toBe("completed");
      runner.shutdown();
    });

    it("renews the lease while waiting for delivery acknowledgment", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const past = new Date(Date.now() - 1000).toISOString();
      const deferred = store.create("session-1", "Prompt", past);
      let resolveDelivery: (() => void) | undefined;
      const started: Array<{ sessionId: string; prompt: string }> = [];
      const sm = {
        readSessionsFromDisk: sessionsOnDisk(async () => [{ sessionId: "session-1" }]),
        isSessionBusy: () => false,
        startWorkAndWaitForDelivery: (sessionId: string, prompt: string) => {
          started.push({ sessionId, prompt });
          return new Promise<void>((resolve) => {
            resolveDelivery = resolve;
          });
        },
      };
      const runner = createDeferredPromptRunner(store, sm as any, bus);

      runner.start();
      await vi.advanceTimersByTimeAsync(0);

      const initialLease = Date.parse(store.get(deferred.id)!.leaseExpiresAt!);
      await vi.advanceTimersByTimeAsync(LEASE_RENEW_INTERVAL_MS);
      const renewedLease = Date.parse(store.get(deferred.id)!.leaseExpiresAt!);

      expect(renewedLease).toBeGreaterThan(initialLease);

      await vi.advanceTimersByTimeAsync(LEASE_MS);
      expect(started).toEqual([{ sessionId: "session-1", prompt: "Prompt" }]);
      expect(store.get(deferred.id)).toMatchObject({ status: "running", attempts: 1 });

      resolveDelivery?.();
      await vi.advanceTimersByTimeAsync(0);

      expect(store.get(deferred.id)?.status).toBe("completed");
      runner.shutdown();
    });
  });

  describe("session:idle bus event", () => {
    it("reruns due processing when an idle event arrives during an in-flight pass", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const firstDue = new Date(Date.now() - 2_000).toISOString();
      const secondDue = new Date(Date.now() - 1_000).toISOString();
      store.create("busy-session", "Busy follow-up", firstDue);
      const other = store.create("other-session", "Other follow-up", secondDue);

      const busySessions = new Set(["busy-session"]);
      let resolveOther: (() => void) | undefined;
      const started: Array<{ sessionId: string; prompt: string }> = [];
      const sm = {
        readSessionsFromDisk: sessionsOnDisk(async () => [{ sessionId: "busy-session" }, { sessionId: "other-session" }]),
        isSessionBusy: (sessionId: string) => busySessions.has(sessionId),
        startWorkAndWaitForDelivery: (sessionId: string, prompt: string) => {
          started.push({ sessionId, prompt });
          if (sessionId === "other-session") {
            return new Promise<void>((resolve) => {
              resolveOther = resolve;
            });
          }
          return Promise.resolve();
        },
      };
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();

      await vi.advanceTimersByTimeAsync(0);
      expect(started).toEqual([{ sessionId: "other-session", prompt: "Other follow-up" }]);
      expect(store.listForSession("busy-session")[0].status).toBe("pending");
      expect(store.get(other.id)?.status).toBe("running");

      busySessions.delete("busy-session");
      bus.emit({ type: "session:idle", sessionId: "busy-session" });
      await vi.advanceTimersByTimeAsync(0);
      resolveOther?.();
      await vi.advanceTimersByTimeAsync(0);

      expect(started).toEqual([
        { sessionId: "other-session", prompt: "Other follow-up" },
        { sessionId: "busy-session", prompt: "Busy follow-up" },
      ]);
      expect(store.listForSession("busy-session")[0].status).toBe("completed");
      expect(store.get(other.id)?.status).toBe("completed");
      runner.shutdown();
    });

    it("steers a trigger's message into a chat waiting on a question, naming the trigger", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const message = createTriggerMessageDelivery({
        triggerId: "trigger-1", parentSessionId: "waiting-session", name: "Release watch", prompt: "Check the build", continues: true,
      });
      store.enqueueDelivery(message);
      const steerSession = vi.fn(async () => {});
      const startWorkAndWaitForDelivery = vi.fn(async () => {});
      const sm = {
        readSessionsFromDisk: sessionsOnDisk(async () => [{ sessionId: "waiting-session" }]),
        isSessionBusy: () => true,
        getPendingUserInputCount: () => 1,
        steerSession,
        startWorkAndWaitForDelivery,
      };
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();
      await vi.advanceTimersByTimeAsync(0);

      expect(steerSession).toHaveBeenCalledExactlyOnceWith(
        "waiting-session", message.prompt, undefined, undefined, { sender: { kind: "trigger", name: "Release watch" } },
      );
      expect(startWorkAndWaitForDelivery).not.toHaveBeenCalled();
      expect(store.get(message.id)?.status).toBe("completed");
      runner.shutdown();
    });

    it("keeps other queued messages waiting while the chat waits on a question", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const result = createTriggerResultDelivery({ triggerId: "trigger-1", parentSessionId: "waiting-session" }, "Build passed");
      store.enqueueDelivery(result);
      const steerSession = vi.fn(async () => {});
      const sm = {
        readSessionsFromDisk: sessionsOnDisk(async () => [{ sessionId: "waiting-session" }]),
        isSessionBusy: () => true,
        getPendingUserInputCount: () => 1,
        steerSession,
        startWorkAndWaitForDelivery: vi.fn(async () => {}),
      };
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();
      await vi.advanceTimersByTimeAsync(0);

      expect(steerSession).not.toHaveBeenCalled();
      expect(store.get(result.id)?.status).toBe("pending");
      runner.shutdown();
    });
  });

  describe("session archive", () => {
    it("cancels pending deferrals for every session of a bulk archive", () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const future = new Date(Date.now() + 60_000).toISOString();
      store.create("session-1", "Later", future);
      store.create("session-2", "Later", future);
      store.create("session-3", "Later", future);

      const deps = { sessionMetaStore: createSessionMetaStore(db), globalBus: bus };
      setSessionsArchived(deps, ["session-1", "session-2"], true);
      setSessionsArchived(deps, ["session-1", "session-3"], false);
      expect(store.listForSession("session-1")[0].status).toBe("cancelled");
      expect(store.listForSession("session-2")[0].status).toBe("cancelled");
      expect(store.listForSession("session-3")[0].status).toBe("pending");
    });
  });

  describe("waiting for the Bridge", () => {
    const FULL = "All 32 live Copilot contexts are currently in use.";

    it("keeps a restart notice pending, uncounted, while no Copilot context is free", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const dueAt = new Date(Date.now() - 1_000).toISOString();
      const check = store.create("session-1", "Check status", dueAt);
      const sm = makeMockDeferSessionManager({ sessions: ["session-1"] }) as any;
      let full = true;
      sm.getSessionCapacityWait = vi.fn(() => (full ? FULL : undefined));
      const runner = createDeferredPromptRunner(store, sm, bus);

      runner.start();
      await vi.advanceTimersByTimeAsync(60 * DEFER_WATCHDOG_INTERVAL_MS);

      expect(sm._started).toEqual([]);
      expect(store.get(check.id)).toMatchObject({ status: "pending", attempts: 0, runAt: dueAt, lastError: FULL });
      expect(store.listDeliveriesForSession("session-1")).toEqual([]);

      full = false;
      await vi.advanceTimersByTimeAsync(DEFER_WATCHDOG_INTERVAL_MS);

      expect(sm._started).toEqual([{ sessionId: "session-1", prompt: "Check status" }]);
      const done = store.get(check.id)!;
      expect(done).toMatchObject({ status: "completed", attempts: 1 });
      expect(done.lastError).toBeUndefined();
      runner.shutdown();
    });

    it("sends a message to a loaded chat when no context is free, and holds one for a chat that needs loading", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const loaded = store.enqueueDelivery(createTriggerResultDelivery(
        { triggerId: "a", parentSessionId: "loaded-chat" },
        "Build finished.",
        { deliveryId: "to-loaded" },
      ));
      const unloaded = store.enqueueDelivery(createTriggerResultDelivery(
        { triggerId: "b", parentSessionId: "unloaded-chat" },
        "Build finished.",
        { deliveryId: "to-unloaded" },
      ));
      const sm = makeMockDeferSessionManager({ sessions: ["loaded-chat", "unloaded-chat"] }) as any;
      let full = true;
      // The real manager answers undefined for a chat it already holds: no new context needed.
      sm.getSessionCapacityWait = vi.fn((sessionId?: string) =>
        full && sessionId !== "loaded-chat" ? FULL : undefined);
      const runner = createDeferredPromptRunner(store, sm, bus);

      runner.start();
      await vi.advanceTimersByTimeAsync(10 * DEFER_WATCHDOG_INTERVAL_MS);

      // A message is asked about by chat, never as a context-less check.
      expect(sm.getSessionCapacityWait).not.toHaveBeenCalledWith(undefined);
      expect(sm._started.map((start: { sessionId: string }) => start.sessionId)).toEqual(["loaded-chat"]);
      expect(store.get(loaded.id)?.status).toBe("completed");
      // Nothing was started in the other chat, so it showed no busy state and no error.
      expect(store.get(unloaded.id)).toMatchObject({ status: "pending", attempts: 0, lastError: FULL });

      full = false;
      await vi.advanceTimersByTimeAsync(DEFER_WATCHDOG_INTERVAL_MS);
      expect(store.get(unloaded.id)?.status).toBe("completed");
      runner.shutdown();
    });

    it("does not count a message whose chat could not be loaded for lack of capacity", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const notice = store.enqueueDelivery(createTriggerResultDelivery(
        { triggerId: "source", parentSessionId: "session-1" },
        "FINAL TRIGGER RESULT: The trigger source failed after 5 attempts.",
        { deliveryId: "failure-notice" },
      ));
      let full = false;
      let refused = false;
      const delivered: string[] = [];
      const sm = {
        readSessionsFromDisk: sessionsOnDisk(async () => [{ sessionId: "session-1" }]),
        isSessionBusy: () => false,
        hasPersistedUserMessage: async () => false,
        getSessionCapacityWait: vi.fn(() => (full ? FULL : undefined)),
        // The last context goes between the check and the resume; refused with a plain error.
        startWorkAndWaitForDelivery: vi.fn(async (_sessionId: string, prompt: string) => {
          if (!refused) {
            refused = true;
            full = true;
            throw new Error(FULL);
          }
          delivered.push(prompt);
        }),
      };
      const runner = createDeferredPromptRunner(store, sm as any, bus);

      runner.start();
      // A full house far longer than the five tries a message gets for real failures.
      await vi.advanceTimersByTimeAsync(3 * MAX_ATTEMPTS * DEFER_WATCHDOG_INTERVAL_MS);

      // Tried once, refused, and then not started again while the chat cannot be loaded.
      expect(sm.startWorkAndWaitForDelivery).toHaveBeenCalledOnce();
      expect(store.get(notice.id)).toMatchObject({ status: "pending", attempts: 0, lastError: FULL });

      full = false;
      await vi.advanceTimersByTimeAsync(DEFER_WATCHDOG_INTERVAL_MS);
      expect(delivered).toEqual([notice.prompt]);
      expect(store.get(notice.id)).toMatchObject({ status: "completed", attempts: 1 });
      runner.shutdown();
    });

    it("keeps a chat's messages in order while the first waits for the chat to be loaded", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const first = store.enqueueDelivery(createTriggerResultDelivery(
        { triggerId: "a", parentSessionId: "session-1" },
        "Build started.",
        { deliveryId: "first" },
      ), new Date(Date.now() - 2_000).toISOString());
      const second = store.enqueueDelivery(createTriggerResultDelivery(
        { triggerId: "a", parentSessionId: "session-1" },
        "Build finished.",
        { deliveryId: "second" },
      ), new Date(Date.now() - 1_000).toISOString());
      const sm = makeMockDeferSessionManager({ sessions: ["session-1"] }) as any;
      let full = true;
      sm.getSessionCapacityWait = vi.fn(() => (full ? FULL : undefined));
      const runner = createDeferredPromptRunner(store, sm, bus);

      runner.start();
      await vi.advanceTimersByTimeAsync(2 * DEFER_WATCHDOG_INTERVAL_MS);
      // The second message is not sent ahead of the first, and is not even asked about.
      expect(sm._started).toEqual([]);
      expect(store.get(second.id)?.lastError).toBeUndefined();

      full = false;
      await vi.advanceTimersByTimeAsync(DEFER_WATCHDOG_INTERVAL_MS);
      expect(sm._started.map((start: { prompt: string }) => start.prompt)).toEqual([first.prompt, second.prompt]);
      runner.shutdown();
    });
  });

  describe("retry logic", () => {
    it("retries on busy error with backoff", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const past = new Date(Date.now() - 1000).toISOString();
      store.create("session-1", "Prompt", past);

      const sm = makeMockDeferSessionManager({
        sessions: ["session-1"],
        startWorkError: new Error("Session is busy processing another message"),
      });
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();
      // Only flush the initial async pass; don't advance into retry timers
      await vi.advanceTimersByTimeAsync(0);

      const dp = store.listForSession("session-1")[0];
      // After one attempt the prompt should be re-queued pending with backoff
      expect(dp.status).toBe("pending");
      expect(dp.attempts).toBe(1);
      expect(Date.parse(dp.runAt)).toBeGreaterThan(Date.now());
      runner.shutdown();
    });

    it("pauses on restart pending without burning attempts", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const past = new Date(Date.now() - 1000).toISOString();
      store.create("session-1", "Prompt", past);

      let restartPending = true;
      const started: Array<{ sessionId: string; prompt: string }> = [];
      const sm = {
        readSessionsFromDisk: sessionsOnDisk(async () => [{ sessionId: "session-1" }]),
        isSessionBusy: () => false,
        startWorkAndWaitForDelivery: async (sessionId: string, prompt: string) => {
          if (restartPending) throw new Error(BRIDGE_RESTARTING_MESSAGE);
          started.push({ sessionId, prompt });
        },
      };
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();
      await vi.advanceTimersByTimeAsync(0);

      let dp = store.listForSession("session-1")[0];
      expect(dp.status).toBe("pending");
      expect(dp.attempts).toBe(0);
      expect(started).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(80_000);
      dp = store.listForSession("session-1")[0];
      expect(dp.status).toBe("pending");
      expect(dp.attempts).toBe(0);

      restartPending = false;
      runner.poke();
      await vi.advanceTimersByTimeAsync(0);

      expect(started).toEqual([{ sessionId: "session-1", prompt: "Prompt" }]);
      expect(store.listForSession("session-1")[0].status).toBe("completed");
      runner.shutdown();
    });

    it.each([
      PROMPT_DELIVERY_ABORTED_MESSAGE,
      PROMPT_DELIVERY_SHUTDOWN_MESSAGE,
    ])("re-queues interrupted pre-acceptance delivery without burning attempts: %s", async (message) => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const past = new Date(Date.now() - 1000).toISOString();
      store.create("session-1", "Prompt", past);

      const sm = makeMockDeferSessionManager({
        sessions: ["session-1"],
        startWorkError: new Error(message),
      });
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();
      await vi.advanceTimersByTimeAsync(0);

      const dp = store.listForSession("session-1")[0];
      expect(dp.status).toBe("pending");
      expect(dp.attempts).toBe(0);
      expect(dp.claimToken).toBeUndefined();
      expect(dp.leaseExpiresAt).toBeUndefined();
      runner.shutdown();
    });

    it.each([
      BACKEND_DISCONNECTED_MESSAGE,
      BACKEND_RECONNECTING_MESSAGE,
    ])("pauses backend-unavailable delivery without burning attempts: %s", async (message) => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const past = new Date(Date.now() - 1000).toISOString();
      store.create("session-1", "Prompt", past);

      const sm = makeMockDeferSessionManager({
        sessions: ["session-1"],
        startWorkError: new Error(message),
      });
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();
      await vi.advanceTimersByTimeAsync(0);

      const dp = store.listForSession("session-1")[0];
      expect(dp.status).toBe("pending");
      expect(dp.attempts).toBe(0);
      expect(dp.claimToken).toBeUndefined();
      expect(dp.leaseExpiresAt).toBeUndefined();
      runner.shutdown();
    });

    it.each([
      "Session tool initialization did not complete before prompt delivery",
      "resumeSession timed out after 60s",
    ])("retries transient delivery error with backoff until MAX_ATTEMPTS: %s", async (message) => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const past = new Date(Date.now() - 1000).toISOString();
      const dp = store.create("session-1", "Prompt", past);
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const sm = makeMockDeferSessionManager({
        sessions: ["session-1"],
        startWorkError: new Error(message),
      });
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();

      for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
        await vi.advanceTimersByTimeAsync(attempt === 1 ? 0 : INITIAL_BACKOFF_MS * Math.pow(2, attempt - 2));
        const row = store.get(dp.id)!;
        expect(row.status).toBe("pending");
        expect(row.attempts).toBe(attempt);
        expect(Date.parse(row.runAt) - Date.now()).toBe(INITIAL_BACKOFF_MS * Math.pow(2, attempt - 1));
      }

      await vi.advanceTimersByTimeAsync(INITIAL_BACKOFF_MS * Math.pow(2, MAX_ATTEMPTS - 2));
      expect(store.get(dp.id)).toMatchObject({
        status: "failed",
        attempts: MAX_ATTEMPTS,
        lastError: message,
      });
      expect(store.listDeliveriesForSession("session-1")).toEqual([]);
      runner.shutdown();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it("marks failed after MAX_ATTEMPTS non-retryable errors", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const past = new Date(Date.now() - 1000).toISOString();
      const dp = store.create("session-1", "Prompt", past);

      // Set attempts to MAX_ATTEMPTS - 1 so next attempt exceeds max
      db.exec(`UPDATE deferred_prompts SET attempts = ${MAX_ATTEMPTS - 1} WHERE id = '${dp.id}'`);

      const sm = makeMockDeferSessionManager({
        sessions: ["session-1"],
        startWorkError: new Error("Fatal error"),
      });
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();
      await vi.advanceTimersByTimeAsync(0);

      const updated = store.get(dp.id)!;
      expect(updated.status).toBe("failed");
      expect(updated.lastError).toContain("Fatal error");
      expect(sm._attention).toEqual([{ sessionId: "session-1", at: expect.any(String) }]);
      expect(store.listDeliveriesForSession("session-1")).toEqual([]);
      runner.shutdown();
    });

    it("does not recursively notify when a parent delivery exhausts retries", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const delivery = store.enqueueDelivery(createTriggerResultDelivery(
        { triggerId: "source", parentSessionId: "session-1" },
        "Source trigger failed.",
        { deliveryId: "failed-delivery" },
      ));
      db.prepare("UPDATE deferred_prompts SET attempts = ? WHERE id = ?")
        .run(MAX_ATTEMPTS - 1, delivery.id);
      const sm = makeMockDeferSessionManager({
        sessions: ["session-1"],
        startWorkError: new Error("Parent delivery failed"),
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const runner = createDeferredPromptRunner(store, sm as any, bus);

      runner.start();
      await vi.advanceTimersByTimeAsync(0);

      expect(store.get(delivery.id)).toMatchObject({
        status: "failed",
        attempts: MAX_ATTEMPTS,
        lastError: "Parent delivery failed",
      });
      expect(store.listDeliveriesForSession("session-1")).toHaveLength(1);
      runner.shutdown();
      errorSpy.mockRestore();
    });

    it("fails a message that used its last try before a restart without sending it again", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const dp = store.create("session-1", "Prompt", new Date(Date.now() - 1_000).toISOString());
      db.prepare(`
        UPDATE deferred_prompts
        SET status = 'running', attempts = ?, lastError = ?,
            claimToken = 'stale-claim', leaseExpiresAt = '2000-01-01T00:00:00.000Z'
        WHERE id = ?
      `).run(MAX_ATTEMPTS, "Previous attempt failed", dp.id);
      const sm = makeMockDeferSessionManager({ sessions: ["session-1"] });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const runner = createDeferredPromptRunner(store, sm as any, bus);

      runner.start();
      await vi.advanceTimersByTimeAsync(0);

      expect(store.get(dp.id)).toMatchObject({
        status: "failed",
        attempts: MAX_ATTEMPTS,
        lastError: "Deferred execution lease expired before completion.",
      });
      expect(sm._started).toEqual([]);
      runner.shutdown();
      errorSpy.mockRestore();
    });
  });

  describe("future prompt timer", () => {
    it("caps far-future timer delays below Node's timeout overflow limit", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const future = new Date(Date.now() + MAX_TIMER_DELAY_MS + 60_000).toISOString();
      store.create("session-1", "Much later", future);

      const sm = makeMockDeferSessionManager({ sessions: ["session-1"] });
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();

      await vi.advanceTimersByTimeAsync(1);
      expect(sm._started).toHaveLength(0);
      expect(store.listForSession("session-1")[0].status).toBe("pending");

      runner.shutdown();
    });

    it("does not let an overdue busy-session deferral starve later deferrals for other sessions", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const past = new Date(Date.now() - 1_000).toISOString();
      const future = new Date(Date.now() + 5_000).toISOString();
      store.create("busy-session", "Busy follow-up", past);
      store.create("other-session", "Other follow-up", future);

      const busySessions = new Set(["busy-session"]);
      const sm = makeMockDeferSessionManager({ sessions: ["busy-session", "other-session"], busySessions });
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();

      await vi.advanceTimersByTimeAsync(0);
      expect(sm._started).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(sm._started).toEqual([{ sessionId: "other-session", prompt: "Other follow-up" }]);
      expect(store.listForSession("busy-session")[0].status).toBe("pending");
      expect(store.listForSession("other-session")[0].status).toBe("completed");

      runner.shutdown();
    });
  });

  describe("shutdown", () => {
    it("does not dispatch queued idle work after shutdown", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const past = new Date(Date.now() - 1_000).toISOString();
      store.create("session-1", "Should not run", past);

      const busySessions = new Set(["session-1"]);
      const sm = makeMockDeferSessionManager({ sessions: ["session-1"], busySessions });
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();

      await vi.advanceTimersByTimeAsync(0);
      busySessions.delete("session-1");
      bus.emit({ type: "session:idle", sessionId: "session-1" });
      runner.shutdown();
      await vi.advanceTimersByTimeAsync(0);

      expect(sm._started).toHaveLength(0);
      expect(store.listForSession("session-1")[0].status).toBe("pending");
    });
  });

  describe("watchdog catch-up", () => {
      it("retries an overdue busy session even when the idle event is missed", async () => {
        const store = createDeferredPromptStore(db);
        const bus = createGlobalBus();
        const busySessions = new Set(["session-1"]);
        const deferred = store.create("session-1", "Follow-up", new Date(Date.now() - 1_000).toISOString());
        const sm = makeMockDeferSessionManager({ sessions: ["session-1"], busySessions });
        const runner = createDeferredPromptRunner(store, sm as any, bus);

        runner.start();
        await vi.advanceTimersByTimeAsync(0);
        expect(store.get(deferred.id)).toMatchObject({ status: "pending", attempts: 0 });
        busySessions.clear();

        await vi.advanceTimersByTimeAsync(DEFER_WATCHDOG_INTERVAL_MS - 1);
        expect(sm._started).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(1);
        expect(sm._started).toEqual([{ sessionId: "session-1", prompt: "Follow-up" }]);
        expect(store.get(deferred.id)?.status).toBe("completed");
        runner.shutdown();
      });

      it("catches a lost exact timer and records overdue sweep telemetry", async () => {
        const store = createDeferredPromptStore(db);
        const telemetryStore = createTelemetryStore(db);
        const bus = createGlobalBus();
        const future = new Date(Date.now() + 5_000).toISOString();
        const deferred = store.create("session-1", "Wake after sleep", future);
        const sm = makeMockDeferSessionManager({ sessions: ["session-1"] });
        const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
        const runner = createDeferredPromptRunner(
          store,
          sm as any,
          bus,
          undefined,
          { telemetryStore },
        );

        runner.start();
        await vi.advanceTimersByTimeAsync(0);
        let timerIndex = -1;
        for (let index = 0; index < timeoutSpy.mock.calls.length; index++) {
          if (timeoutSpy.mock.calls[index]?.[1] === 5_000) timerIndex = index;
        }
        const exactTimer = timeoutSpy.mock.results[timerIndex]?.value as ReturnType<typeof setTimeout> | undefined;
        expect(exactTimer).toBeDefined();
        clearTimeout(exactTimer);
        timeoutSpy.mockRestore();

        await vi.advanceTimersByTimeAsync(DEFER_WATCHDOG_INTERVAL_MS);

        expect(sm._started).toEqual([{ sessionId: "session-1", prompt: "Wake after sleep" }]);
        expect(store.get(deferred.id)?.status).toBe("completed");
        expect(telemetryStore.querySpans({ name: "defer.runner.watchdog_sweep" })[0]).toMatchObject({
          metadata: {
            deferKind: "outbox",
            overdueCount: 1,
            oldestOverdueAgeMs: expect.any(Number),
          },
        });
        runner.shutdown();
      });

      it("isolates item failures and releases the same-session guard for the next sweep", async () => {
        const store = createDeferredPromptStore(db);
        const bus = createGlobalBus();
        const dueAt = new Date(Date.now() - 1_000).toISOString();
        const first = store.create("session-1", "First", dueAt);
        const second = store.create("session-2", "Second", dueAt);
        const originalClaimDue = store.claimDue.bind(store);
        let failFirstClaim = true;
        vi.spyOn(store, "claimDue").mockImplementation((id, leaseMs) => {
          if (id === first.id && failFirstClaim) {
            failFirstClaim = false;
            throw new Error("simulated claim failure");
          }
          return originalClaimDue(id, leaseMs);
        });
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        let resolveSecond: (() => void) | undefined;
        const started: Array<{ sessionId: string; prompt: string }> = [];
        const sm = {
          readSessionsFromDisk: sessionsOnDisk(async () => [{ sessionId: "session-1" }, { sessionId: "session-2" }]),
          isSessionBusy: () => false,
          startWorkAndWaitForDelivery: (sessionId: string, prompt: string) => {
            started.push({ sessionId, prompt });
            if (sessionId === "session-2") {
              return new Promise<void>((resolve) => {
                resolveSecond = resolve;
              });
            }
            return Promise.resolve();
          },
        };
        const runner = createDeferredPromptRunner(store, sm as any, bus);

        runner.start();
        await vi.advanceTimersByTimeAsync(0);

        expect(started).toEqual([{ sessionId: "session-2", prompt: "Second" }]);
        expect(store.get(first.id)?.status).toBe("pending");
        expect(store.get(second.id)?.status).toBe("running");

        await vi.advanceTimersByTimeAsync(DEFER_WATCHDOG_INTERVAL_MS);

        expect(started).toEqual([
          { sessionId: "session-2", prompt: "Second" },
          { sessionId: "session-1", prompt: "First" },
        ]);
        expect(store.get(first.id)?.status).toBe("completed");
        resolveSecond?.();
        await vi.advanceTimersByTimeAsync(0);
        expect(store.get(second.id)?.status).toBe("completed");
        errorSpy.mockRestore();
        runner.shutdown();
      });

      it("rolls back a claimed row when setup fails after the claim", async () => {
        const store = createDeferredPromptStore(db);
        const bus = createGlobalBus();
        const deferred = store.create("session-1", "Retry setup", new Date(Date.now() - 1_000).toISOString());
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const sm = makeMockDeferSessionManager({ sessions: ["session-1"] });
        const runner = createDeferredPromptRunner(store, sm as any, bus);

        runner.start();
        // start() armed its watchdog; the next interval is the lease renewal after the claim.
        vi.spyOn(globalThis, "setInterval").mockImplementationOnce(() => {
          throw new Error("simulated renewal setup failure");
        });
        await vi.advanceTimersByTimeAsync(0);

        expect(sm._started).toHaveLength(0);
        expect(store.get(deferred.id)).toMatchObject({ status: "pending", attempts: 0 });

        await vi.advanceTimersByTimeAsync(DEFER_WATCHDOG_INTERVAL_MS);

        expect(sm._started).toEqual([{ sessionId: "session-1", prompt: "Retry setup" }]);
        expect(store.get(deferred.id)).toMatchObject({ status: "completed", attempts: 1 });
        errorSpy.mockRestore();
        runner.shutdown();
      });

      it("does not duplicate delivery when the exact timer and watchdog wake together", async () => {
        const store = createDeferredPromptStore(db);
        const bus = createGlobalBus();
        const deferred = store.create(
          "session-1",
          "Exactly once",
          new Date(Date.now() + DEFER_WATCHDOG_INTERVAL_MS).toISOString(),
        );
        const sm = makeMockDeferSessionManager({ sessions: ["session-1"] });
        const runner = createDeferredPromptRunner(store, sm as any, bus);

        runner.start();
        await vi.advanceTimersByTimeAsync(DEFER_WATCHDOG_INTERVAL_MS);

        expect(sm._started).toEqual([{ sessionId: "session-1", prompt: "Exactly once" }]);
        expect(store.get(deferred.id)?.status).toBe("completed");
        runner.shutdown();
      });

      it("fires a pending prompt at its deadline and records the exact timer wake", async () => {
        const store = createDeferredPromptStore(db);
        const telemetryStore = createTelemetryStore(db);
        const bus = createGlobalBus();
        const deferred = store.create(
          "session-1",
          "Exact wake",
          new Date(Date.now() + 5_000).toISOString(),
        );
        const sm = makeMockDeferSessionManager({ sessions: ["session-1"] });
        const runner = createDeferredPromptRunner(
          store,
          sm as any,
          bus,
          undefined,
          { telemetryStore },
        );

        runner.start();
        await vi.advanceTimersByTimeAsync(4_999);
        expect(store.get(deferred.id)?.status).toBe("pending");
        expect(sm._started).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(store.get(deferred.id)?.status).toBe("completed");

        expect(sm._started).toEqual([{ sessionId: "session-1", prompt: "Exact wake" }]);
        expect(telemetryStore.querySpans({ name: "defer.runner.timer_wake" })[0]).toMatchObject({
          metadata: {
            deferKind: "outbox",
            scheduledFor: deferred.runAt,
            wakeDriftMs: expect.any(Number),
          },
        });
        runner.shutdown();
      });

      it("records watchdog sweep failures and continues future sweeps", async () => {
        const store = createDeferredPromptStore(db);
        const telemetryStore = createTelemetryStore(db);
        const bus = createGlobalBus();
        const sm = makeMockDeferSessionManager({ sessions: [] });
        const runner = createDeferredPromptRunner(
          store,
          sm as any,
          bus,
          undefined,
          { telemetryStore },
        );

        runner.start();
        await vi.advanceTimersByTimeAsync(0);
        const listDueSpy = vi.spyOn(store, "listDue").mockImplementationOnce(() => {
          throw new Error("simulated sweep failure");
        });
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

        await vi.advanceTimersByTimeAsync(DEFER_WATCHDOG_INTERVAL_MS);

        expect(telemetryStore.querySpans({ name: "defer.runner.watchdog_sweep_failure" })[0]).toMatchObject({
          metadata: {
            deferKind: "outbox",
            error: "simulated sweep failure",
          },
        });

        await vi.advanceTimersByTimeAsync(DEFER_WATCHDOG_INTERVAL_MS);
        expect(listDueSpy).toHaveBeenCalledTimes(3);
        errorSpy.mockRestore();
        runner.shutdown();
      });

      it("stops watchdog retries on shutdown", async () => {
        const store = createDeferredPromptStore(db);
        const bus = createGlobalBus();
        const busySessions = new Set(["session-1"]);
        const deferred = store.create("session-1", "Do not run", new Date(Date.now() - 1_000).toISOString());
        const sm = makeMockDeferSessionManager({ sessions: ["session-1"], busySessions });
        const runner = createDeferredPromptRunner(store, sm as any, bus);

        runner.start();
        await vi.advanceTimersByTimeAsync(0);
        runner.shutdown();
        busySessions.clear();
        await vi.advanceTimersByTimeAsync(DEFER_WATCHDOG_INTERVAL_MS);

        expect(sm._started).toHaveLength(0);
        expect(store.get(deferred.id)?.status).toBe("pending");
      });
  });

  describe("one per session per pass", () => {
    it("processes only the first due prompt per session per pass", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const t1 = new Date(Date.now() - 2000).toISOString();
      const t2 = new Date(Date.now() - 1000).toISOString();
      store.create("session-1", "First", t1);
      store.create("session-1", "Second", t2);

      let resolveFirst: (() => void) | undefined;
      const started: Array<{ sessionId: string; prompt: string }> = [];
      const sm = {
        readSessionsFromDisk: sessionsOnDisk(async () => [{ sessionId: "session-1" }]),
        isSessionBusy: () => false,
        startWorkAndWaitForDelivery: (sessionId: string, prompt: string) => {
          started.push({ sessionId, prompt });
          if (prompt === "First") {
            return new Promise<void>((resolve) => {
              resolveFirst = resolve;
            });
          }
          return Promise.resolve();
        },
      };
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();
      // Flush only the initial async processDue pass (no timer advance into future items)
      await vi.advanceTimersByTimeAsync(0);

      // Only one should be dispatched in the first pass (FIFO per session)
      expect(started).toEqual([{ sessionId: "session-1", prompt: "First" }]);

      resolveFirst?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(started).toEqual([
        { sessionId: "session-1", prompt: "First" },
        { sessionId: "session-1", prompt: "Second" },
      ]);
      runner.shutdown();
    });

    it("does not strand the next same-session prompt when the first prompt fails", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const t1 = new Date(Date.now() - 2000).toISOString();
      const t2 = new Date(Date.now() - 1000).toISOString();
      const first = store.create("session-1", "First", t1);
      const second = store.create("session-1", "Second", t2);
      db.exec(`UPDATE deferred_prompts SET attempts = ${MAX_ATTEMPTS - 1} WHERE id = '${first.id}'`);
      const started: Array<{ sessionId: string; prompt: string }> = [];
      const sm = {
        readSessionsFromDisk: sessionsOnDisk(async () => [{ sessionId: "session-1" }]),
        isSessionBusy: () => false,
        startWorkAndWaitForDelivery: async (sessionId: string, prompt: string) => {
          started.push({ sessionId, prompt });
          if (prompt === "First") throw new Error("Fatal error");
        },
      };

      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const runner = createDeferredPromptRunner(store, sm as any, bus);
      runner.start();
      await vi.advanceTimersByTimeAsync(0);

      expect(started).toEqual([
        { sessionId: "session-1", prompt: "First" },
        { sessionId: "session-1", prompt: "Second" },
      ]);
      expect(store.get(first.id)?.status).toBe("failed");
      expect(store.get(second.id)?.status).toBe("completed");
      errorSpy.mockRestore();
      runner.shutdown();
    });
  });

  describe("management job results", () => {
    function failJobFor(sessionId: string) {
      const jobs = createManagementJobStore(db, { dataDir: makeTestDir("runner-management-job-results") });
      const job = jobs.enqueue("staging_preview", { stagingDir: "worktree" }, { originSessionId: sessionId });
      jobs.fail(job.id, "Preview validation failed.");
      return managementJobDeliveryId(job.id);
    }

    it("waits for a busy origin session and sends the result when it goes idle", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const deliveryId = failJobFor("session-1");
      const busySessions = new Set(["session-1"]);
      const sm = makeMockDeferSessionManager({ sessions: ["session-1"], busySessions });
      const runner = createDeferredPromptRunner(store, sm as any, bus);

      runner.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(sm._started).toEqual([]);
      expect(store.get(deliveryId)?.status).toBe("pending");

      busySessions.delete("session-1");
      bus.emit({ type: "session:idle", sessionId: "session-1" });
      await vi.advanceTimersByTimeAsync(0);

      expect(sm._started).toEqual([
        { sessionId: "session-1", prompt: expect.stringContaining("Preview validation failed.") },
      ]);
      expect(sm._started[0].prompt.startsWith("<bridge_notice>")).toBe(true);
      expect(store.get(deliveryId)?.status).toBe("completed");
      runner.shutdown();
    });

    it("finds a result another process queued at its next sweep", async () => {
      const store = createDeferredPromptStore(db);
      const sm = makeMockDeferSessionManager({ sessions: ["session-1"] });
      const runner = createDeferredPromptRunner(store, sm as any, createGlobalBus());
      runner.start();
      await vi.advanceTimersByTimeAsync(0);

      const deliveryId = failJobFor("session-1");
      await vi.advanceTimersByTimeAsync(DEFER_WATCHDOG_INTERVAL_MS);

      expect(sm._started).toHaveLength(1);
      expect(store.get(deliveryId)?.status).toBe("completed");
      runner.shutdown();
    });

    it("withdraws pending job and trigger results on archive but only tags the trigger for history", async () => {
      const store = createDeferredPromptStore(db);
      const bus = createGlobalBus();
      const busySessions = new Set(["session-1"]);
      const jobDeliveryId = failJobFor("session-1");
      const triggerDelivery = store.enqueueDelivery(createTriggerResultDelivery(
        { triggerId: "1", parentSessionId: "session-1" },
        "Trigger result.",
        { deliveryId: "trigger-delivery-1" },
      ));
      const sm = makeMockDeferSessionManager({ sessions: ["session-1"], busySessions });
      const runner = createDeferredPromptRunner(store, sm as any, bus);

      runner.start();
      await vi.advanceTimersByTimeAsync(0);
      createSessionMetaStore(db).setArchived("session-1", true);
      expect(store.get(jobDeliveryId)?.status).toBe("cancelled");
      expect(store.get(jobDeliveryId)?.retirementReason).toBeUndefined();
      expect(store.get(triggerDelivery.id)?.retirementReason).toBe("archived");
      runner.shutdown();
    });
  });

  describe("stopped background command notices", () => {
    it("starts a turn with the notice itself, without a worker, once the session is free", async () => {
      const store = createDeferredPromptStore(db);
      const commands = createBackgroundCommandStore(db);
      const bus = createGlobalBus();
      const startedAt = new Date(Date.now() - 5 * 60_000).toISOString();
      commands.syncRunning("session-1", [{ shellId: "3", startedAt, description: "Test refresh" }]);
      commands.markSessionStopped("session-1", "unloaded");
      const busySessions = new Set(["session-1"]);
      const sm = makeMockDeferSessionManager({ sessions: ["session-1"], busySessions }) as any;
      sm.tryAcquireDeferWorker = vi.fn();
      const runner = createDeferredPromptRunner(store, sm, bus);
      runner.start();

      // The session's own turn is still settling when the loss is recorded.
      expect(queueStoppedCommandWake({
        backgroundCommandStore: commands,
        deferredPromptStore: store,
        deferredPromptRunner: runner,
      }, "session-1")).toBe("queued");
      await vi.advanceTimersByTimeAsync(0);
      expect(sm._started).toEqual([]);

      busySessions.delete("session-1");
      bus.emit({ type: "session:idle", sessionId: "session-1" });
      await vi.advanceTimersByTimeAsync(0);

      expect(sm._started).toHaveLength(1);
      expect(sm._started[0].prompt.startsWith("<bridge_notice>")).toBe(true);
      expect(sm._started[0].prompt).toContain('shellId 3 "Test refresh"');
      expect(sm.tryAcquireDeferWorker).not.toHaveBeenCalled();
      expect(store.listDeliveriesForSession("session-1")[0]?.status).toBe("completed");
      runner.shutdown();
    });

    it("delivers it on the next sweep when the session was only being loaded again, with no run to end", async () => {
      const store = createDeferredPromptStore(db);
      const commands = createBackgroundCommandStore(db);
      const bus = createGlobalBus();
      const startedAt = new Date(Date.now() - 5 * 60_000).toISOString();
      commands.syncRunning("session-1", [{ shellId: "3", startedAt, description: "Test refresh" }]);
      commands.markSessionStopped("session-1", "unloaded");
      // A reload: the session is busy while it loads, and no run is in flight.
      const busySessions = new Set(["session-1"]);
      const sm = makeMockDeferSessionManager({ sessions: ["session-1"], busySessions }) as any;
      const runner = createDeferredPromptRunner(store, sm, bus);
      runner.start();

      expect(queueStoppedCommandWake({
        backgroundCommandStore: commands,
        deferredPromptStore: store,
        deferredPromptRunner: runner,
        hasRunInFlight: () => false,
      }, "session-1")).toBe("queued");
      await vi.advanceTimersByTimeAsync(0);
      expect(sm._started).toEqual([]);

      // Nothing announces that the session finished loading; the periodic sweep finds the message.
      busySessions.delete("session-1");
      await vi.advanceTimersByTimeAsync(DEFER_WATCHDOG_INTERVAL_MS);

      expect(sm._started).toHaveLength(1);
      expect(sm._started[0].prompt).toContain('shellId 3 "Test refresh"');
      expect(store.listDeliveriesForSession("session-1")[0]?.status).toBe("completed");
      runner.shutdown();
    });
  });
});
