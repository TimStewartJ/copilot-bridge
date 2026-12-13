import { describe, expect, it } from "vitest";
import {
  advanceTranscriptCursor,
  createTranscriptCursor,
  getLastVisibleActivityAt,
  getUndoBoundaryEventId,
  getVisibleReasoningText,
  isVisibleMessageEvent,
  projectTranscriptEvent,
  transformEventsToMessages,
} from "../event-transform.js";
import { AgentEventOwners } from "../agent-event-ownership.js";
import { TERMINAL_TURN_EVENT_TYPES } from "../../shared/terminal-completion.js";

describe("transcript event projection", () => {
  it("keeps transcript events whole and only the envelope of the rest", () => {
    const message = { type: "assistant.message", id: "a", data: { content: "hi" } };
    expect(projectTranscriptEvent(message)).toBe(message);
    expect(projectTranscriptEvent({ type: "session.binary_asset", agentId: "x", id: "b", timestamp: "t", parentId: "p", data: { blob: "..." } }))
      .toEqual({ type: "session.binary_asset", agentId: "x", id: "b", timestamp: "t", parentId: "p" });
    expect(projectTranscriptEvent({ id: "c", data: {} })).toEqual({ id: "c" });
    for (const value of [null, 3, "text", ["data"], { type: "session.usage_checkpoint", id: "d" }]) {
      expect(projectTranscriptEvent(value)).toBe(value);
    }
  });

  it("keeps terminal turn events whole", () => {
    for (const type of TERMINAL_TURN_EVENT_TYPES) {
      const event = { type, id: type, data: { reason: "done" } };
      expect(projectTranscriptEvent(event)).toBe(event);
    }
  });

  it("keeps usage and optional route-event payloads for turn details", () => {
    for (const type of [
      "session.usage_record",
      "session.fusion_resolved",
      "assistant.fusion_phase_completed",
      "session.fusion_completed",
    ]) {
      const event = { type, id: type, data: { detail: "kept" } };
      expect(projectTranscriptEvent(event)).toBe(event);
    }
  });

  it("gives the same transcript when non-transcript payloads are dropped", () => {
    const events = [
      { type: "user.message", id: "u1", timestamp: "2026-04-10T10:00:00.000Z", data: { content: "Go" } },
      { type: "assistant.turn_start", id: "t1", data: { turnId: "turn-a" } },
      { type: "assistant.message", id: "m1", data: { content: "Working", reasoningText: "think" } },
      { type: "tool.execution_start", id: "s1", data: { toolCallId: "call-1", toolName: "task", arguments: { prompt: "sub" } } },
      { type: "permission.requested", id: "p1", data: { request: "x".repeat(1000) } },
      { type: "subagent.started", id: "sa1", data: { toolCallId: "call-1", agentName: "helper" } },
      { type: "subagent.failed", id: "sf1", data: { toolCallId: "call-1", error: "boom" } },
      { type: "assistant.message", id: "m2", data: { content: "Done" } },
      { type: "assistant.turn_end", id: "e1", data: { turnId: "turn-a" } },
      { type: "system.message", id: "sys", data: { content: "skip me" } },
      { type: "session.binary_asset", id: "asset", data: { blob: "y".repeat(1000) } },
      { type: "user.message", id: "u2", data: { content: "Next" } },
    ];
    const projected = events.map(projectTranscriptEvent);
    expect(transformEventsToMessages(projected, "s")).toEqual(transformEventsToMessages(events, "s"));
    expect(getLastVisibleActivityAt(projected, "s")).toEqual(getLastVisibleActivityAt(events, "s"));
    expect(transformEventsToMessages(events, "s").find((entry) => entry.sourceEventId === "m2")?.forkBoundaryEventId).toBe("asset");
  });
});

describe("transcript turn details", () => {
  it("shows model and metering data without route events", () => {
    const entries = transformEventsToMessages([
      { id: "user-generic", type: "user.message", timestamp: "2026-04-10T10:00:00.000Z", data: { content: "Check this" } },
      {
        id: "usage-generic",
        type: "session.usage_record",
        timestamp: "2026-04-10T10:00:10.000Z",
        data: { usage: {
          model: "model-a",
          copilotUsage: { totalNanoAiu: 1_000_000_000 },
          accounting: { usageId: "request-generic" },
        } },
      },
      {
        id: "assistant-generic",
        type: "assistant.message",
        timestamp: "2026-04-10T10:00:20.000Z",
        data: { model: "model-a", content: "Done" },
      },
      { id: "end-generic", type: "assistant.turn_end", timestamp: "2026-04-10T10:00:25.000Z", data: {} },
    ]);

    expect(entries.find((entry) => entry.sourceEventId === "assistant-generic")).toMatchObject({
      model: "model-a",
      turnDetails: {
        durationMs: 25_000,
        models: [{ model: "model-a", requests: 1, meteredRequests: 1, meteredAiCredits: 1 }],
      },
    });
    expect(entries.find((entry) => entry.sourceEventId === "assistant-generic")?.turnDetails?.phases).toBeUndefined();
  });

  it.each([undefined, "abort", "session.idle", "session.shutdown"])(
    "keeps unanswered follow-ups together unless the run ended (%s)",
    (boundary) => {
      const entries = transformEventsToMessages([
        { id: "initial", type: "user.message", timestamp: "2026-04-10T10:00:00.000Z", data: { content: "Check this" } },
        {
          id: "initial-usage", type: "session.usage_record", timestamp: "2026-04-10T10:00:05.000Z",
          data: { usage: { model: "model-a", copilotUsage: { totalNanoAiu: 1_000_000_000 } } },
        },
        ...(boundary ? [{ type: boundary, timestamp: "2026-04-10T10:00:09.000Z", data: {} }] : []),
        { id: "follow-up", type: "user.message", timestamp: "2026-04-10T10:00:10.000Z", data: { content: "Keep it short" } },
        {
          id: "follow-up-usage", type: "session.usage_record", timestamp: "2026-04-10T10:00:15.000Z",
          data: { usage: { model: "model-a", copilotUsage: { totalNanoAiu: 2_000_000_000 } } },
        },
        { id: "answer", type: "assistant.message", timestamp: "2026-04-10T10:00:20.000Z", data: { model: "model-a", content: "Done" } },
        { type: "assistant.turn_end", timestamp: "2026-04-10T10:00:25.000Z", data: {} },
        { type: "session.shutdown", timestamp: "2026-04-10T11:00:00.000Z", data: {} },
      ]);

      expect(entries.find((entry) => entry.sourceEventId === "answer")?.turnDetails).toMatchObject({
        durationMs: boundary ? 15_000 : 25_000,
        models: [{
          model: "model-a",
          requests: boundary ? 1 : 2,
          meteredAiCredits: boundary ? 2 : 3,
        }],
      });
    },
  );

  it("adds generic metering with optional route detail to the final assistant message", () => {
    const entries = transformEventsToMessages([
      { id: "user-1", type: "user.message", timestamp: "2026-04-10T10:00:00.000Z", data: { content: "Check this" } },
      {
        id: "usage-1",
        type: "session.usage_record",
        timestamp: "2026-04-10T10:00:10.000Z",
        data: { usage: {
          model: "model-a",
          modelDisplayName: "Model A",
          copilotUsage: { totalNanoAiu: 2_000_000_000 },
          accounting: { usageId: "request-1" },
        } },
      },
      {
        id: "usage-duplicate",
        type: "session.usage_record",
        timestamp: "2026-04-10T10:00:10.000Z",
        data: { usage: {
          model: "model-a",
          copilotUsage: { totalNanoAiu: 2_000_000_000 },
          accounting: { usageId: "request-1" },
        } },
      },
      {
        id: "resolved-1",
        type: "session.fusion_resolved",
        timestamp: "2026-04-10T10:00:11.000Z",
        data: { fusionId: "route-1" },
      },
      {
        id: "draft-1",
        type: "assistant.fusion_phase_completed",
        timestamp: "2026-04-10T10:00:20.000Z",
        data: {
          fusionId: "route-1", phaseId: "phase-draft", phaseKind: "primary", model: "model-a",
          status: "succeeded", content: "Draft answer", durationMs: 8_000,
        },
      },
      {
        id: "review-1",
        type: "assistant.fusion_phase_completed",
        timestamp: "2026-04-10T10:00:21.000Z",
        data: {
          fusionId: "route-1", phaseId: "phase-review", phaseKind: "judge", model: "model-b",
          status: "succeeded", verdict: "accept", content: "{\"rationale\":\"The answer is supported.\"}", durationMs: 1_000,
        },
      },
      {
        id: "route-completed",
        type: "session.fusion_completed",
        timestamp: "2026-04-10T10:00:22.000Z",
        data: { fusionId: "route-1", finalSourcePhaseId: "phase-review" },
      },
      {
        id: "assistant-final",
        type: "assistant.message",
        timestamp: "2026-04-10T10:00:30.000Z",
        data: { model: "model-b", content: "The answer is supported." },
      },
      { id: "turn-end", type: "assistant.turn_end", timestamp: "2026-04-10T10:00:35.000Z", data: {} },
    ]);

    expect(entries.find((entry) => entry.sourceEventId === "assistant-final")).toMatchObject({
      model: "model-b",
      turnDetails: {
        sourceMessageId: "assistant-final",
        durationMs: 35_000,
        finalModel: "model-b",
        models: [
          { model: "model-a", displayName: "Model A", requests: 1, meteredRequests: 1, meteredAiCredits: 2 },
          { model: "model-b", requests: 0, meteredRequests: 0, meteredAiCredits: 0 },
        ],
        phases: [
          { model: "model-a", label: "Draft", replacedAnswer: "Draft answer", final: false },
          { model: "model-b", label: "Review", outcome: "accept", note: "The answer is supported.", final: true },
        ],
      },
    });
  });
});

