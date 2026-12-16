import { describe, expect, it } from "vitest";
import type { AppContext } from "../../app-context.js";
import type { PendingInteractionSnapshot } from "../../event-bus.js";
import type { SyntheticTerminalOverlay } from "../../../shared/session-stream.js";
import { extractLastReplyFromEvents } from "../../event-transform.js";
import { buildHelmPanePreview, formatReplyPreview } from "../helm-preview.js";

describe("formatReplyPreview", () => {
  it.each([
    ["skips a short heading-only first paragraph", "## Summary\n\nAll checks passed on Linux.", "All checks passed on Linux."],
    ["keeps a single short heading when no body follows", "# Done", "Done"],
    ["formats Bridge wikilinks cleanly", "See [[guides/deploy|Deploy guide]] and [[notes/checklist]].", "See Deploy guide and checklist."],
    ["returns [Code snippet] for code-only replies", "```ts\nconst secret = 'x';\n```", "[Code snippet]"],
    ["returns [Table] for table-only replies", "| A | B |\n|---|---|\n| 1 | 2 |", "[Table]"],
    ["skips leading table before prose", "| A | B |\n|---|---|\n| 1 | 2 |\n\nSecond paragraph wins.", "Second paragraph wins."],
    ["returns empty string for blank content", "   \n\t ", ""],
  ])("%s", (_label, input, expected) => {
    expect(formatReplyPreview(input)).toBe(expected);
  });

  it("caps long text on a word boundary within 200 characters", () => {
    const long = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
    const result = formatReplyPreview(long);
    expect(Array.from(result).length).toBeLessThanOrEqual(200);
    expect(result.endsWith("…")).toBe(true);
  });
});

describe("extractLastReplyFromEvents", () => {
  it("tracks completed root replies, ignores quiet/subagent turns, and keeps prior reply on error", () => {
    const events = [
      { id: "u1", type: "user.message", data: { content: "First question" } },
      { id: "a1", type: "assistant.message", data: { content: "First final answer" } },
      { id: "t1", type: "assistant.turn_end", data: {} },
      { id: "u2", type: "user.message", data: { content: "<defer>\nkind: interval\nattentionMode: quiet\n</defer>\nCheck" } },
      { id: "a2", type: "assistant.message", data: { content: "Quiet step 1" } },
      { id: "t2a", type: "assistant.turn_end", data: {} },
      { id: "a2b", type: "assistant.message", data: { content: "Quiet background check" } },
      { id: "t2b", type: "assistant.turn_end", data: {} },
      { id: "i2", type: "session.idle", data: {} },
      { id: "u3", type: "user.message", data: { content: "Second question" } },
      { id: "sk", type: "user.message", data: { source: "skill-context", content: "Skill text" } },
      { id: "sub", type: "assistant.message", data: { content: "Subagent note", agentId: "sub-1" } },
      { id: "a3", type: "assistant.message", data: { content: "Intermediate step" } },
      { id: "t3", type: "assistant.turn_end", data: {} },
      { id: "e3", type: "abort", data: {} },
    ];
    expect(extractLastReplyFromEvents(events, { complete: true })).toBe("First final answer");
  });

  it("keeps replies completed before idle shutdown, but rolls back mid-turn shutdown and failed completions", () => {
    const postTurnShutdown = [
      { id: "u1", type: "user.message", data: { content: "Hi" } },
      { id: "s1", type: "assistant.turn_start", data: {} },
      { id: "a1", type: "assistant.message", data: { content: "Completed before unload" } },
      { id: "t1", type: "assistant.turn_end", data: {} },
      { id: "sd", type: "session.shutdown", data: {} },
    ];
    expect(extractLastReplyFromEvents(postTurnShutdown, { complete: true })).toBe("Completed before unload");

    const midTurnShutdown = [
      { id: "u1", type: "user.message", data: { content: "First" } },
      { id: "a1", type: "assistant.message", data: { content: "Saved answer" } },
      { id: "t1", type: "assistant.turn_end", data: {} },
      { id: "u2", type: "user.message", data: { content: "Second" } },
      { id: "s2", type: "assistant.turn_start", data: {} },
      { id: "a2", type: "assistant.message", data: { content: "Partial step" } },
      { id: "t2", type: "assistant.turn_end", data: {} },
      { id: "s3", type: "assistant.turn_start", data: {} },
      { id: "sd", type: "session.shutdown", data: {} },
    ];
    expect(extractLastReplyFromEvents(midTurnShutdown, { complete: true })).toBe("Saved answer");

    const failedTask = [
      { id: "u1", type: "user.message", data: { content: "First" } },
      { id: "a1", type: "assistant.message", data: { content: "Saved answer" } },
      { id: "t1", type: "assistant.turn_end", data: {} },
      { id: "u2", type: "user.message", data: { content: "Second" } },
      { id: "tc", type: "session.task_complete", data: { success: false, outcome: "blocked", summary: "Blocked" } },
    ];
    expect(extractLastReplyFromEvents(failedTask, { complete: true })).toBe("Saved answer");
  });

  it("ignores partial leading turns on truncated tails until a user turn boundary appears", () => {
    const partialTail = [
      { id: "a0", type: "assistant.message", data: { content: "Unattributed partial turn" } },
      { id: "t0", type: "assistant.turn_end", data: {} },
    ];
    expect(extractLastReplyFromEvents(partialTail, { complete: false })).toBeUndefined();
    expect(extractLastReplyFromEvents(partialTail, { complete: true })).toBe("Unattributed partial turn");
  });
});

