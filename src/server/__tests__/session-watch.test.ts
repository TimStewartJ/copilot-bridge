import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferredPromptStore, type DeferredPromptStore } from "../deferred-prompt-store.js";
import { createGlobalBus } from "../global-bus.js";
import { createSessionWatchStore, type SessionWatchStore } from "../session-watch-store.js";
import { SessionWatchService, type SessionWatchServiceDeps, type WatchedQuestion } from "../session-watch-service.js";
import { isolateStagingRuntimeState } from "../staging-seed-state.js";
import type { DatabaseSync } from "../db.js";
import { setupTestDb } from "./helpers.js";
import { directPeerId, peerDelivery } from "../peer-message.js";
import type { TransformedEntry } from "../event-transform.js";

const WATCHER = "aaaaaaaa-1111-4000-8000-000000000001";
const TARGET = "bbbbbbbb-2222-4000-8000-000000000002";
const CHILD = "cccccccc-3333-4000-8000-000000000003";
const T0 = Date.parse("2026-11-02T10:00:00.000Z");

let db: DatabaseSync;
let store: SessionWatchStore;
let outbox: DeferredPromptStore;
let clock: number;
let busy: Set<string>;
let runtimeWake: "working" | "idle" | "unknown";
let questions: WatchedQuestion[];
let messages: Array<Omit<TransformedEntry, "id">>;
let globalBus: ReturnType<typeof createGlobalBus>;
let onRead: (() => void) | undefined;
let service: SessionWatchService;

const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();
const tick = (ms = 1_000) => { clock += ms; };
const deliveriesFor = (sessionId: string) => outbox.listDeliveriesForSession(sessionId);

function build(): SessionWatchService {
  const sessionManager = {
    isSessionBusy: (sessionId: string) => busy.has(sessionId),
    getSessionContinuationState: () => ({ runningAgentCount: 0, runningCommandCount: 0, held: false }),
    getRuntimeWake: async () => runtimeWake,
    getSessionCreationState: async (sessionId: string) => (sessionId === "gone-session" ? "absent" : "present"),
    readMessagesFromDisk: async (_id: string, { limit, before = messages.length }: { limit: number; before?: number }) => {
      onRead?.();
      const first = Math.max(0, before - limit);
      return { messages: messages.slice(first, before), total: messages.length, hasMore: first > 0 };
    },
  } as unknown as SessionWatchServiceDeps["sessionManager"];
  return new SessionWatchService({
    store,
    globalBus,
    sessionManager,
    lastReplyId: () => messages.at(-1)?.sourceEventId,
    pendingQuestions: () => questions,
    sessionTitle: async () => "Example worker",
    now: () => clock,
    settleDelayMs: 0,
  });
}

/** The target ran the dispatched work and ended its turn. */
async function runTurn(reply: string, sourceEventId?: string): Promise<void> {
  busy.add(TARGET);
  globalBus.emit({ type: "session:busy", sessionId: TARGET });
  tick();
  messages.push({ type: "message", role: "assistant", content: reply, timestamp: new Date(clock).toISOString(), sourceEventId });
  busy.delete(TARGET);
  globalBus.emit({ type: "session:idle", sessionId: TARGET, assistantPreview: reply.slice(0, 40) });
  tick();
  await service.check(TARGET);
}

beforeEach(() => {
  db = setupTestDb();
  store = createSessionWatchStore(db);
  outbox = createDeferredPromptStore(db);
  clock = T0;
  busy = new Set();
  runtimeWake = "idle";
  questions = [];
  messages = [{ type: "message", role: "assistant", content: "Old answer from before.", timestamp: iso(-60_000) }];
  globalBus = createGlobalBus();
  onRead = undefined;
  service = build();
  service.start();
  return () => service.dispose();
});