describe("event-transform visible activity", () => {
  it("ignores hidden lifecycle events after the last visible message", () => {
    const lastVisibleActivityAt = getLastVisibleActivityAt([
      { type: "assistant.message", timestamp: "2026-04-10T10:00:00.000Z", data: { content: "Done" } },
      { type: "assistant.turn_end", timestamp: "2026-04-10T10:00:01.000Z", data: {} },
      { type: "session.shutdown", timestamp: "2026-04-10T10:00:02.000Z", data: {} },
    ]);

    expect(lastVisibleActivityAt).toBe("2026-04-10T10:00:00.000Z");
  });

  it("ignores report_intent while still treating real tool starts as visible activity", () => {
    const lastVisibleActivityAt = getLastVisibleActivityAt([
      {
        type: "tool.execution_start",
        timestamp: "2026-04-10T10:00:00.000Z",
        data: { toolCallId: "tool-1", toolName: "report_intent" },
      },
      {
        type: "tool.execution_start",
        timestamp: "2026-04-10T10:00:03.000Z",
        data: { toolCallId: "tool-2", toolName: "bash" },
      },
      { type: "tool.execution_complete", timestamp: "2026-04-10T10:00:04.000Z", data: { toolCallId: "tool-2" } },
    ]);

    expect(lastVisibleActivityAt).toBe("2026-04-10T10:00:04.000Z");
  });

  it("advances visible activity to the terminal timestamp when a visible tool is interrupted", () => {
    const lastVisibleActivityAt = getLastVisibleActivityAt([
      {
        type: "tool.execution_start",
        timestamp: "2026-04-10T10:00:00.000Z",
        data: { toolCallId: "tool-2", toolName: "bash" },
      },
      {
        type: "abort",
        timestamp: "2026-04-10T10:00:02.000Z",
        data: { reason: "user cancelled" },
      },
    ]);

    expect(lastVisibleActivityAt).toBe("2026-04-10T10:00:02.000Z");
  });

  it("shows only the cross-session rename and keeps its completion as the last activity", () => {
    const rename = (toolCallId: string, second: number, target?: string) => {
      const at = (offset: number) => `2026-04-10T10:00:${String(second + offset).padStart(2, "0")}.000Z`;
      return [
        { id: `start-${toolCallId}`, type: "tool.execution_start", timestamp: at(0), data: {
          toolCallId, toolName: "session_rename", ...(target === undefined ? {} : { arguments: { sessionId: target, title: "Renamed" } }),
        } },
        { type: "tool.execution_complete", timestamp: at(1), data: { toolCallId, success: true, result: { content: "ok" } } },
      ];
    };
    const events = [
      ...rename("other", 0, "session-2"),
      ...rename("implicit", 2),
      ...rename("blank", 4, "  "),
      ...rename("exact", 6, "session-1"),
      ...rename("trimmed", 8, "session-1   "),
    ];

    expect(transformEventsToMessages(events, "session-1")).toMatchObject([{
      type: "tool", sourceEventId: "start-other", toolCall: {
        toolCallId: "other", name: "session_rename", args: { sessionId: "session-2", title: "Renamed" },
        success: true, completedAt: "2026-04-10T10:00:01.000Z",
      },
    }]);
    expect(getLastVisibleActivityAt(events, "session-1")).toBe("2026-04-10T10:00:01.000Z");
  });

  it("ignores quiet interval defer turns for visible activity while keeping transcript entries", () => {
    const events = [
      {
        type: "user.message",
        timestamp: "2026-04-10T10:00:00.000Z",
        data: {
          content: [
            "<defer>",
            "deferId: interval_123",
            "kind: interval",
            "attentionMode: quiet",
            "</defer>",
            "",
            "User prompt:",
            "Poll deployment",
          ].join("\n"),
        },
      },
      { type: "assistant.message", timestamp: "2026-04-10T10:00:10.000Z", data: { content: "No change yet." } },
      { type: "session.idle", timestamp: "2026-04-10T10:00:11.000Z", data: {} },
      { type: "user.message", timestamp: "2026-04-10T10:05:00.000Z", data: { content: "What changed?" } },
      { type: "assistant.message", timestamp: "2026-04-10T10:05:05.000Z", data: { content: "Here is the update." } },
    ];

    expect(getLastVisibleActivityAt(events, "session-1")).toBe("2026-04-10T10:05:05.000Z");
    expect(transformEventsToMessages(events, "session-1").map((entry) => entry.content)).toEqual([
      expect.stringContaining("attentionMode: quiet"),
      "No change yet.",
      "What changed?",
      "Here is the update.",
    ]);
  });

  it("keeps SDK-sourced user messages inside the quiet defer activity window", () => {
    const lastVisibleActivityAt = getLastVisibleActivityAt([
      {
        type: "user.message",
        timestamp: "2026-04-10T10:00:00.000Z",
        data: {
          content: [
            "<defer>",
            "deferId: interval_123",
            "kind: interval",
            "attentionMode: quiet",
            "</defer>",
          ].join("\n"),
        },
      },
      {
        type: "user.message",
        timestamp: "2026-04-10T10:00:01.000Z",
        data: { content: "<skill-context name=\"browser\">", source: "skill-browser" },
      },
      {
        type: "user.message",
        timestamp: "2026-04-10T10:00:02.000Z",
        data: { content: "runtime context", source: "system" },
      },
      { type: "assistant.message", timestamp: "2026-04-10T10:00:03.000Z", data: { content: "No change yet." } },
      { type: "session.idle", timestamp: "2026-04-10T10:00:04.000Z", data: {} },
    ], "session-1");

    expect(lastVisibleActivityAt).toBeUndefined();
  });

  it("resumes normal visible activity at the next user turn if a quiet defer turn has no terminal event", () => {
    const lastVisibleActivityAt = getLastVisibleActivityAt([
      {
        type: "user.message",
        timestamp: "2026-04-10T10:00:00.000Z",
        data: {
          content: [
            "<defer>",
            "deferId: interval_123",
            "kind: interval",
            "attentionMode: quiet",
            "</defer>",
            "",
            "User prompt:",
            "Poll deployment",
          ].join("\n"),
        },
      },
      { type: "assistant.message", timestamp: "2026-04-10T10:00:10.000Z", data: { content: "No change yet." } },
      { type: "user.message", timestamp: "2026-04-10T10:03:00.000Z", data: { content: "Unrelated question" } },
      { type: "assistant.message", timestamp: "2026-04-10T10:03:05.000Z", data: { content: "Unrelated answer" } },
    ], "session-1");

    expect(lastVisibleActivityAt).toBe("2026-04-10T10:03:05.000Z");
  });

  it("treats terminal completion summaries as visible transcript activity", () => {
    const events = [
      { type: "user.message", timestamp: "2026-04-10T10:00:00.000Z", data: { content: "Finish this" } },
      { type: "assistant.turn_start", timestamp: "2026-04-10T10:00:01.000Z", data: {} },
      {
        type: "session.task_complete",
        timestamp: "2026-04-10T10:00:05.000Z",
        data: { summary: "Implemented and verified the fix." },
      },
    ];

    expect(getLastVisibleActivityAt(events, "session-1")).toBe("2026-04-10T10:00:05.000Z");
    expect(transformEventsToMessages(events, "session-1")).toMatchObject([
      { type: "message", role: "user", content: "Finish this" },
      {
        type: "completion",
        content: "Implemented and verified the fix.",
        completion: {
          title: "Task complete",
          status: "success",
          sourceEventType: "session.task_complete",
        },
        turnId: "turn-1",
      },
    ]);
  });
});

describe("event-transform stable identity", () => {
  it("keeps persisted message and tool identities under their own instances of a reused provider turn", () => {
    const entries = transformEventsToMessages([
      {
        id: "turn-start-first",
        type: "assistant.turn_start",
        data: { turnId: "0" },
      },
      {
        id: "tool-first-event",
        type: "tool.execution_start",
        data: { toolCallId: "tool-first", toolName: "bash" },
      },
      { id: "assistant-event", type: "assistant.message", data: { content: "Hello" } },
      {
        id: "terminal-first",
        type: "session.idle",
        data: {},
      },
      {
        id: "turn-start-resumed",
        type: "assistant.turn_start",
        data: { turnId: "0" },
      },
      {
        id: "tool-resumed-event",
        type: "tool.execution_start",
        data: { toolCallId: "tool-resumed", toolName: "view" },
      },
    ]);

    expect(entries).toMatchObject([
      {
        type: "tool",
        turnId: "0",
        turnInstanceId: "turn-start-first",
        toolCall: { toolCallId: "tool-first" },
      },
      { type: "message", content: "Hello", sourceEventId: "assistant-event", turnId: "0", turnInstanceId: "turn-start-first" },
      {
        type: "tool",
        turnId: "0",
        turnInstanceId: "turn-start-resumed",
        toolCall: { toolCallId: "tool-resumed" },
      },
    ]);
  });
});