describe("buildHelmPanePreview", () => {
  function makeCtx(overrides: {
    runState?: "idle" | "busy" | "stalled";
    pendingCount?: number;
    pending?: Partial<PendingInteractionSnapshot>;
    intentText?: string;
    lastReplyPreview?: string;
    terminalOverlay?: SyntheticTerminalOverlay;
  } = {}): AppContext {
    const pending: PendingInteractionSnapshot = {
      pendingUserInputs: overrides.pending?.pendingUserInputs ?? [],
      pendingElicitations: overrides.pending?.pendingElicitations ?? [],
      pendingShellAuths: overrides.pending?.pendingShellAuths ?? [],
    };
    const count = overrides.pendingCount
      ?? (pending.pendingUserInputs.length + pending.pendingElicitations.length + pending.pendingShellAuths.length);
    return {
      sessionManager: {
        getPendingUserInputCount: () => count,
        getSessionRunState: () => overrides.runState ?? "idle",
      },
      eventBusRegistry: {
        getBus: () => ({
          getPendingInteractionIndex: () => pending,
          getIntentText: () => overrides.intentText ?? "",
        }),
      },
      sessionMetaStore: {
        getMeta: () => (overrides.lastReplyPreview !== undefined ? { archived: false, archivedAt: "", lastReplyPreview: overrides.lastReplyPreview } : undefined),
        getTerminalOverlay: () => overrides.terminalOverlay,
      },
    } as unknown as AppContext;
  }

  it("prioritizes the oldest pending interaction and redacts secret shell prompts", () => {
    const ctx = makeCtx({
      lastReplyPreview: "Old answer",
      pending: {
        pendingUserInputs: [{ requestId: "u1", question: "Later question?", allowFreeform: true, requestedAt: "2026-09-18T10:02:00.000Z" }],
        pendingShellAuths: [{ requestId: "s1", program: "sudo", prompt: "[sudo] secret token", inputKind: "secret", command: "sudo cmd", cwd: "/tmp", requestedAt: "2026-09-18T10:01:00.000Z" }],
      },
    });
    expect(buildHelmPanePreview(ctx, "s-1", { isHelm: false })).toEqual({
      text: "Waiting for sudo",
      tone: "attention",
    });

    const fallbackCtx = makeCtx({ pendingCount: 1, lastReplyPreview: "Old answer" });
    expect(buildHelmPanePreview(fallbackCtx, "s-1", { isHelm: true, turnCount: 2 })).toEqual({
      text: "Needs your answer",
      tone: "attention",
    });
  });

  it("surfaces idle run notices, preserves replies while working, and separates empty from unknown", () => {
    const errored = makeCtx({
      lastReplyPreview: "Earlier answer",
      terminalOverlay: { type: "error", runId: "r1", notice: { kind: "error", message: "Backend disconnected." } },
    });
    expect(buildHelmPanePreview(errored, "s-1", { isHelm: false })).toEqual({
      text: "Backend disconnected.",
      tone: "error",
    });

    const stopped = makeCtx({
      terminalOverlay: { type: "aborted", runId: "r1", notice: { kind: "stopped", content: "Halfway through." } },
    });
    expect(buildHelmPanePreview(stopped, "s-1", { isHelm: false })).toEqual({
      text: "Stopped · Halfway through.",
      tone: "muted",
    });

    const busyWithReply = makeCtx({ runState: "busy", intentText: "Running checks", lastReplyPreview: "Previous reply" });
    expect(buildHelmPanePreview(busyWithReply, "s-1", { isHelm: false })).toEqual({
      text: "Previous reply",
      tone: "normal",
    });

    const busyFresh = makeCtx({ runState: "busy", intentText: "Running checks" });
    expect(buildHelmPanePreview(busyFresh, "s-1", { isHelm: false, title: "Deploy task" })).toEqual({
      text: "Running checks",
      tone: "muted",
    });

    expect(buildHelmPanePreview(makeCtx(), "s-1", { isHelm: true, turnCount: 0, cardSection: "Needs you" })).toEqual({
      text: "Needs you",
      tone: "muted",
    });
    expect(buildHelmPanePreview(makeCtx({ lastReplyPreview: "" }), "s-1", { isHelm: false })).toEqual({
      text: "No reply yet",
      tone: "muted",
    });
    expect(buildHelmPanePreview(makeCtx(), "s-1", { isHelm: false })).toBeUndefined();
  });
});
