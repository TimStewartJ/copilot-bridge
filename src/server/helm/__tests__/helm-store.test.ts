import { describe, expect, it } from "vitest";
import { setupTestDb } from "../../__tests__/helpers.js";
import { createSessionMetaStore } from "../../session-meta-store.js";
import { initializeChatTriggerRetirement } from "../../triggers/retirement.js";
import { createTriggerStore } from "../../triggers/store.js";
import { createHelmStore, mergeHelmOrderOnce, pinHelmChatsOnce } from "../helm-store.js";

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const C = "cccccccc-0000-4000-8000-000000000003";
const D = "dddddddd-0000-4000-8000-000000000004";
const E = "eeeeeeee-0000-4000-8000-000000000005";

describe("helm store", () => {
  it("creates conversations and keeps exactly one current", () => {
    const store = createHelmStore(setupTestDb());
    expect(store.getCurrent()).toBeUndefined();
    expect(store.isHelmSession(A)).toBe(false);

    store.create(A, "2026-09-18T10:00:00.000Z");
    expect(store.isHelmSession(A)).toBe(true);
    expect(store.getCurrent()).toMatchObject({ sessionId: A, isCurrent: true, turnCount: 0 });

    store.create(B, "2026-09-18T11:00:00.000Z");
    expect(store.getCurrent()?.sessionId).toBe(B);
    expect(store.list().map((record) => [record.sessionId, record.isCurrent])).toEqual([[B, true], [A, false]]);
    expect(store.listByAge().map((record) => record.sessionId)).toEqual([A, B]);

    store.setCurrent(A);
    expect(store.list().filter((record) => record.isCurrent).map((record) => record.sessionId)).toEqual([A]);
    store.setCurrent(null);
    expect(store.getCurrent()).toBeUndefined();
  });

  it("keeps a conversation’s turn count and monotonic activity across a new store until removal", () => {
    const db = setupTestDb();
    const store = createHelmStore(db);
    store.create(A, "2026-09-18T10:00:00.000Z");
    store.recordTurn(A, "2026-09-18T10:05:00.000Z");
    store.recordTurn(A, "2026-09-18T10:06:00.000Z");
    store.touch(A, "2026-09-18T10:01:00.000Z");
    expect(store.get(A)).toMatchObject({ turnCount: 2, lastActiveAt: "2026-09-18T10:06:00.000Z" });
    store.touch(A, "2026-09-18T10:09:00.000Z");

    const reopened = createHelmStore(db);
    expect(reopened.isHelmSession(A)).toBe(true);
    expect(reopened.get(A)).toMatchObject({ isCurrent: true, turnCount: 2, lastActiveAt: "2026-09-18T10:09:00.000Z" });

    expect(store.remove(A)).toBe(true);
    expect(store.remove(A)).toBe(false);
    expect(store.isHelmSession(A)).toBe(false);
    expect(store.list()).toEqual([]);
  });

  it("merges browser pins in order without reviving unpins or reordering retries", () => {
    const db = setupTestDb();
    const desktop = createHelmStore(db);
    desktop.importPins([B, A]);
    desktop.setPin(B, "pinned");
    expect(desktop.listPins()).toEqual([B, A]);
    desktop.setPin(B, "unpinned");

    const phone = createHelmStore(db);
    phone.importPins([C, B, A]);
    expect(phone.listPins()).toEqual([A, C]);
    phone.setPin(B, "pinned");
    expect(desktop.listPins()).toEqual([B, A, C]);
    expect(desktop.isHelmSession(B)).toBe(false);
  });

  it("records once that every Helm chat was in Multiview, and lists the archived ones to return to", () => {
    const db = setupTestDb();
    const store = createHelmStore(db);
    const meta = createSessionMetaStore(db);
    store.create(B, "2026-09-18T11:00:00.000Z");
    store.importPins([C]);
    store.create(A, "2026-09-18T10:00:00.000Z");
    store.create(D, "2026-09-18T12:00:00.000Z");
    meta.setArchived(D, true);
    pinHelmChatsOnce(db);
    expect(store.listPins()).toEqual([C, A, B]);
    expect(store.listArchivedPins()).toEqual([D]);
    // A chat given the role later is not pinned by the next start.
    store.setPin(A, "unpinned");
    store.create(E);
    pinHelmChatsOnce(db);
    expect(store.listPins()).toEqual([C, B]);

    // Ordinary chats count too; one that was never pinned does not, even if told to unpin.
    meta.setArchived(C, true);
    store.setPin(E, "unpinned");
    meta.setArchived(E, true);
    expect(store.listArchivedPins().sort()).toEqual([C, D]);
    // Coming back is the caller's to pin, and leaves the history.
    meta.setArchived(C, false);
    expect(store.listPins()).toEqual([B]);
    expect(store.listArchivedPins()).toEqual([D]);
  });

  it("makes a Helm conversation a task chat without changing its pin or retiring its triggers", () => {
    const db = setupTestDb();
    const store = createHelmStore(db);
    const triggers = createTriggerStore(db);

    expect(store.release(A)).toEqual({ released: false, wasCurrent: false });

    store.create(A, "2026-09-18T10:00:00.000Z");
    store.create(B, "2026-09-18T11:00:00.000Z");
    store.create(C, "2026-09-18T12:00:00.000Z");
    // Make A newer in lastActiveAt than B so current promotion picks A.
    store.touch(A, "2026-09-18T11:30:00.000Z");

    const activeTrigger = triggers.create({
      id: "trig-promoted",
      sessionId: C,
      prompt: "Check build",
      when: { kind: "every", seconds: 600 },
      action: { kind: "chat", via: "worker" },
      nextRunAt: "2026-09-18T12:10:00.000Z",
    }, "2026-09-18T12:00:00.000Z");

    store.setPin(C, "pinned");
    expect(store.release(C)).toEqual({ released: true, wasCurrent: true });
    expect(store.isHelmSession(C)).toBe(false);
    expect(store.get(C)).toBeUndefined();
    expect(store.listPins()).toEqual([C]);
    expect(store.getCurrent()?.sessionId).toBe(A);
    expect(createHelmStore(db).isHelmSession(C)).toBe(false);

    // Existing triggers stay active and the promoted chat can still add triggers.
    expect(triggers.get(activeTrigger.id)?.status).toBe("active");
    expect(triggers.create({
      id: "trig-after-promote",
      sessionId: C,
      prompt: "Follow up",
      when: { kind: "every", seconds: 600 },
      action: { kind: "chat", via: "worker" },
      nextRunAt: "2026-09-18T12:20:00.000Z",
    }, "2026-09-18T12:05:00.000Z").status).toBe("active");

    expect(store.release(B)).toEqual({ released: true, wasCurrent: false });
    expect(store.isHelmSession(B)).toBe(false);
    expect(store.listPins()).toEqual([C]);
  });

  it("remembers a hidden chat's return only while the chat is in Multiview", () => {
    const db = setupTestDb();
    const store = createHelmStore(db);
    const meta = createSessionMetaStore(db);
    const until = "2026-09-19T10:00:00.000Z";
    expect(store.setHidden(A, until)).toBe(false);

    store.create(A);
    store.importPins([A, B, C]);
    for (const id of [A, B, C]) expect(store.setHidden(id, until)).toBe(true);
    expect(store.listPins()).toEqual([A, B, C]);

    store.setPin(B, "unpinned");
    store.setPin(B, "pinned");
    expect(store.listHidden()).toEqual({ [A]: until, [C]: until });

    // Moving to a task or restarting fresh keeps the chat hidden under its new identity.
    store.release(A);
    store.replaceSessionSlot(C, D);
    expect(store.listHidden()).toEqual({ [A]: until, [D]: until });

    // Opening a chat that came back must not undo a newer hide from another device.
    const later = "2026-09-20T10:00:00.000Z";
    store.setHidden(D, later);
    expect(store.clearReturned(D, until)).toBe(false);
    expect(store.listHidden()).toEqual({ [A]: until, [D]: later });

    meta.setArchived(A, true);
    expect(store.setHidden(D, null)).toBe(true);
    expect(store.listHidden()).toEqual({});
  });

  it("puts a new pin on top, and moves only what a swap or a move names", () => {
    const db = setupTestDb();
    const desktop = createHelmStore(db);
    const phone = createHelmStore(db);
    for (const id of [A, B, C, E]) desktop.setPin(id, "pinned");
    desktop.setPin(E, "unpinned");
    expect(phone.listPins()).toEqual([C, B, A]);

    expect(phone.swapPins(C, A)).toBe(true);
    expect(desktop.listPins()).toEqual([A, B, C]);
    desktop.setPin(D, "pinned");
    desktop.setPin(B, "pinned");
    expect(desktop.listPins()).toEqual([D, A, B, C]);
    expect(desktop.movePinToTop(B)).toBe(true);
    expect(desktop.listPins()).toEqual([B, D, A, C]);

    expect(desktop.swapPins(A, E)).toBe(false);
    expect(desktop.movePinToTop(E)).toBe(false);
    expect(desktop.listPins()).toEqual([B, D, A, C]);
  });

  it("carries the old saved arrangement into the pins, again after a rollback, and keeps unpins", () => {
    const db = setupTestDb();
    const store = createHelmStore(db);
    // What the release before this one leaves behind.
    const arrange = (...ids: string[]) => {
      db.exec("CREATE TABLE helm_order (position INTEGER PRIMARY KEY, sessionId TEXT NOT NULL UNIQUE)");
      for (const id of ids) db.prepare("INSERT INTO helm_order (sessionId) VALUES (?)").run(id);
    };
    store.importPins([A, B, C, D, E]);
    store.setPin(B, "unpinned");
    arrange(D, B, A);
    mergeHelmOrderOnce(db);
    expect(store.listPins()).toEqual([D, A, C, E]);
    mergeHelmOrderOnce(db);
    arrange();
    mergeHelmOrderOnce(db);
    expect(store.listPins()).toEqual([D, A, C, E]);
    expect(store.importPins([B])).toBe(false);
  });

  it("replaces a pinned chat or open Helm pane in its exact Multiview slot", () => {
    const db = setupTestDb();
    const store = createHelmStore(db);

    // Pinned chat replacement keeps exact position and tombstones the old id.
    store.importPins([A, B, C]);
    expect(store.replaceSessionSlot(B, D)).toEqual({ replacedPin: true, replacedHelm: false });
    expect(store.listPins()).toEqual([A, D, C]);
    expect(store.importPins([B])).toBe(false);
    expect(store.listPins()).toEqual([A, D, C]);

    // Open Helm pane replacement preserves slot order even with identical createdAt.
    const helmDb = setupTestDb();
    const helm = createHelmStore(helmDb);
    const triggers = createTriggerStore(helmDb);
    const meta = createSessionMetaStore(helmDb);
    const sameCreatedAt = "2026-09-18T10:00:00.000Z";
    const card = { section: "On you", title: "Release", details: ["Check tests"], sources: [] };
    helm.create(A, sameCreatedAt);
    helm.create(B, sameCreatedAt, card);
    helm.create(C, sameCreatedAt);
    helm.recordTurn(B, "2026-09-18T10:05:00.000Z");
    helm.setCurrent(B);
    const activeTrigger = triggers.create({
      id: "trig-helm-fresh-reset",
      sessionId: B,
      prompt: "Keep watching release",
      when: { kind: "every", seconds: 600 },
      action: { kind: "chat", via: "worker" },
      nextRunAt: "2026-09-18T10:15:00.000Z",
    }, sameCreatedAt);

    expect(helm.replaceSessionSlot(B, D, "2026-09-18T10:10:00.000Z")).toEqual({
      replacedPin: false,
      replacedHelm: true,
    });
    expect(helm.listByAge().filter((record) => record.isOpen).map((record) => record.sessionId)).toEqual([A, D, C]);
    expect(helm.getCurrent()).toMatchObject({ sessionId: D, isOpen: true, isCurrent: true, turnCount: 0, card });
    expect(helm.get(B)).toMatchObject({ sessionId: B, isOpen: false, isCurrent: false, turnCount: 1, card });
    expect(helm.isHelmSession(D)).toBe(true);
    expect(helm.isHelmSession(B)).toBe(true);
    // The replaced chat keeps its role, and a second fresh start carries it over too.
    expect(helm.replaceSessionSlot(B, E)).toEqual({ replacedPin: false, replacedHelm: true });
    expect(helm.isHelmSession(E)).toBe(true);
    expect(helm.replaceSessionSlot(D, D)).toEqual({ replacedPin: false, replacedHelm: false });

    // Real SQLite triggers and boot sweeps must keep oldSessionId's active triggers alive.
    expect(triggers.get(activeTrigger.id)?.status).toBe("active");
    expect(helm.legacyArchiveIds()).not.toContain(B);
    initializeChatTriggerRetirement(helmDb);
    expect(triggers.get(activeTrigger.id)?.status).toBe("active");

    // Archiving the superseded Helm chat later still retires its triggers.
    meta.setArchived(B, true);
    expect(triggers.get(activeTrigger.id)?.status).toBe("cancelled");
  });
});