describe("event-transform skill injection", () => {
  it("keeps tagged and preloaded skills distinct from the surrounding messages", () => {
    const events = [
      { id: "prompt", type: "user.message", timestamp: "2026-04-10T10:00:00.000Z", data: { content: "Read the PDF in the browser" } },
      { id: "tagged", type: "user.message", timestamp: "2026-04-10T10:00:01.000Z", data: { content: '<skill-context name="browser">Tools</skill-context>', source: "skill-web" } },
      { type: "user.message", timestamp: "2026-04-10T10:00:02.000Z", data: { content: "Preloaded skill body", source: "skill-pdf" } },
      { id: "reply", type: "assistant.message", timestamp: "2026-04-10T10:00:03.000Z", data: { content: "On it." } },
    ];

    expect(getLastVisibleActivityAt(events.slice(0, 2), "session-1")).toBe("2026-04-10T10:00:01.000Z");
    const entries = transformEventsToMessages(events, "session-1");
    expect(entries).toMatchObject([
      { type: "message", role: "user", sourceEventId: "prompt", content: "Read the PDF in the browser" },
      { type: "skill", sourceEventId: "tagged", skill: { id: "skill-web", label: "browser" }, content: expect.stringContaining('<skill-context name="browser">'), timestamp: "2026-04-10T10:00:01.000Z" },
      { type: "skill", skill: { id: "skill-pdf", label: "pdf" }, content: "Preloaded skill body" },
      { type: "message", role: "assistant", sourceEventId: "reply", content: "On it." },
    ]);
    expect(entries[1]).not.toHaveProperty("role");
    expect(entries[2]).not.toHaveProperty("role");
    expect(entries[2]).not.toHaveProperty("sourceEventId");
  });
});

// Runtime `source: "system"` user messages (e.g. system_reminder) must never show as the user's.
describe("event-transform agent-injected system messages", () => {
  const REMINDER = "<system_reminder>\nIMPORTANT: The tools listed below are deferred"
    + " — their full definitions are NOT loaded.\n</system_reminder>";

  it("shows a human quoting the reminder but neither publishes nor counts the runtime copy", () => {
    const question = `Why do I see this? ${REMINDER}`;
    const privateNote = "Runtime-only copy for deferred tools";
    const events = [
      { id: "question", type: "user.message", timestamp: "2026-04-10T10:00:00.000Z", data: { content: question } },
      { id: "reply", type: "assistant.message", timestamp: "2026-04-10T10:00:02.000Z", data: { content: "It is runtime context." } },
      { id: "internal", type: "user.message", timestamp: "2026-04-10T10:05:00.000Z", data: { content: `${REMINDER} ${privateNote}`, source: "system" } },
    ];

    const entries = transformEventsToMessages(events, "session-1");
    expect(entries).toMatchObject([
      { type: "message", role: "user", sourceEventId: "question", content: question },
      { type: "message", role: "assistant", sourceEventId: "reply", content: "It is runtime context." },
    ]);
    const [{ content: _quotedByUser, ...questionEnvelope }, ...rest] = entries;
    expect(JSON.stringify([questionEnvelope, ...rest])).not.toContain("system_reminder");
    expect(JSON.stringify(entries)).not.toContain(privateNote);
    expect(getLastVisibleActivityAt(events, "session-1")).toBe("2026-04-10T10:00:02.000Z");
  });

  it("hides the pre-1.0.74 shape that kept the reminder in transformedContent", () => {
    const entries = transformEventsToMessages([
      {
        type: "user.message",
        timestamp: "2026-04-10T10:00:00.000Z",
        data: { content: "", transformedContent: REMINDER, source: "system" },
      },
    ], "session-1");

    expect(entries).toEqual([]);
  });
});

describe("event-transform fork boundaries", () => {
  it("marks only the final reply of a completed turn with a following non-system event", () => {
    const entries = transformEventsToMessages([
      { id: "u1", type: "user.message", data: { content: "First" } },
      { id: "interim", type: "assistant.message", data: { content: "Checking" } },
      { id: "final", type: "assistant.message", data: { content: "Answer one" } },
      { id: "child", type: "user.message", agentId: "agent-1", data: { content: "Inspect the repository", source: "agent-parent-session", parentAgentTaskId: "task-1" } },
      { id: "e1", type: "assistant.turn_end", data: {} },
      { id: "system", type: "system.message", data: { content: "Repeated instructions" } },
      { id: "u2", type: "user.message", data: { content: "Second" } },
      { id: "last", type: "assistant.message", data: { content: "Answer two" } },
      { id: "e2", type: "assistant.turn_end", data: {} },
    ]);

    expect(entries.filter((entry) => entry.role === "assistant").map((entry) => [entry.sourceEventId, entry.forkBoundaryEventId])).toEqual([
      ["interim", undefined], ["final", "u2"], ["last", undefined],
    ]);
  });

  it("omits fork boundaries for in-flight assistant turns", () => {
    const entries = transformEventsToMessages([
      { id: "user-1", type: "user.message", timestamp: "2026-04-10T10:00:00.000Z", data: { content: "First" } },
      { id: "assistant-1", type: "assistant.message", timestamp: "2026-04-10T10:00:01.000Z", data: { content: "Partial answer" } },
      { id: "user-2", type: "user.message", timestamp: "2026-04-10T10:01:00.000Z", data: { content: "Second" } },
    ]);

    const assistant = entries.find((entry) => entry.role === "assistant");
    expect(assistant?.forkBoundaryEventId).toBeUndefined();
  });

  it("does not scan across failed turns when computing fork boundaries", () => {
    const entries = transformEventsToMessages([
      { id: "user-1", type: "user.message", timestamp: "2026-04-10T10:00:00.000Z", data: { content: "First" } },
      { id: "assistant-1", type: "assistant.message", timestamp: "2026-04-10T10:00:01.000Z", data: { content: "Failed answer" } },
      { id: "error-1", type: "session.error", timestamp: "2026-04-10T10:00:02.000Z", data: { message: "boom" } },
      { id: "user-2", type: "user.message", timestamp: "2026-04-10T10:01:00.000Z", data: { content: "Second" } },
      { id: "assistant-2", type: "assistant.message", timestamp: "2026-04-10T10:01:01.000Z", data: { content: "Answer two" } },
      { id: "turn-end-2", type: "assistant.turn_end", timestamp: "2026-04-10T10:01:02.000Z", data: {} },
      { id: "user-3", type: "user.message", timestamp: "2026-04-10T10:02:00.000Z", data: { content: "Third" } },
    ]);

    const firstAssistant = entries.find((entry) => entry.role === "assistant" && entry.content === "Failed answer");
    const secondAssistant = entries.find((entry) => entry.role === "assistant" && entry.content === "Answer two");
    expect(firstAssistant?.forkBoundaryEventId).toBeUndefined();
    expect(secondAssistant?.forkBoundaryEventId).toBe("user-3");
  });
});

describe("event-transform undo boundaries", () => {
  it("keeps the human undo anchor across skill and agent records until the next prompt", () => {
    const entries = transformEventsToMessages([
      { id: "user-1", type: "user.message", timestamp: "2026-04-10T10:00:00.000Z", data: { content: "First" } },
      {
        id: "skill-browser",
        type: "user.message",
        timestamp: "2026-04-10T10:00:01.000Z",
        data: { content: "<skill-context name=\"browser\">", source: "skill-browser" },
      },
      { id: "assistant-1", type: "assistant.message", timestamp: "2026-04-10T10:00:02.000Z", data: { content: "Answer one" } },
      { id: "child", type: "user.message", agentId: "agent-1", data: { content: "Inspect the repository", source: "agent-parent-session", parentAgentTaskId: "task-1" } },
      { id: "assistant-2", type: "assistant.message", timestamp: "2026-04-10T10:00:03.000Z", data: { content: "Still turn one" } },
      { id: "user-2", type: "user.message", timestamp: "2026-04-10T10:01:00.000Z", data: { content: "Second" } },
      { id: "assistant-3", type: "assistant.message", timestamp: "2026-04-10T10:01:01.000Z", data: { content: "Answer two" } },
    ]);

    expect(entries.filter((entry) => entry.type === "message").map((entry) => ({
      content: entry.content,
      undoEventId: entry.undoEventId,
    }))).toEqual([
      { content: "First", undoEventId: "user-1" },
      { content: "Answer one", undoEventId: "user-1" },
      { content: "Still turn one", undoEventId: "user-1" },
      { content: "Second", undoEventId: "user-2" },
      { content: "Answer two", undoEventId: "user-2" },
    ]);
  });

  it("omits undo actions when the visible user event has no stable raw id", () => {
    const entries = transformEventsToMessages([
      { type: "user.message", data: { content: "No id" } },
      { id: "assistant-1", type: "assistant.message", data: { content: "Answer" } },
    ]);

    expect(entries.filter((entry) => entry.type === "message").map((entry) => entry.undoEventId))
      .toEqual([undefined, undefined]);
  });
});