describe("session watches", () => {
  it("delivers the reply of the dispatched work once, and only after that work ended", async () => {
    const arm = service.arm(WATCHER, TARGET, "session_start");
    expect(arm.ok).toBe(true);
    await service.check(TARGET);
    expect(deliveriesFor(WATCHER)).toEqual([]);

    await runTurn("Fixed the bug; tests pass.");
    await service.check(TARGET);

    const [delivery] = deliveriesFor(WATCHER);
    expect(deliveriesFor(WATCHER)).toHaveLength(1);
    expect(JSON.parse(delivery!.peerJson!)).toMatchObject({ kind: "result", deliveryId: delivery!.id, sender: { sessionId: TARGET } });
    expect(delivery?.prompt).toContain("Fixed the bug; tests pass.");
    expect(delivery?.prompt).not.toContain("Old answer from before.");
    expect(store.getLatest(WATCHER, TARGET)).toMatchObject({ status: "fired", outcome: "replied" });
  });

  it("rebuilds a joined watch from the last matching receipt, not submission order or the next task", async () => {
    const sent = ["first", "second"].map((id) => peerDelivery({ kind: "agent", sessionId: WATCHER }, "request", id));
    for (const peer of sent) {
      const arm = service.arm(WATCHER, TARGET, "session_send", { peerId: peer.deliveryId });
      outbox.beginPeerSend(TARGET, { peer, content: "Check" }, "original-runtime");
      service.finishPeer(arm, true);
    }
    await runTurn("Before either arrived");
    expect(deliveriesFor(WATCHER)).toEqual([]);
    service.dispose();
    service = build();
    service.start();
    for (const peer of sent.reverse()) {
      messages.push({ type: "coordination", coordination: peer, timestamp: iso(3000) });
      outbox.complete(directPeerId(peer.deliveryId));
    }
    messages.push(...Array.from({ length: 180 }, () => ({ type: "tool" as const })));
    messages.push({ type: "coordination", coordination: peerDelivery({ kind: "agent", sessionId: WATCHER }, "update") });
    messages.push({ type: "message", role: "assistant", content: "Matched reply" });
    messages.push({ type: "coordination", coordination: peerDelivery({ kind: "agent", sessionId: CHILD }, "request", "first") });
    questions = [{ requestId: "later", kind: "question", text: "Another task?" }];
    await service.check(TARGET);
    expect(deliveriesFor(WATCHER)).toEqual([]);
    questions = [];
    await runTurn("Different sender");
    expect(store.getLatest(WATCHER, TARGET)?.result).toMatchObject({ inReplyTo: "first", reply: "Matched reply" });
    expect(deliveriesFor(WATCHER)).toHaveLength(1);
  });

  it("reports a terminally failed queue as a Bridge notice without attributing a reply to the target", async () => {
    const peer = peerDelivery({ kind: "agent", sessionId: WATCHER }, "request");
    const arm = service.arm(WATCHER, TARGET, "session_send", { peerId: peer.deliveryId });
    const id = outbox.beginPeerSend(TARGET, { peer, content: "Check" }, "runtime");
    service.finishPeer(arm, true);
    outbox.fail(id, "Runtime unavailable");
    await service.check(TARGET);
    expect(store.getLatest(WATCHER, TARGET)?.result).toMatchObject({ deliveryUnconfirmed: true });
    expect(deliveriesFor(WATCHER)[0]?.peerJson).toBeUndefined();
  });

  it.each(["busy", "idle"])("a passive watch on a %s chat cannot shift to a later prompt during settlement", async (state) => {
    if (state === "busy") busy.add(TARGET);
    service.arm(WATCHER, TARGET, "session_watch", { acceptedNow: state === "busy", passive: true });
    runtimeWake = "working";
    if (state === "busy") {
      const followUp = service.arm(WATCHER, TARGET, "session_send", { peerId: "refused" });
      service.finishPeer(followUp, false);
    }
    await runTurn("First result", state === "busy" ? "first" : undefined);
    service.dispose();
    service = build();
    service.start();
    messages.push({ type: "message", role: "user", content: "Unrelated request", timestamp: new Date(clock).toISOString() });
    runtimeWake = "idle";
    await runTurn("Second result");
    expect(deliveriesFor(WATCHER).map((row) => row.prompt)).toEqual(["First result"]);
  });

  it("does not take an earlier run's end for a queued message's result", async () => {
    service.arm(WATCHER, TARGET, "session_send");
    busy.add(TARGET);
    tick();
    // The unrelated run that was going when the message was queued ends.
    busy.delete(TARGET);
    globalBus.emit({ type: "session:idle", sessionId: TARGET });
    await service.check(TARGET);
    expect(deliveriesFor(WATCHER)).toEqual([]);

    await runTurn("Queued work done.");
    expect(deliveriesFor(WATCHER)[0]?.prompt).toContain("Queued work done.");
  });

  it.each([
    ["the runtime will wake it for a finished agent", () => { runtimeWake = "working"; }, () => { runtimeWake = "idle"; }],
    ["a job result is queued for it", () => {
      outbox.enqueueDelivery({ id: "job-1", sessionId: TARGET, sourceId: "job-1", prompt: "Job finished." });
    }, () => { outbox.complete("job-1"); }],
    ["it sent work to another chat during this run", () => {
      service.arm(TARGET, CHILD, "session_start", { acceptedNow: true });
    }, () => { service.stop(TARGET, CHILD); }],
  ])("holds the result while %s", async (_label, block, unblock) => {
    const arm = service.arm(WATCHER, TARGET, "session_start");
    if (arm.ok) service.accepted(arm.watch.id);
    tick();
    block();
    await runTurn("Interim: waiting on more work.");
    expect(deliveriesFor(WATCHER)).toEqual([]);

    unblock();
    messages.push({ type: "message", role: "assistant", content: "Final answer.", timestamp: new Date(clock).toISOString() });
    await service.check(TARGET);
    expect(deliveriesFor(WATCHER)).toHaveLength(1);
    expect(deliveriesFor(WATCHER)[0]?.prompt).toContain("Final answer.");
  });

  it("does not fire when a new run starts while the reply is being read", async () => {
    const arm = service.arm(WATCHER, TARGET, "session_start");
    if (arm.ok) service.accepted(arm.watch.id);
    tick();
    onRead = () => { busy.add(TARGET); };
    await runTurn("First part.");
    expect(deliveriesFor(WATCHER)).toEqual([]);
    expect(store.getActive(WATCHER, TARGET)).toBeDefined();
  });

  it("keeps a finished run's pending result when the chat is watched again without a message", async () => {
    const arm = service.arm(WATCHER, TARGET, "session_start");
    if (arm.ok) service.accepted(arm.watch.id);
    tick();
    runtimeWake = "working";
    await runTurn("Done.");
    expect(service.arm(WATCHER, TARGET, "session_watch", { passive: true })).toMatchObject({ ok: true, joined: true });
    expect(store.getActive(WATCHER, TARGET)?.source).toBe("session_start");
    runtimeWake = "idle";
    await service.check(TARGET);
    expect(deliveriesFor(WATCHER)[0]?.prompt).toContain("Done.");
  });

  it("reports each question once, withdraws a stale notice, and still delivers the result", async () => {
    const arm = service.arm(WATCHER, TARGET, "session_start");
    if (arm.ok) service.accepted(arm.watch.id);
    busy.add(TARGET);
    questions = [{ requestId: "q-1", kind: "question", text: "Which branch?", choices: ["main", "dev"] }];
    await service.check(TARGET);
    await service.check(TARGET);
    const notices = deliveriesFor(WATCHER);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.prompt).toContain("Which branch?");
    expect(JSON.parse(notices[0]!.peerJson!)).toMatchObject({ kind: "question", sender: { sessionId: TARGET } });

    const claim = outbox.claimDue(notices[0]!.id, 60_000)!;
    questions = [];
    await service.check(TARGET);
    expect(outbox.get(notices[0]!.id)?.status).toBe("cancelled");
    expect(outbox.release(notices[0]!.id, claim.claimToken)).toBe(false);

    await runTurn("Used main.");
    expect(deliveriesFor(WATCHER).map((row) => row.prompt).find((prompt) => prompt.includes("Used main."))).toBeDefined();
  });

  it("hands the result to a waiting read instead of sending it, and replays it for the same call", async () => {
    service.arm(WATCHER, TARGET, "session_start", { acceptedNow: true });
    tick();
    busy.add(TARGET);
    const waiting = service.wait(WATCHER, TARGET, { timeoutMs: 60_000, toolCallId: "call-1" });
    tick();
    messages.push({ type: "message", role: "assistant", content: "Inline answer.", timestamp: new Date(clock).toISOString() });
    busy.delete(TARGET);
    globalBus.emit({ type: "session:idle", sessionId: TARGET });
    await service.check(TARGET);

    await expect(waiting).resolves.toMatchObject({ state: "settled", result: { reply: "Inline answer." } });
    expect(deliveriesFor(WATCHER)).toEqual([]);
    messages.push({ type: "message", role: "assistant", content: "Later, unrelated.", timestamp: new Date(clock).toISOString() });
    await expect(service.wait(WATCHER, TARGET, { timeoutMs: 1, toolCallId: "call-1" }))
      .resolves.toMatchObject({ state: "settled", result: { reply: "Inline answer." } });
  });

  it("lets a late wait take a result whose message is still unsent, and an aborted wait take nothing", async () => {
    service.arm(WATCHER, TARGET, "session_start", { acceptedNow: true });
    tick();
    busy.add(TARGET);
    const aborted = AbortSignal.abort();
    await expect(service.wait(WATCHER, TARGET, { timeoutMs: 60_000, toolCallId: "call-0", signal: aborted }))
      .resolves.toMatchObject({ state: "timeout" });
    busy.delete(TARGET);
    await runTurn("Sent while nobody waited.");
    const [delivery] = deliveriesFor(WATCHER);
    expect(delivery?.status).toBe("pending");

    await expect(service.wait(WATCHER, TARGET, { timeoutMs: 1, toolCallId: "call-3" }))
      .resolves.toMatchObject({ state: "settled", result: { reply: "Sent while nobody waited." } });
    expect(outbox.get(delivery!.id)?.status).toBe("completed");
  });

  it("leaves the watch open when a wait times out, so the result is still delivered", async () => {
    service.arm(WATCHER, TARGET, "session_start", { acceptedNow: true });
    busy.add(TARGET);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const waiting = service.wait(WATCHER, TARGET, { timeoutMs: 5_000, toolCallId: "call-2" });
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(waiting).resolves.toMatchObject({ state: "timeout" });
    } finally {
      vi.useRealTimers();
    }
    busy.delete(TARGET);
    await runTurn("Done after the wait.");
    expect(deliveriesFor(WATCHER)[0]?.prompt).toContain("Done after the wait.");
  });

  it("refuses a watch that would leave two chats waiting on each other", () => {
    expect(service.arm(WATCHER, TARGET, "session_start").ok).toBe(true);
    expect(service.arm(TARGET, CHILD, "session_start").ok).toBe(true);
    expect(service.arm(CHILD, WATCHER, "session_send")).toMatchObject({ ok: false, reason: "cycle" });
    expect(service.arm(WATCHER, WATCHER, "session_watch")).toMatchObject({ ok: false, reason: "self" });
  });

  it("tells the watcher when the watched chat is deleted", () => {
    service.arm(WATCHER, TARGET, "session_start", { acceptedNow: true });
    service.forgetSession(TARGET);
    expect(deliveriesFor(WATCHER)[0]?.prompt).toContain("was deleted");
    expect(store.listActiveForTarget(TARGET)).toEqual([]);
  });

  it("is cancelled in a staging copy so a preview never reports to production chats' copies", () => {
    service.arm(WATCHER, TARGET, "session_start");
    db.exec("BEGIN");
    const changed = isolateStagingRuntimeState(db);
    db.exec("COMMIT");
    expect(changed.sessionWatches).toBe(1);
    expect(store.listActive()).toEqual([]);
  });
});
