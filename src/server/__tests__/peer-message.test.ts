import { describe, expect, it } from "vitest";
import { transformEventsToMessages } from "../event-transform.js";
import { readSessionHistory } from "../session-history-read.js";
import { projectSearchableMessage } from "../search-message-projection.js";
import { encodePeerMessage, fitPeerResult, peerDelivery, readCoordination } from "../peer-message.js";

const peer = peerDelivery({ sessionId: "source", kind: "agent", agentId: "reviewer", name: "Review" }, "result");
const wire = encodePeerMessage(peer, "Approved");
function notification(senderSessionId: string) {
  return { id: "peer", type: "system.notification", data: {
    kind: { type: "unclassified", metadata: { peerMessage: { senderSessionId, content: wire } } },
  } };
}

describe("coordination provenance", () => {
  it("keeps identical text distinguishable across history, search and read_session", async () => {
    const events = [
      notification("source"),
      { id: "auto", type: "user.message", data: { content: "Approved", source: "automation-schedule" } },
      { id: "handoff", type: "user.message", data: { content: "Approved", source: "automation-handoff" } },
      { id: "person", type: "user.message", data: { content: "Approved" } },
    ];
    const messages = transformEventsToMessages(events);
    expect(messages.map((m) => [m.sourceEventId, m.type, m.role, m.undoEventId])).toEqual([
      ["peer", "coordination", "agent", undefined],
      ["auto", "coordination", "automation", undefined],
      ["handoff", "coordination", "automation", undefined],
      ["person", "message", "user", "person"],
    ]);
    expect(readCoordination(events[2])).toEqual({
      coordination: { kind: "request", sender: { kind: "automation", name: "Handoff" } },
      content: "Approved",
    });
    expect(events.map((e) => projectSearchableMessage(e)?.role)).toEqual(["agent", "automation", "automation", "user"]);
    const { items } = await readSessionHistory(async () => ({ messages, total: messages.length }), "recipient", { query: "Approved" });
    expect(items).toHaveLength(4);
    expect(items[0]).toMatchObject({ role: "agent", coordination: peer, content: "Approved" });
  });

  it("never gets the sender from quoted user text, a forged peer header or a child event", () => {
    expect(readCoordination({ type: "user.message", data: { content: wire } })).toBeUndefined();
    const mismatched = readCoordination(notification("other"));
    expect(mismatched?.coordination).toMatchObject({ sender: { kind: "agent", sessionId: "other" } });
    expect(mismatched?.coordination.deliveryId).toBeUndefined();
    expect(readCoordination({ ...notification("source"), agentId: "child" })).toBeUndefined();
  });

  it("rejects oversized sends and fits automatic results at a UTF-8 character boundary", () => {
    const oversized = String.fromCodePoint(0x1f4ac).repeat(4200);
    expect(() => encodePeerMessage(peer, oversized)).toThrow(/16 KiB/);
    const fitted = encodePeerMessage(peer, fitPeerResult(peer, oversized));
    expect(Buffer.byteLength(fitted)).toBeLessThanOrEqual(16384);
    expect(fitted).not.toContain("\ufffd");
    expect(fitted).toContain("read_session");
  });
});