describe("event-transform tool results", () => {
  it("hides terminal completion tool rows and uses the terminal summary entry instead", () => {
    const entries = transformEventsToMessages([
      {
        type: "tool.execution_start",
        timestamp: "2026-04-10T10:00:00.000Z",
        data: { toolCallId: "tool-1", toolName: "task_complete", arguments: { summary: "Done" } },
      },
      {
        type: "tool.execution_complete",
        timestamp: "2026-04-10T10:00:01.000Z",
        data: { toolCallId: "tool-1", success: true, result: { content: "Done" } },
      },
      {
        type: "session.task_complete",
        timestamp: "2026-04-10T10:00:02.000Z",
        data: { summary: "Done" },
      },
    ]);

    expect(entries).toMatchObject([
      {
        type: "completion",
        content: "Done",
        completion: { sourceEventType: "session.task_complete" },
      },
    ]);
  });

  it("ignores failed and child completions without consuming the root turn or marking activity", () => {
    const events = [
      { type: "assistant.turn_start", data: { turnId: "root" } },
      { type: "tool.execution_start", data: { toolCallId: "failed", toolName: "task_complete", arguments: { summary: "Invalid" } } },
      { type: "tool.execution_complete", data: { toolCallId: "failed", success: false } },
      { type: "tool.execution_start", data: { parentToolCallId: "launch", toolCallId: "child", toolName: "task_complete", arguments: { summary: "Child" } } },
      { type: "tool.execution_complete", data: { toolCallId: "child", success: true } },
      { type: "session.task_complete", agentId: "agent-1", timestamp: "2026-04-10T10:00:01.000Z", data: { summary: "Child", success: true } },
      { type: "assistant.turn_end", timestamp: "2026-04-10T10:00:02.000Z", data: {} },
    ];
    expect(transformEventsToMessages(events)).toEqual([]);
    expect(getLastVisibleActivityAt(events)).toBeUndefined();
    const pendingRoot = { type: "tool.execution_start", data: { toolCallId: "valid", toolName: "task_complete", arguments: { summary: "Root" } } };
    for (const data of [{ success: false }, { outcome: "continue", summary: "Rejected" }, { outcome: "blocked" }]) {
      expect(transformEventsToMessages([pendingRoot, { type: "session.task_complete", data }, events.at(-1)])).toEqual([]);
    }
    expect(transformEventsToMessages([pendingRoot, { type: "session.task_complete", data: { outcome: "blocked", summary: "Account unavailable" } }]))
      .toMatchObject([{ type: "completion", content: "Account unavailable", completion: { status: "error" } }]);
    expect(transformEventsToMessages([...events.slice(0, 2), pendingRoot, ...events.slice(2)])).toMatchObject([
      { type: "completion", turnId: "root", content: "Root", timestamp: "2026-04-10T10:00:02.000Z" },
    ]);
  });

  it("flushes a pending terminal completion when the turn aborts, shuts down, or errors", () => {
    // abort before a completion event: uses the abort timestamp
    const abortEntries = transformEventsToMessages([
      { type: "assistant.turn_start", timestamp: "2026-04-10T10:00:00.000Z", data: {} },
      {
        type: "tool.execution_start",
        timestamp: "2026-04-10T10:00:01.000Z",
        data: { toolCallId: "tool-1", toolName: "task_complete", arguments: { summary: "Stopped after wrapping up" } },
      },
      {
        type: "tool.execution_complete",
        timestamp: "2026-04-10T10:00:02.000Z",
        data: { toolCallId: "tool-1", success: true, result: { content: "ok" } },
      },
      { type: "abort", timestamp: "2026-04-10T10:00:03.000Z", data: { reason: "user cancelled" } },
    ]);

    expect(abortEntries, "abort").toMatchObject([{
      type: "completion",
      content: "Stopped after wrapping up",
      timestamp: "2026-04-10T10:00:03.000Z",
      turnId: "turn-1",
      completion: { sourceEventType: "tool.execution_complete" },
    }]);

    // shutdown and error terminals
    for (const terminal of ["session.shutdown", "session.error"]) {
      const entries = transformEventsToMessages([
        {
          type: "tool.execution_start",
          timestamp: "2026-04-10T10:00:00.000Z",
          data: { toolCallId: "tool-1", toolName: "task_complete", arguments: { summary: "Final summary" } },
        },
        {
          type: "tool.execution_complete",
          timestamp: "2026-04-10T10:00:01.000Z",
          data: { toolCallId: "tool-1", success: true, result: { content: "ok" } },
        },
        { type: terminal, timestamp: "2026-04-10T10:00:02.000Z", data: {} },
      ]);

      expect(entries, terminal).toMatchObject([{
        type: "completion",
        content: "Final summary",
        completion: { sourceEventType: "tool.execution_complete" },
      }]);
    }
  });

  it("matches interleaved tool completions to their calls and selects the right result text", () => {
    const entries = transformEventsToMessages([
      { type: "tool.execution_start", data: { toolCallId: "diff", toolName: "bash", arguments: { command: "git diff" } } },
      { type: "tool.execution_start", data: { toolCallId: "snapshot", toolName: "browser_fetch", arguments: { url: "https://example.com" } } },
      { type: "tool.execution_complete", data: { toolCallId: "snapshot", success: false, error: { message: "Snapshot failed" }, result: { content: "stale page" } } },
      { type: "tool.execution_complete", data: { toolCallId: "diff", success: true, result: { content: "short summary", detailedContent: "full diff output" } } },
    ]);
    expect(entries).toMatchObject([
      { type: "tool", toolCall: { toolCallId: "diff", name: "bash", result: "full diff output", success: true } },
      { type: "tool", toolCall: { toolCallId: "snapshot", name: "browser_fetch", result: "Snapshot failed", success: false } },
    ]);
  });

  it("nests sub-agent instructions instead of rendering them as human messages", () => {
    const initialPrompt = "Inspect the scheduler recovery tests.";
    const followUp = "Also verify the Windows path.";
    const initialInstructionEvent = {
      id: "agent-prompt-1",
      type: "user.message",
      agentId: "agent-instance-1",
      timestamp: "2026-04-10T10:00:04.000Z",
      data: {
        content: "Inspect the scheduler\nrecovery tests.",
        source: "agent-parent-session",
        parentAgentTaskId: "task-1",
      },
    };
    const entries = transformEventsToMessages([
      {
        id: "user-1",
        type: "user.message",
        timestamp: "2026-04-10T10:00:00.000Z",
        data: { content: "Please investigate the flaky test." },
      },
      {
        type: "tool.execution_start",
        timestamp: "2026-04-10T10:00:01.000Z",
        data: {
          toolCallId: "agent-tool",
          toolName: "task",
          arguments: {
            description: "Investigate scheduler race",
            prompt: initialPrompt,
            mode: "background",
          },
        },
      },
      {
        type: "subagent.started",
        agentId: "agent-instance-1",
        timestamp: "2026-04-10T10:00:02.000Z",
        data: {
          toolCallId: "agent-tool",
          agentName: "explore",
          agentDisplayName: "Explore agent",
        },
      },
      {
        type: "tool.execution_complete",
        timestamp: "2026-04-10T10:00:03.000Z",
        data: {
          toolCallId: "agent-tool",
          success: true,
          result: { content: "Agent started in background" },
        },
      },
      initialInstructionEvent,
      {
        type: "tool.execution_start",
        timestamp: "2026-04-10T10:00:05.000Z",
        data: {
          toolCallId: "child-tool",
          toolName: "rg",
          parentToolCallId: "agent-tool",
          arguments: { pattern: "scheduler" },
        },
      },
      {
        type: "user.message",
        timestamp: "2026-04-10T10:00:06.000Z",
        data: {
          content: followUp,
          source: "agent-parent-session",
          parentAgentTaskId: "task-1",
        },
      },
      {
        type: "assistant.message",
        agentId: "agent-instance-1",
        timestamp: "2026-04-10T10:00:07.000Z",
        data: { parentToolCallId: "agent-tool", content: "The race is in the restart-state read." },
      },
    ]);

    expect(entries.filter((entry) => entry.type === "message")).toMatchObject([
      { role: "user", content: "Please investigate the flaky test." },
    ]);
    expect(entries.find((entry) => entry.type === "tool" && entry.toolCall?.toolCallId === "agent-tool"))
      .toMatchObject({
        toolCall: {
          name: "🤖 Explore agent",
          result: "The race is in the restart-state read.",
          agentInstructions: [
            { kind: "task", content: initialPrompt },
            { kind: "follow_up", content: followUp },
          ],
        },
      });
    expect(isVisibleMessageEvent(initialInstructionEvent)).toBe(false);
    expect(getUndoBoundaryEventId(initialInstructionEvent)).toBeUndefined();
  });

  it("keeps the latest progress text for incomplete tools", () => {
    const entries = transformEventsToMessages([
      {
        type: "tool.execution_start",
        timestamp: "2026-04-10T10:00:00.000Z",
        data: { toolCallId: "tool-2", toolName: "bash", arguments: { command: "npm test" } },
      },
      {
        type: "tool.execution_progress",
        timestamp: "2026-04-10T10:00:01.000Z",
        data: { toolCallId: "tool-2", progressMessage: "Running tests..." },
      },
      {
        type: "tool.execution_partial_result",
        timestamp: "2026-04-10T10:00:02.000Z",
        data: { toolCallId: "tool-2", partialOutput: "12 tests passed" },
      },
    ]);

    expect(entries).toMatchObject([
      {
        type: "tool",
        toolCall: {
          toolCallId: "tool-2",
          name: "bash",
          progressText: "12 tests passed",
        },
      },
    ]);
  });

  it("marks open tools as failed when the turn terminates (shutdown, session.error, abort)", () => {
    for (const { label, terminalEvent } of [
      { label: "shutdown", terminalEvent: { type: "session.shutdown", timestamp: "2026-04-10T10:00:02.000Z", data: { shutdownType: "graceful" } } },
      { label: "session.error", terminalEvent: { type: "session.error", timestamp: "2026-04-10T10:00:02.000Z", data: { message: "runtime failed" } } },
      { label: "abort", terminalEvent: { type: "abort", timestamp: "2026-04-10T10:00:02.000Z", data: { reason: "user cancelled" } } },
    ]) {
      const toolCallId = `tool-${label}`;
      const entries = transformEventsToMessages([
        { type: "tool.execution_start", timestamp: "2026-04-10T10:00:00.000Z", data: { toolCallId, toolName: "bash", arguments: { command: "npm test" } } },
        { type: "tool.execution_progress", timestamp: "2026-04-10T10:00:01.000Z", data: { toolCallId, progressMessage: "Running tests..." } },
        terminalEvent,
      ]);

      expect(entries, label).toMatchObject([{
        type: "tool",
        toolCall: {
          toolCallId,
          name: "bash",
          progressText: "Running tests...",
          success: false,
          completedAt: "2026-04-10T10:00:02.000Z",
        },
      }]);
    }
  });

  it("keeps subagent session.error scoped to the agent tool", () => {
    const entries = transformEventsToMessages([
      {
        type: "assistant.turn_start",
        timestamp: "2026-07-24T17:54:20.000Z",
        data: { turnId: "35" },
      },
      {
        type: "tool.execution_start",
        timestamp: "2026-07-24T17:54:28.000Z",
        data: {
          toolCallId: "agent-call-1",
          toolName: "task",
          arguments: { mode: "sync", agent_type: "code-review" },
        },
      },
      {
        type: "subagent.started",
        agentId: "subagent-instance-9",
        timestamp: "2026-07-24T17:54:28.100Z",
        data: {
          toolCallId: "agent-call-1",
          agentName: "code-review",
          agentDisplayName: "Code Review Agent",
        },
      },
      {
        type: "session.error",
        agentId: "subagent-instance-9",
        timestamp: "2026-07-24T17:59:30.000Z",
        data: {
          errorType: "query",
          message: "CAPIError: flagged child request",
        },
      },
      {
        type: "subagent.completed",
        agentId: "subagent-instance-9",
        timestamp: "2026-07-24T17:59:30.010Z",
        data: { toolCallId: "agent-call-1" },
      },
      {
        type: "tool.execution_complete",
        timestamp: "2026-07-24T17:59:30.020Z",
        data: { toolCallId: "agent-call-1", success: true, result: "" },
      },
      {
        type: "assistant.message",
        timestamp: "2026-07-24T17:59:31.000Z",
        data: { content: "Parent continued." },
      },
    ]);

    expect(entries).toMatchObject([
      {
        type: "tool",
        toolCall: {
          toolCallId: "agent-call-1",
          name: "🤖 Code Review Agent",
          result: "CAPIError: flagged child request",
          success: false,
        },
      },
      {
        type: "message",
        role: "assistant",
        content: "Parent continued.",
      },
    ]);
  });
});

