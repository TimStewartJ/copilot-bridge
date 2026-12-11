import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { archivedEventSessionIds } from "../../shared/session-archive-event.js";
import type { DatabaseSync } from "../db.js";
import { createDeferredPromptStore } from "../deferred-prompt-store.js";
import { createGlobalBus, type StatusEvent } from "../global-bus.js";
import { createHelmStore } from "../helm/helm-store.js";
import { setSessionsArchived } from "../session-archive.js";
import { createSessionMetaStore, type SessionMetaStore } from "../session-meta-store.js";
import { createSessionToolDefinitions, SESSION_ARCHIVE_MAX_SESSIONS } from "../tools/session-tools.js";
import { createTriggerResultDelivery } from "../triggers/messages.js";
import { createTriggerStore } from "../triggers/store.js";
import { createChatTrigger, makeTestDir, setupTestDb } from "./helpers.js";

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

let db: DatabaseSync;
let sessionMetaStore: SessionMetaStore;
let events: StatusEvent[];
let globalBus: ReturnType<typeof createGlobalBus>;

beforeEach(() => {
  db = setupTestDb();
  sessionMetaStore = createSessionMetaStore(db);
  globalBus = createGlobalBus();
  events = [];
  globalBus.subscribe((event) => events.push(event));
});

afterEach(() => {
  db.close();
});

describe("setSessionsArchived", () => {
  it("keeps the single-session event shape for one session and stays silent for none", () => {
    setSessionsArchived({ sessionMetaStore, globalBus }, [], true);
    expect(events).toEqual([]);

    setSessionsArchived({ sessionMetaStore, globalBus }, [ID(1)], false);
    expect(events).toEqual([{ type: "session:archived", sessionId: ID(1), archived: false }]);
    expect(archivedEventSessionIds(events[0]!)).toEqual([ID(1)]);
  });

  it("archives, unpins and announces only the sessions whose writes commit", () => {
    const helm = createHelmStore(db);
    helm.importPins([ID(4), ID(1), ID(2), ID(3)]);
    db.exec(`CREATE TRIGGER fail_unpin BEFORE UPDATE ON helm_pins WHEN OLD.sessionId = '${ID(2)}'
      BEGIN SELECT RAISE(ABORT, 'unpin failed'); END`);

    const result = setSessionsArchived({ sessionMetaStore, globalBus }, [ID(1), ID(2), ID(3)], true);

    expect(result.sessionIds).toEqual([ID(1), ID(3)]);
    expect(result.errors).toEqual({ [ID(2)]: expect.stringContaining("unpin failed") });
    expect(events).toEqual([{ type: "session:archived", sessionIds: [ID(1), ID(3)], archived: true }]);
    expect(sessionMetaStore.listArchivedSessionIds().sort()).toEqual([ID(1), ID(3)]);
    expect(helm.listPins()).toEqual([ID(4), ID(2)]);

    helm.setPin(ID(3), "pinned");
    setSessionsArchived({ sessionMetaStore, globalBus }, result.sessionIds, false);
    helm.importPins([ID(1)]);
    expect(helm.listPins()).toEqual([ID(4), ID(2), ID(3)]);
  });
});

describe("session_archive tool", () => {
  function createHarness(options: { busy?: string[]; waiting?: string[] } = {}) {
    const copilotHome = makeTestDir("session-archive-tool");
    const deferredPromptStore = createDeferredPromptStore(db);
    const triggerStore = createTriggerStore(db);
    const tool = createSessionToolDefinitions({
      copilotHome,
      sessionMetaStore,
      globalBus,
      deferredPromptStore,
      triggerStore,
      sessionManager: {
        isSessionBusy: (sessionId: string) => options.busy?.includes(sessionId) ?? false,
        getPendingUserInputCount: (sessionId: string) => (options.waiting?.includes(sessionId) ? 1 : 0),
      },
    } as any).find((candidate) => candidate.name === "session_archive");
    if (!tool) throw new Error("session_archive tool not found");
    const addSession = (sessionId: string) => mkdirSync(join(copilotHome, "session-state", sessionId), { recursive: true });
    const call = (args: Record<string, unknown>) => tool.handler(
      args,
      { sessionId: ID(99), toolCallId: "tool-1", toolName: "session_archive", arguments: args },
    );
    return { call, addSession, deferredPromptStore, triggerStore };
  }

  it("archives many sessions with one announcement and leaves the ones in use alone", async () => {
    const busy = [ID(3)];
    const { call, addSession, deferredPromptStore, triggerStore } = createHarness({ busy, waiting: [ID(4)] });
    for (const n of [1, 2, 3, 4, 5, 6, 8]) addSession(ID(n));
    createChatTrigger(triggerStore, ID(5));
    deferredPromptStore.enqueueDelivery(createTriggerResultDelivery(
      { triggerId: "trigger-1", parentSessionId: ID(8) },
      "Deploy finished.",
      { deliveryId: "delivery-1" },
    ));
    sessionMetaStore.setArchived(ID(6), true);
    const archivedAt = sessionMetaStore.getMeta(ID(6))?.archivedAt;

    const result = await call({ sessionIds: [ID(1), ID(2), ID(3), ID(4), ID(5), ID(6), ID(7), "not-an-id", ID(1), ID(8)] });

    expect(result).toMatchObject({
      success: true,
      archived: true,
      changed: 2,
      alreadyInState: 1,
      skipped: [
        { sessionId: ID(3), reason: "running" },
        { sessionId: ID(4), reason: "waiting on the user" },
        { sessionId: ID(5), reason: "triggers pending" },
        { sessionId: ID(7), reason: "not found" },
        { sessionId: "not-an-id", reason: "not found" },
        { sessionId: ID(8), reason: "a result is waiting to be delivered" },
      ],
    });
    expect(events).toEqual([{ type: "session:archived", sessionIds: [ID(1), ID(2)], archived: true }]);
    expect(archivedEventSessionIds(events[0]!)).toEqual([ID(1), ID(2)]);
    expect([1, 2, 3, 4, 5, 7, 8].map((n) => sessionMetaStore.isArchived(ID(n))))
      .toEqual([true, true, false, false, false, false, false]);
    // No row for a missing session; an archived chat keeps its place in the archive.
    expect(sessionMetaStore.getMeta(ID(7))).toBeUndefined();
    expect(sessionMetaStore.getMeta(ID(6))?.archivedAt).toBe(archivedAt);

    const justArchived = archivedEventSessionIds(events[0]!);
    busy.push(ID(1));
    const restored = await call({ sessionIds: justArchived, archived: false });
    expect(restored).toMatchObject({ success: true, archived: false, changed: 2, skipped: [] });
    expect(events.slice(1)).toEqual([{ type: "session:archived", sessionIds: justArchived, archived: false }]);
    expect(justArchived.map((id) => sessionMetaStore.isArchived(id))).toEqual([false, false]);
  });

  it("refuses a call without sessions or with too many", async () => {
    const { call } = createHarness();

    expect(await call({ sessionIds: "nope" })).toMatchObject({ resultType: "failure" });
    expect(await call({ sessionIds: [" "] })).toMatchObject({ resultType: "failure" });
    const tooMany = Array.from({ length: SESSION_ARCHIVE_MAX_SESSIONS + 1 }, (_, index) => ID(index));
    expect(await call({ sessionIds: tooMany })).toMatchObject({ resultType: "failure" });
    expect(events).toEqual([]);
  });
});
