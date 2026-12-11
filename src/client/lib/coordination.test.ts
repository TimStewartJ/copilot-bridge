import { describe, expect, it } from "vitest";
import type { ToolArgs } from "../api";
import { describeCoordination, isCoordinationCall } from "./coordination";

function describeCall(name: string, args: ToolArgs, result: unknown) {
  const toolCall = { toolCallId: "call", name, args, result: JSON.stringify(result), success: true };
  expect(isCoordinationCall(toolCall)).toBe(true);
  return describeCoordination({ type: "tool", toolCall }, (id) => id === "worker-1" ? "Layout checks" : undefined, false);
}

describe("coordination calls", () => {
  it("keeps the typed outgoing message distinct from the delivery receipt", () => {
    const args = { sessionId: "chat-2", message: "Can we proceed?" };
    const receipt = { delivery: "queued", message: "Not yet delivered" };
    expect(describeCall("session_send", args, receipt)).toMatchObject({
      sessionId: "chat-2", direction: "to", label: "Request", question: false, content: args.message, status: "Queued",
    });
    expect(describeCall("bridge-tools-session-session_send", { ...args, kind: "result" }, receipt).label).toBe("Result");
    expect(describeCall("start_session", { prompt: "Check the route" }, { link: "bridge://session/chat-2" }))
      .toMatchObject({ sessionId: "chat-2", content: "Check the route" });
    expect(describeCall("write_agent", { agent_ids: ["worker-1", "reviewer"], message: "Check both sizes" }, {}))
      .toMatchObject({ direction: "to", name: "Layout checks, reviewer", content: "Check both sizes" });
    expect(isCoordinationCall({ toolCallId: "other", name: "other-server-session_send" })).toBe(false);
  });

  it("surfaces the open question or the claimed result instead of a stale latest reply", () => {
    const read = { link: "bridge://session/chat-2", title: "Release", latestReply: "Starting checks" };
    expect(describeCall("read_session", { task: "release", wait: true }, {
      ...read, waitingForAnswer: [{ question: "Proceed?", choices: ["Yes", "No"] }], waitingForForm: ["Choose a date"],
    })).toMatchObject({ sessionId: "chat-2", name: "Release", question: true, content: "Proceed?\nYes · No\n\nChoose a date" });
    expect(describeCall("read_session", { session: "release", wait: true }, { ...read, waited: "finished", finalReply: null }))
      .toMatchObject({ label: "Result", content: "No reply to this request." });
    expect(describeCall("read_session", { session: "release", wait: true }, { ...read, finalReply: "Ready" }))
      .toMatchObject({ label: "Result", question: false, direction: "from", content: "Ready" });
  });
});