describe("event-transform turn grouping", () => {
  it("assigns one turn id to assistant and tool entries even when assistant text interleaves", () => {
    const entries = transformEventsToMessages([
      {
        type: "user.message",
        timestamp: "2026-04-10T10:00:00.000Z",
        data: { content: "Check the repo" },
      },
      { type: "assistant.turn_start", timestamp: "2026-04-10T10:00:01.000Z", data: {} },
      {
        type: "assistant.message",
        timestamp: "2026-04-10T10:00:02.000Z",
        data: { content: "I'll inspect it." },
      },
      {
        type: "tool.execution_start",
        timestamp: "2026-04-10T10:00:03.000Z",
        data: { toolCallId: "tool-1", toolName: "bash", arguments: { command: "git status" } },
      },
      {
        type: "assistant.message",
        timestamp: "2026-04-10T10:00:04.000Z",
        data: { content: "Still checking." },
      },
      {
        type: "tool.execution_complete",
        timestamp: "2026-04-10T10:00:05.000Z",
        data: { toolCallId: "tool-1", success: true, result: { content: "clean" } },
      },
      {
        type: "tool.execution_start",
        timestamp: "2026-04-10T10:00:06.000Z",
        data: { toolCallId: "tool-2", toolName: "view", arguments: { path: "src/server/event-transform.ts" } },
      },
      {
        type: "tool.execution_complete",
        timestamp: "2026-04-10T10:00:07.000Z",
        data: { toolCallId: "tool-2", success: true, result: { content: "source" } },
      },
      { type: "session.idle", timestamp: "2026-04-10T10:00:08.000Z", data: {} },
      {
        type: "tool.execution_start",
        timestamp: "2026-04-10T10:00:09.000Z",
        data: { toolCallId: "orphan-tool", toolName: "bash", arguments: { command: "echo late" } },
      },
      { type: "assistant.turn_start", timestamp: "2026-04-10T10:00:10.000Z", data: {} },
      {
        type: "tool.execution_start",
        timestamp: "2026-04-10T10:00:11.000Z",
        data: { toolCallId: "tool-3", toolName: "bash", arguments: { command: "echo next" } },
      },
    ]);

    expect(entries[0]).not.toHaveProperty("turnId");
    expect(entries.slice(1, 5)).toMatchObject([
      { type: "message", role: "assistant", content: "I'll inspect it.", turnId: "turn-1" },
      { type: "tool", turnId: "turn-1", toolCall: { toolCallId: "tool-1" } },
      { type: "message", role: "assistant", content: "Still checking.", turnId: "turn-1" },
      { type: "tool", turnId: "turn-1", toolCall: { toolCallId: "tool-2" } },
    ]);
    expect(entries[5]).toMatchObject({ type: "tool", toolCall: { toolCallId: "orphan-tool" } });
    expect(entries[5]).not.toHaveProperty("turnId");
    expect(entries[6]).toMatchObject({ type: "tool", turnId: "turn-2", toolCall: { toolCallId: "tool-3" } });
  });

  it.each([
    { label: "parent tool call (older runtime)", subagentId: {}, stamp: { data: { parentToolCallId: "agent-tool", content: "Agent summary" } } },
    { label: "agent id only (newer runtime)", subagentId: { agentId: "agent-1" }, stamp: { agentId: "agent-1", data: { content: "Agent summary" } } },
  ])("keeps a sub-agent reply stamped with its $label out of the main transcript", ({ subagentId, stamp }) => {
    const entries = transformEventsToMessages([
      { type: "assistant.turn_start", timestamp: "2026-04-10T10:00:00.000Z", data: {} },
      {
        type: "tool.execution_start",
        timestamp: "2026-04-10T10:00:01.000Z",
        data: { toolCallId: "agent-tool", toolName: "task", arguments: { prompt: "Investigate" } },
      },
      {
        type: "subagent.started",
        timestamp: "2026-04-10T10:00:02.000Z",
        ...subagentId,
        data: { toolCallId: "agent-tool", agentName: "explore", agentDisplayName: "Explore agent" },
      },
      { type: "assistant.message", timestamp: "2026-04-10T10:00:03.000Z", ...stamp },
      {
        type: "tool.execution_complete",
        timestamp: "2026-04-10T10:00:04.000Z",
        data: { toolCallId: "agent-tool", success: true, result: { content: "raw result", detailedContent: "raw details" } },
      },
      {
        type: "assistant.message",
        timestamp: "2026-04-10T10:00:05.000Z",
        data: { content: "Done." },
      },
    ]);

    expect(entries).toMatchObject([
      {
        type: "tool",
        turnId: "turn-1",
        toolCall: {
          toolCallId: "agent-tool",
          name: "🤖 Explore agent",
          result: "Agent summary",
          success: true,
          isSubAgent: true,
        },
      },
      { type: "message", role: "assistant", content: "Done.", turnId: "turn-1" },
    ]);
  });

  it("does not project sub-agent turn starts as primary assistant turns", () => {
    const entries = transformEventsToMessages([
      { type: "assistant.turn_start", data: { turnId: "parent-turn" } },
      {
        type: "tool.execution_start",
        data: { toolCallId: "agent-tool", toolName: "task", arguments: { prompt: "Investigate" } },
      },
      {
        type: "subagent.started",
        agentId: "agent-1",
        data: { toolCallId: "agent-tool", agentName: "explore" },
      },
      { type: "assistant.turn_end", data: { turnId: "parent-turn" } },
      { type: "assistant.turn_start", data: { turnId: "child-turn" } },
      {
        type: "tool.execution_start",
        data: {
          toolCallId: "child-tool",
          toolName: "rg",
          parentToolCallId: "agent-tool",
        },
      },
      {
        type: "subagent.completed",
        agentId: "agent-1",
        data: { toolCallId: "agent-tool" },
      },
      { type: "user.message", data: { content: "What did you find?" } },
      { type: "assistant.turn_start", data: { turnId: "next-parent-turn" } },
      { type: "assistant.message", data: { content: "Here is the result." } },
    ]);

    const childTool = entries.find((entry) => entry.type === "tool" && entry.toolCall?.toolCallId === "child-tool");
    const nextAssistant = entries.find((entry) => entry.role === "assistant");
    expect(childTool).toMatchObject({
      turnId: "subagent-turn-1",
      turnInstanceId: "subagent-turn-instance-1",
    });
    expect(nextAssistant).toMatchObject({
      content: "Here is the result.",
      turnId: "next-parent-turn",
      turnInstanceId: "turn-instance-2",
    });
  });
});

describe("event-transform file attachment display names", () => {
  it("keeps the paths and names of every file attached to one message", () => {
    const windows = "C:\\folder\\report.png";
    const posix = "/folder/notes.pdf";
    const named = "C:\\folder\\q3.pdf";
    const entries = transformEventsToMessages([{
      id: "files", type: "user.message", data: { content: "See attached", attachments: [
        { type: "file", path: windows }, { type: "file", path: posix }, { type: "file", path: named, displayName: "Quarterly report" },
      ] },
    }]);

    expect(entries).toMatchObject([{ type: "message", role: "user", sourceEventId: "files", attachments: [
      { type: "file", path: windows, displayName: "report.png" },
      { type: "file", path: posix, displayName: "notes.pdf" },
      { type: "file", path: named, displayName: "Quarterly report" },
    ] }]);
  });
});

describe("event-transform model thinking", () => {
  const turnStart = {
    id: "turn-start-1",
    type: "assistant.turn_start",
    timestamp: "2026-09-20T08:00:00.000Z",
    data: { turnId: "0" },
  };

  it("emits only the main agent’s thinking immediately before its reply", () => {
    const entries = transformEventsToMessages([
      turnStart,
      {
        id: "sub-message-1",
        type: "assistant.message",
        agentId: "agent-1",
        timestamp: "2026-09-20T08:00:03.000Z",
        data: { content: "sub-agent reply", parentToolCallId: "task-1", reasoningText: "sub-agent thinking" },
      },
      {
        id: "sub-message-2",
        type: "assistant.message",
        agentId: "agent-1",
        timestamp: "2026-09-20T08:00:04.000Z",
        data: { content: "", reasoningText: "more sub-agent thinking" },
      },
      {
        id: "assistant-message-1",
        type: "assistant.message",
        timestamp: "2026-09-20T08:00:06.000Z",
        data: { content: "Eighteen sheep.", reasoningText: "Nine remain, then he doubles them." },
      },
    ]);

    expect(entries).toMatchObject([
      {
        id: "entry-0",
        type: "reasoning",
        content: "Nine remain, then he doubles them.",
        timestamp: "2026-09-20T08:00:06.000Z",
        turnId: "0",
        turnInstanceId: "turn-start-1",
        reasoning: { messageEventId: "assistant-message-1", startedAt: "2026-09-20T08:00:00.000Z" },
      },
      { id: "entry-1", type: "message", role: "assistant", sourceEventId: "assistant-message-1", content: "Eighteen sheep." },
    ]);
    // Only the message entry owns the event id, so exact-message lookups stay unambiguous.
    expect(entries[0]?.sourceEventId).toBeUndefined();
  });

  it("keeps the thinking of a turn that only called tools", () => {
    const entries = transformEventsToMessages([
      turnStart,
      {
        id: "assistant-message-1",
        type: "assistant.message",
        timestamp: "2026-09-20T08:00:03.000Z",
        data: {
          content: "",
          reasoningText: "I should read the file first.",
          toolRequests: [{ toolCallId: "tool-1", name: "view" }],
        },
      },
      {
        id: "tool-start-1",
        type: "tool.execution_start",
        timestamp: "2026-09-20T08:00:03.100Z",
        data: { toolCallId: "tool-1", toolName: "view", arguments: { path: "a.ts" } },
      },
    ]);

    expect(entries.map((entry) => entry.type)).toEqual(["reasoning", "tool"]);
  });

  it("marks assistant text as progressUpdate only when emitted alongside non-interactive tool requests", () => {
    const entries = transformEventsToMessages([
      turnStart,
      {
        id: "msg-progress",
        type: "assistant.message",
        timestamp: "2026-09-20T08:00:01.000Z",
        data: { content: "Checking files.", toolRequests: [{ toolCallId: "t1", name: "view" }] },
      },
      {
        id: "msg-question",
        type: "assistant.message",
        timestamp: "2026-09-20T08:00:02.000Z",
        data: { content: "Pick a target.", toolRequests: [{ toolCallId: "t2", name: "ask_user" }] },
      },
      {
        id: "msg-final",
        type: "assistant.message",
        timestamp: "2026-09-20T08:00:03.000Z",
        data: { content: "All set.", toolRequests: [] },
      },
    ]);

    const messages = entries.filter((entry) => entry.type === "message");
    expect(messages.map((entry) => ({ id: entry.sourceEventId, progressUpdate: entry.progressUpdate }))).toEqual([
      { id: "msg-progress", progressUpdate: true },
      { id: "msg-question", progressUpdate: undefined },
      { id: "msg-final", progressUpdate: undefined },
    ]);
  });

  it("ignores blank thinking and never treats thinking alone as visible activity", () => {
    const blank = {
      id: "assistant-message-1",
      type: "assistant.message",
      timestamp: "2026-09-20T08:00:03.000Z",
      data: { content: "", reasoningText: "   " },
    };
    const thinkingOnly = { ...blank, data: { content: "", reasoningText: "Quietly considering." } };

    expect(getVisibleReasoningText(blank)).toBeUndefined();
    expect(transformEventsToMessages([turnStart, blank])).toEqual([]);
    expect(getVisibleReasoningText(thinkingOnly)).toBe("Quietly considering.");
    expect(isVisibleMessageEvent(thinkingOnly)).toBe(false);
    expect(getLastVisibleActivityAt([turnStart, thinkingOnly])).toBeUndefined();
  });

  it("continues the turn a window starts inside, including when that turn began", () => {
    const entries = transformEventsToMessages([
      {
        id: "assistant-message-1",
        type: "assistant.message",
        timestamp: "2026-09-20T08:00:06.000Z",
        data: { content: "Reply", reasoningText: "Thinking" },
      },
    ], "session-1", {
      initialCursor: {
        ...createTranscriptCursor(),
        turnIndex: 4,
        activeTurnId: "3",
        activeTurnInstanceId: "turn-start-4",
        activeTurnStartedAt: "2026-09-20T08:00:01.000Z",
        activeUndoEventId: "user-1",
      },
    });

    expect(entries[0]).toMatchObject({ type: "reasoning", turnId: "3", turnInstanceId: "turn-start-4" });
    expect(entries[0]?.reasoning?.startedAt).toBe("2026-09-20T08:00:01.000Z");
    expect(entries[1]).toMatchObject({ type: "message", turnId: "3", undoEventId: "user-1" });
  });

  it("transforms any suffix exactly as the whole log from the cursor in effect before it", () => {
    const events = [
      { id: "u1", type: "user.message", timestamp: "2026-09-20T08:00:00.000Z", data: { content: "Go" } },
      { id: "t1", type: "assistant.turn_start", timestamp: "2026-09-20T08:00:01.000Z", data: { turnId: "turn-a" } },
      { id: "s1", type: "tool.execution_start", data: { toolCallId: "call-1", toolName: "task", arguments: { prompt: "sub" } } },
      { id: "sa1", type: "subagent.started", agentId: "agent-1", data: { toolCallId: "call-1", agentName: "helper" } },
      { id: "i1", type: "user.message", agentId: "agent-1", data: { content: "do it" } },
      { id: "st", type: "assistant.turn_start", agentId: "agent-1", data: {} },
      { id: "sm", type: "assistant.message", agentId: "agent-1", data: { content: "sub answer", parentToolCallId: "call-1" } },
      { id: "ss", type: "tool.execution_start", agentId: "agent-1", data: { toolCallId: "call-a", toolName: "view", parentToolCallId: "call-1" } },
      { id: "sx", type: "tool.execution_complete", agentId: "agent-1", data: { toolCallId: "call-a", success: true, result: { content: "seen" } } },
      { id: "se", type: "assistant.turn_end", agentId: "agent-1", data: {} },
      { id: "sc", type: "subagent.completed", agentId: "agent-1", data: { toolCallId: "call-1" } },
      { id: "c1", type: "tool.execution_complete", data: { toolCallId: "call-1", success: true, result: { content: "done" } } },
      { id: "tc", type: "tool.execution_start", data: { toolCallId: "call-2", toolName: "task_complete", arguments: { summary: "All done" } } },
      { id: "m1", type: "assistant.message", timestamp: "2026-09-20T08:00:05.000Z", data: { content: "Reply", reasoningText: "Thinking" } },
      { id: "e1", type: "assistant.turn_end", data: { turnId: "turn-a" } },
      { id: "chk", type: "session.usage_checkpoint", data: {} },
      { id: "u2", type: "user.message", data: { content: "Again" } },
      { id: "t2", type: "assistant.turn_start", timestamp: "2026-09-20T08:01:00.000Z", data: {} },
      { id: "m2", type: "assistant.message", data: { content: "Second" } },
      { id: "i2", type: "session.idle", data: {} },
    ];
    const whole = transformEventsToMessages(events, "s");
    expect(whole.find((entry) => entry.toolCall?.toolCallId === "call-a")).toMatchObject({ turnId: "subagent-turn-1", turnInstanceId: "st" });
    const cursor = createTranscriptCursor();
    const agentOwners = new AgentEventOwners();
    for (let start = 0; start <= events.length; start += 1) {
      const suffix = transformEventsToMessages(events.slice(start), "s", { initialCursor: cursor });
      const strip = (entries: typeof whole) => entries.map(({ id: _id, ...entry }) => entry);
      expect(strip(suffix), `suffix from ${start}`).toEqual(strip(whole.slice(whole.length - suffix.length)));
      if (start < events.length) {
        agentOwners.learn(events[start]);
        advanceTranscriptCursor(cursor, events[start], agentOwners);
      }
    }
  });

  it("never makes a continuation that carries text the undo point", () => {
    const events = [
      { id: "u1", type: "user.message", data: { content: "Go", agentMode: "autopilot" } },
      { id: "c1", type: "user.message", data: { content: "keep going", isAutopilotContinuation: true } },
      { id: "m1", type: "assistant.message", data: { content: "Done" } },
    ];
    const cursor = createTranscriptCursor();
    for (const event of events) advanceTranscriptCursor(cursor, event, new AgentEventOwners());

    expect(cursor.activeUndoEventId).toBe("u1");
    expect(transformEventsToMessages(events).map((entry) => entry.undoEventId)).toEqual(["u1", undefined, "u1"]);
  });
});

describe("event-transform tool calls that outlive someone else's turn", () => {
  const start = (id: string, toolName: string, at: string, extra: Record<string, unknown> = {}, agentId?: string) => ({
    type: "tool.execution_start",
    timestamp: at,
    ...(agentId ? { agentId } : {}),
    data: { toolCallId: id, toolName, ...extra },
  });
  const complete = (id: string, at: string, agentId?: string) => ({
    type: "tool.execution_complete",
    timestamp: at,
    ...(agentId ? { agentId } : {}),
    data: { toolCallId: id, success: true, result: { content: "ok" } },
  });
  const toolStates = (events: unknown[]) => Object.fromEntries(
    transformEventsToMessages(events as any[])
      .filter((entry) => entry.type === "tool")
      .map((entry) => [entry.toolCall!.toolCallId, { success: entry.toolCall!.success, completedAt: entry.toolCall!.completedAt }]),
  );

  it("ends only the unfinished calls owned by the sub-agent whose turn ended", () => {
    // A real log read while two sub-agents run, just after agent one finished a turn.
    const midRun = [
      { id: "main-turn", type: "assistant.turn_start", timestamp: "2026-09-20T16:29:06.670Z", data: { turnId: "1" } },
      start("task-one", "task", "2026-09-20T16:29:17.578Z", { arguments: { description: "Count tests" } }),
      start("task-two", "task", "2026-09-20T16:29:17.581Z", { arguments: { description: "Find constant" } }),
      { type: "subagent.started", agentId: "agent-one", timestamp: "2026-09-20T16:29:17.600Z", data: { toolCallId: "task-one", agentName: "explore" } },
      { type: "subagent.started", agentId: "agent-two", timestamp: "2026-09-20T16:29:17.598Z", data: { toolCallId: "task-two", agentName: "explore" } },
      { type: "assistant.turn_start", agentId: "agent-one", timestamp: "2026-09-20T16:29:19.074Z", data: {} },
      { type: "assistant.turn_start", agentId: "agent-two", timestamp: "2026-09-20T16:29:19.096Z", data: {} },
      start("one-glob", "glob", "2026-09-20T16:29:20.753Z", { parentToolCallId: "task-one" }, "agent-one"),
      complete("one-glob", "2026-09-20T16:29:20.789Z", "agent-one"),
      start("two-rg", "rg", "2026-09-20T16:29:20.780Z", { parentToolCallId: "task-two" }, "agent-two"),
      start("one-open", "view", "2026-09-20T16:29:20.790Z", { parentToolCallId: "task-one" }, "agent-one"),
      { type: "assistant.turn_end", agentId: "agent-one", timestamp: "2026-09-20T16:29:20.791Z", data: {} },
    ];

    expect(toolStates(midRun)).toEqual({
      // Still running: nothing has completed them, and nothing that ended owned them.
      "task-one": { success: undefined, completedAt: undefined },
      "task-two": { success: undefined, completedAt: undefined },
      "two-rg": { success: undefined, completedAt: undefined },
      "one-open": { success: false, completedAt: "2026-09-20T16:29:20.791Z" },
      "one-glob": { success: true, completedAt: "2026-09-20T16:29:20.789Z" },
    });
  });

  it("leaves a background agent's call open when the main agent's turn ends, and closes everything on a hard stop", () => {
    const background = [
      { id: "main-turn", type: "assistant.turn_start", timestamp: "2026-09-20T10:00:00.000Z", data: { turnId: "1" } },
      start("task-bg", "task", "2026-09-20T10:00:01.000Z", { arguments: { description: "Long review", mode: "background" } }),
      complete("task-bg", "2026-09-20T10:00:01.006Z"),
      { type: "subagent.started", agentId: "agent-bg", timestamp: "2026-09-20T10:00:02.000Z", data: { toolCallId: "task-bg", agentName: "review" } },
      start("bg-view", "view", "2026-09-20T10:00:03.000Z", { parentToolCallId: "task-bg" }, "agent-bg"),
      start("main-view", "view", "2026-09-20T10:00:03.500Z"),
      { type: "assistant.turn_end", timestamp: "2026-09-20T10:00:04.000Z", data: {} },
    ];

    expect(toolStates(background)).toMatchObject({
      "bg-view": { success: undefined, completedAt: undefined },
      // The main agent's own call had no completion when its turn ended, as before.
      "main-view": { success: false, completedAt: "2026-09-20T10:00:04.000Z" },
    });

    const aborted = [...background, { type: "abort", timestamp: "2026-09-20T10:00:05.000Z", data: { reason: "user" } }];
    expect(toolStates(aborted)["bg-view"]).toEqual({ success: false, completedAt: "2026-09-20T10:00:05.000Z" });
  });
});

describe("event-transform turns of the main agent and of its sub-agents", () => {
  const T = (seconds: number) => new Date(Date.parse("2026-10-01T10:00:00.000Z") + seconds * 1000).toISOString();
  const start = (id: string, toolName: string, seconds: number, extra: Record<string, unknown> = {}, agentId?: string) => ({
    type: "tool.execution_start",
    timestamp: T(seconds),
    ...(agentId ? { agentId } : {}),
    data: { toolCallId: id, toolName, ...extra },
  });
  const complete = (id: string, seconds: number, agentId?: string) => ({
    type: "tool.execution_complete",
    timestamp: T(seconds),
    ...(agentId ? { agentId } : {}),
    data: { toolCallId: id, success: true, result: { content: "ok" } },
  });
  /** Each tool entry's owner and turn, by tool call. */
  const turnsOf = (events: unknown[], options?: Parameters<typeof transformEventsToMessages>[2]) => Object.fromEntries(
    transformEventsToMessages(events as any[], undefined, options)
      .filter((entry) => entry.type === "tool")
      .map((entry) => [entry.toolCall!.toolCallId, {
        turnId: entry.turnId,
        turnInstanceId: entry.turnInstanceId,
        parent: entry.toolCall!.parentToolCallId,
      }]),
  );

  // `agentStamp` is on the agent's turn events: nothing through CLI 1.0.82, the agent since.
  const backgroundRun = (agentStamp: Record<string, unknown>) => [
    { id: "main-1", type: "assistant.turn_start", timestamp: T(0), data: { turnId: "0" } },
    start("task-bg", "task", 1, { arguments: { name: "moves-agent", description: "Refactor move generation", mode: "background" } }),
    { type: "subagent.started", agentId: "agent-bg", timestamp: T(1), data: { toolCallId: "task-bg", agentName: "general-purpose", agentDisplayName: "moves-agent" } },
    complete("task-bg", 1),
    { id: "agent-turn-1", type: "assistant.turn_start", ...agentStamp, timestamp: T(2), data: {} },
    // Owned only via the agent id; the launching call comes from `subagent.started`.
    start("bg-view", "view", 3, {}, "agent-bg"),
    complete("bg-view", 3.5, "agent-bg"),
    { type: "assistant.turn_end", timestamp: T(4), data: { turnId: "0" } },
    { id: "main-2", type: "assistant.turn_start", timestamp: T(5), data: { turnId: "1" } },
    start("main-view", "view", 6),
    complete("main-view", 7),
    { type: "assistant.turn_end", ...agentStamp, timestamp: T(8), data: {} },
    { id: "agent-turn-2", type: "assistant.turn_start", ...agentStamp, timestamp: T(8), data: {} },
    start("bg-edit", "edit", 9, { parentToolCallId: "task-bg" }, "agent-bg"),
    complete("bg-edit", 9.5, "agent-bg"),
    { id: "main-reply", type: "assistant.message", timestamp: T(10), data: { content: "The agent is on it." } },
  ];

  it("keeps the main agent's steps in the main agent's turns while an agent works beside it", () => {
    const events = backgroundRun({ agentId: "agent-bg" });

    expect(turnsOf(events)).toEqual({
      "task-bg": { turnId: "0", turnInstanceId: "main-1", parent: undefined },
      "bg-view": { turnId: "subagent-turn-1", turnInstanceId: "agent-turn-1", parent: "task-bg" },
      // Began while the agent was mid-turn, and is still the main agent's own turn.
      "main-view": { turnId: "1", turnInstanceId: "main-2", parent: undefined },
      "bg-edit": { turnId: "subagent-turn-2", turnInstanceId: "agent-turn-2", parent: "task-bg" },
    });
    // The agent ending a turn in between did not close the main agent's.
    expect(transformEventsToMessages(events as any[]).find((entry) => entry.role === "assistant")).toMatchObject({
      content: "The agent is on it.",
      turnId: "1",
      turnInstanceId: "main-2",
    });
  });

  it("still takes a turn for an agent's when the runtime does not say whose it is", () => {
    // Through CLI 1.0.82 turns are unowned, so one starting while an agent runs is guessed its.
    const turns = turnsOf(backgroundRun({}));

    expect(turns["main-view"]).toMatchObject({ turnId: "subagent-turn-2", parent: undefined });
    expect(turns["bg-view"]).toMatchObject({ turnId: "subagent-turn-1", parent: "task-bg" });
  });

  it("knows a turn is the main agent's when the part of the log that showed it stamps agents is not being read", () => {
    // The newest part of a long log: the agent's stamped turns are above it.
    const tail = [
      { type: "subagent.started", agentId: "agent-bg", timestamp: T(1), data: { toolCallId: "task-bg", agentName: "general-purpose" } },
      { id: "main-2", type: "assistant.turn_start", timestamp: T(5), data: { turnId: "1" } },
      start("main-view", "view", 6),
    ];

    expect(turnsOf(tail, { initialCursor: { ...createTranscriptCursor(), agentTurnsStamped: true } })["main-view"])
      .toMatchObject({ turnId: "1", turnInstanceId: "main-2" });
    expect(turnsOf(tail)["main-view"]).toMatchObject({ turnId: "subagent-turn-1" });
  });

  it("keeps the turn the main agent starts right after a launch, before the agent has begun its own", () => {
    // Nothing is stamped yet just after launch; how the launch was reported shows stamping.
    const justLaunched = (started: Record<string, unknown>) => [
      { id: "main-1", type: "assistant.turn_start", timestamp: T(0), data: { turnId: "0" } },
      start("task-bg", "task", 1, { arguments: { name: "moves-agent", mode: "background" } }),
      { type: "subagent.started", agentId: "agent-bg", timestamp: T(1), data: { toolCallId: "task-bg", agentName: "general-purpose", ...started } },
      complete("task-bg", 1),
      { type: "assistant.turn_end", timestamp: T(1), data: { turnId: "0" } },
      { id: "main-2", type: "assistant.turn_start", timestamp: T(1.02), data: { turnId: "1" } },
      start("main-view", "view", 1.5),
    ];

    expect(turnsOf(justLaunched({ executionMode: "background" }))["main-view"]).toMatchObject({ turnId: "1", turnInstanceId: "main-2" });
    // An older runtime's launch says nothing, and the turn is still guessed to be the agent's.
    expect(turnsOf(justLaunched({}))["main-view"]).toMatchObject({ turnId: "subagent-turn-1" });
  });
});
describe("event-transform autopilot", () => {
  it("keeps real autopilot continuations in order without exposing runtime or agent records", () => {
    const entries = transformEventsToMessages([
      { id: "u1", type: "user.message", timestamp: "2026-09-27T10:00:00.000Z", data: { content: "Fix the tests", agentMode: "autopilot", source: "autopilot" } },
      { id: "s1", type: "user.message", timestamp: "2026-09-27T10:00:00.000Z", data: { content: "", agentMode: "autopilot", source: "system" } },
      { id: "g1", type: "user.message", agentId: "agent-1", timestamp: "2026-09-27T10:00:01.000Z", data: { content: "", isAutopilotContinuation: true } },
      { id: "a1", type: "assistant.message", timestamp: "2026-09-27T10:00:05.000Z", data: { content: "Working on it" } },
      { id: "c1", type: "user.message", timestamp: "2026-09-27T10:01:00.000Z", data: { content: "", agentMode: "autopilot", isAutopilotContinuation: true, source: "autopilot" } },
      { id: "c2", type: "user.message", timestamp: "2026-09-27T10:02:00.000Z", data: { content: "  ", agentMode: "autopilot" } },
      { id: "u2", type: "user.message", timestamp: "2026-09-27T10:03:00.000Z", data: { content: "Thanks" } },
    ]);

    expect(entries.map((entry) => [entry.type, entry.sourceEventId])).toEqual([
      ["message", "u1"], ["message", "a1"], ["continuation", "c1"], ["continuation", "c2"], ["message", "u2"],
    ]);
    expect(entries[0]).toMatchObject({ role: "user", agentMode: "autopilot", sourceEventId: "u1" });
    expect(entries[2]).toMatchObject({ type: "continuation", sourceEventId: "c1", timestamp: "2026-09-27T10:01:00.000Z" });
    expect(entries[4]).not.toHaveProperty("agentMode");
    // A continuation is not something the user wrote, so it never becomes an undo point.
    expect(entries[2]).not.toHaveProperty("undoEventId");
  });
});
describe("event-transform user message ids", () => {
  it("carries the runtime's message id on user messages that have one", () => {
    const entries = transformEventsToMessages([
      { id: "u1", type: "user.message", timestamp: "2026-10-22T10:00:00.000Z", data: { content: "First", messageId: "message-1" } },
      { id: "a1", type: "assistant.message", timestamp: "2026-10-22T10:00:05.000Z", data: { content: "Reply", messageId: "assistant-message" } },
      { id: "u2", type: "user.message", timestamp: "2026-10-22T10:01:00.000Z", data: { content: "Second", messageId: "" } },
      { id: "u3", type: "user.message", timestamp: "2026-10-22T10:02:00.000Z", data: { content: "Third" } },
    ]);

    expect(entries.map((entry) => [entry.role, entry.messageId])).toEqual([
      ["user", "message-1"],
      ["assistant", undefined],
      ["user", undefined],
      ["user", undefined],
    ]);
    expect(entries[2]).not.toHaveProperty("messageId");
  });
});

describe("event-transform context boundaries", () => {
  it("emits dividers for main-agent clears and successful compactions while preserving prior entries", () => {
    const events = [
      { id: "u1", type: "user.message", timestamp: "2026-11-01T10:00:00.000Z", data: { content: "Before clear" } },
      { id: "a1", type: "assistant.message", timestamp: "2026-11-01T10:00:05.000Z", data: { content: "Earlier reply" } },
      { id: "sub-clear", type: "session.context_cleared", agentId: "sub-1", timestamp: "2026-11-01T10:00:06.000Z", data: { messagesCleared: 4 } },
      { id: "fail-compact", type: "session.compaction_complete", timestamp: "2026-11-01T10:00:07.000Z", data: { success: false, messagesRemoved: 5, tokensRemoved: 1000 } },
      { id: "sub-compact", type: "session.compaction_complete", agentId: "sub-1", timestamp: "2026-11-01T10:00:08.000Z", data: { success: true, messagesRemoved: 3, tokensRemoved: 900 } },
      { id: "compact-1", type: "session.compaction_complete", timestamp: "2026-11-01T10:01:00.000Z", data: { success: true, messagesRemoved: 8, tokensRemoved: 42_000 } },
      { id: "clear-1", type: "session.context_cleared", timestamp: "2026-11-01T10:02:00.000Z", data: { messagesCleared: 12, initialMessage: "Carry on" } },
      { id: "u2", type: "user.message", timestamp: "2026-11-01T10:02:01.000Z", data: { content: "After clear" } },
    ];

    const projected = events.map(projectTranscriptEvent);
    const entries = transformEventsToMessages(projected, "s");
    expect(entries).toEqual(transformEventsToMessages(events, "s"));
    expect(entries).toMatchObject([
      { type: "message", role: "user", sourceEventId: "u1", content: "Before clear" },
      { type: "message", role: "assistant", sourceEventId: "a1", content: "Earlier reply" },
      {
        type: "context_boundary",
        sourceEventId: "compact-1",
        timestamp: "2026-11-01T10:01:00.000Z",
        contextBoundary: { kind: "compacted", messagesCleared: 8, tokensRemoved: 42_000 },
      },
      {
        type: "context_boundary",
        sourceEventId: "clear-1",
        timestamp: "2026-11-01T10:02:00.000Z",
        contextBoundary: { kind: "cleared", messagesCleared: 12 },
      },
      { type: "message", role: "user", sourceEventId: "u2", content: "After clear" },
    ]);
    expect(getLastVisibleActivityAt(events.slice(0, 7), "s")).toBe("2026-11-01T10:00:05.000Z");
  });
});
