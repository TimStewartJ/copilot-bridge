import { describe, expect, it } from "vitest";
import type { ChatEntry, ChatMessage, ChatReasoningEntry, ChatToolEntry, ToolCall, TranscriptAgent, VisualArtifact } from "../api";
import { buildTranscriptAgentDirectory } from "../../shared/transcript-agents.js";
import {
  findSupersededProgressBlockIndices,
  getReasoningHeadline,
  getReasoningTail,
  getStepStatus,
  groupActivitySegments,
  mapLatestAgentBlocks,
  resolveTurnImageVisuals,
  summarizeActivity,
  type ActivityBlock,
  type ActivityStep,
} from "./chat-activity";
import { segmentChatEntries } from "./tool-call-tree";

const BASE_MS = Date.parse("2026-09-20T08:00:00.000Z");

function at(seconds: number): string {
  return new Date(BASE_MS + seconds * 1000).toISOString();
}

function thought(id: string, turnInstanceId: string, partial: Partial<ChatReasoningEntry> = {}): ChatReasoningEntry {
  return {
    id,
    type: "reasoning",
    content: `${id} thinking`,
    turnInstanceId,
    reasoning: { messageEventId: `${id}-message` },
    ...partial,
  };
}

function tool(id: string, turnInstanceId: string, partial: Partial<ToolCall> = {}): ChatToolEntry {
  return {
    id,
    type: "tool",
    turnInstanceId,
    toolCall: { toolCallId: `${id}-call`, name: id, ...partial },
  };
}

function blocksOf(entries: ChatEntry[]) {
  return groupActivitySegments(segmentChatEntries(entries));
}

function activity(blocks: ReturnType<typeof blocksOf>): ActivityBlock[] {
  return blocks.filter((block): block is ActivityBlock => block.type === "activity");
}

describe("groupActivitySegments", () => {
  it("lifts an answered question out of the steps, splitting the block around it", () => {
    const question = { message: "Which one?", requestedSchema: { properties: { pick: { type: "string", enum: ["a", "b"] } } } };
    const blocks = blocksOf([
      { role: "user", content: "Go" },
      tool("read", "turn-a"),
      tool("ask_user", "turn-b", { args: question }),
      tool("ask_user", "turn-b", { args: question, success: true, completedAt: at(30), result: "User responded:\npick: a" }),
      tool("edit", "turn-c"),
    ]);

    expect(blocks.map((block) => block.type)).toEqual(["message", "activity", "question", "activity"]);
    expect(blocks[2]).toMatchObject({
      type: "question", key: "question:ask_user-call", toolCall: { result: "User responded:\npick: a" },
    });
    expect(activity(blocks)[1]?.steps).toMatchObject([{ kind: "tools", entries: [{ id: "edit" }] }]);
  });

  it("keeps an open question in the steps until the run is over", () => {
    const entries: ChatEntry[] = [tool("ask_user", "turn-a", { args: { message: "Which one?" } })];

    expect(groupActivitySegments(segmentChatEntries(entries)).map((block) => block.type)).toEqual(["activity"]);
    expect(groupActivitySegments(segmentChatEntries(entries), { includeUnfinishedQuestions: true }).map((block) => block.type))
      .toEqual(["question"]);
  });

  it("leaves a question a sub-agent asked inside its agent", () => {
    const blocks = blocksOf([
      tool("agent", "turn-a", { isSubAgent: true }),
      tool("ask_user", "turn-a", { args: { message: "Which?" }, parentToolCallId: "agent-call", success: true, result: "User responded: x" }),
    ]);

    expect(blocks.map((block) => block.type)).toEqual(["activity"]);
  });

  it("lifts a recorded verify_complete report out of the steps and leaves a rejected one in them", () => {
    const args = { summary: "Fixed it", evidence: [{ kind: "tested", claim: "suite passes", result: "pass" }] };
    const recorded = JSON.stringify({ success: true, status: "verified", playbookLabel: "Bug fix" });
    const blocks = blocksOf([
      tool("edit", "turn-a"),
      { ...tool("verify_complete", "turn-a", { args, success: false, result: "Bug fix requires evidence that is missing" }), id: "rejected" },
      { id: "recorded", type: "tool", turnInstanceId: "turn-a", toolCall: { toolCallId: "recorded-call", name: "verify_complete", args, success: true, result: recorded } },
    ]);

    expect(blocks.map((block) => block.type)).toEqual(["activity", "verification"]);
    expect(blocks[1]).toMatchObject({ key: "verification:recorded-call" });
    expect(activity(blocks)[0]?.steps).toMatchObject([{ kind: "tools", entries: [{ id: "edit" }, { id: "rejected" }] }]);
  });

  it("folds the thinking and tool calls of consecutive turns into one block", () => {
    const blocks = blocksOf([
      { role: "user", content: "Fix the bug" },
      thought("t1", "turn-a"),
      tool("read", "turn-a"),
      thought("t2", "turn-b"),
      tool("edit", "turn-b"),
      tool("test", "turn-b"),
      thought("t3", "turn-c"),
      { role: "assistant", content: "Fixed.", turnInstanceId: "turn-c" },
    ]);

    expect(blocks.map((block) => block.type)).toEqual(["message", "activity", "message"]);
    const [block] = activity(blocks);
    expect(block?.steps.map((step) => step.kind)).toEqual(["reasoning", "tools", "reasoning", "tools", "reasoning"]);
    expect(block?.steps[3]).toMatchObject({ kind: "tools", entries: [{ id: "edit" }, { id: "test" }] });
  });

  it("splits at anything the agent said or showed", () => {
    const blocks = blocksOf([
      thought("t1", "turn-a"),
      { role: "assistant", content: "Let me check the tests.", turnInstanceId: "turn-a" },
      tool("test", "turn-a"),
      {
        id: "done",
        type: "completion",
        content: "All done",
        completion: { content: "All done", title: "Task complete", status: "success", sourceEventType: "session.task_complete" },
      },
    ]);

    expect(blocks.map((block) => block.type)).toEqual(["activity", "message", "activity", "completion-segment"]);
    expect(activity(blocks).map((block) => block.key)).toEqual(["activity:turn-a:0", "activity:turn-a:1"]);
  });

  it("keys a block by the turn that opened it, identically for live and committed entries", () => {
    const live = activity(blocksOf([
      thought("live-reasoning-r1", "turn-a", { reasoning: { streaming: true } }),
    ]));
    const committed = activity(blocksOf([
      thought("entry-12", "turn-a"),
      tool("entry-13", "turn-a"),
      thought("entry-14", "turn-b"),
    ]));

    expect(live[0]?.key).toBe("activity:turn-a:0");
    expect(committed[0]?.key).toBe(live[0]?.key);
  });

  it("falls back to entry identity for logs that carry no turn ids", () => {
    const blocks = activity(blocksOf([
      { id: "tool-1", type: "tool", toolCall: { toolCallId: "call-1", name: "bash" } },
    ]));

    expect(blocks[0]?.key).toBe("activity:call-1:0");
  });
});

describe("agents in a stretch of work", () => {
  /** A call an agent made. It names the call that launched the agent as its parent. */
  function agentCall(id: string, agent: string, partial: Partial<ToolCall> = {}): ChatToolEntry {
    return {
      id,
      type: "tool",
      toolCall: { toolCallId: `${id}-call`, name: id, parentToolCallId: `${agent}-call`, ...partial },
    };
  }

  function record(agent: string, partial: Partial<TranscriptAgent> = {}): TranscriptAgent {
    return {
      toolCallId: `${agent}-call`,
      name: agent,
      status: "finished",
      activeMs: 0,
      toolCount: 0,
      failedToolCount: 0,
      ...partial,
    };
  }

  it("groups only adjacent coordination and keeps a call's finished snapshot in its original place", () => {
    const send = tool("session_send", "turn-a", { args: { sessionId: "release", message: "Check the links" } });
    const finished = { ...send, toolCall: { ...send.toolCall, success: true } };
    const read = tool("read_session", "turn-b", { args: { session: "release" } });
    const question = { ...read, toolCall: { ...read.toolCall, success: true, result: JSON.stringify({ waitingForForm: ["Choose an edition"] }) } };
    const blocks = blocksOf([
      tool("view", "turn-a"), send,
      { type: "coordination", role: "agent", id: "review", content: "Ready",
        coordination: { kind: "update", sender: { kind: "agent" } } },
      tool("edit", "turn-a"), finished, tool("read_agent", "turn-a"),
      { role: "user", content: "Approved" }, read, tool("session_watch", "turn-b"), question,
    ]);
    expect(blocks).toMatchObject([
      { type: "activity", steps: [{ entries: [{ id: "view" }] }] },
      { type: "coordination-segment", entries: [finished, { id: "review" }] },
      { type: "activity", steps: [{ entries: [{ id: "edit" }] }] },
      { type: "coordination-segment", entries: [{ id: "read_agent" }] },
      { type: "message", entry: { role: "user" } },
      { type: "coordination-segment", entries: [question] },
      { type: "coordination-segment", entries: [{ id: "session_watch" }] },
    ]);
  });

  it("groups interleaved calls under their launches, then under one row per agent in a later stretch", () => {
    const blocks = blocksOf([
      tool("moves", "turn-a", { isSubAgent: true }),
      tool("saves", "turn-a", { isSubAgent: true }),
      agentCall("moves-1", "moves"),
      agentCall("saves-1", "saves"),
      agentCall("moves-2", "moves"),
      { role: "assistant", content: "Both are running.", turnInstanceId: "turn-b" },
      agentCall("moves-3", "moves"),
      agentCall("saves-2", "saves"),
      tool("view", "turn-c"),
      agentCall("moves-4", "moves"),
      agentCall("saves-3", "saves"),
    ]);

    expect(blocks).toMatchObject([
      { type: "activity", steps: [{ kind: "tools", entries: [
        { id: "moves" }, { id: "saves" }, { id: "moves-1" }, { id: "saves-1" }, { id: "moves-2" },
      ] }] },
      { type: "message", entry: { content: "Both are running." } },
      { type: "activity", key: "activity:moves-3-call:0", steps: [
        { kind: "agent", agentToolCallId: "moves-call", entries: [{ id: "moves-3" }, { id: "moves-4" }] },
        { kind: "agent", agentToolCallId: "saves-call", entries: [{ id: "saves-2" }, { id: "saves-3" }] },
        { kind: "tools", entries: [{ id: "view" }] },
      ] },
    ]);
  });

  it("follows an agent another agent launched up to the one the main agent launched", () => {
    const entries: ChatEntry[] = [
      { role: "assistant", content: "Waiting on the agents." },
      agentCall("inner-1", "inner"),
      agentCall("outer-1", "outer"),
    ];
    // The launching calls are above the loaded history; only the session's records link them.
    const agents = buildTranscriptAgentDirectory([
      record("outer"),
      record("inner", { parentToolCallId: "outer-call" }),
    ]);

    const [block] = activity(groupActivitySegments(segmentChatEntries(entries), { agents }));

    expect(block?.steps).toMatchObject([
      { kind: "agent", agentToolCallId: "outer-call", entries: [{ id: "inner-1" }, { id: "outer-1" }] },
    ]);
    // Without the records the two cannot be known to be one agent's work.
    expect(activity(blocksOf(entries))[0]?.steps).toHaveLength(2);
  });

  it("counts the main agent's steps apart from the agents'", () => {
    const [block] = activity(blocksOf([
      tool("moves", "turn-a", { isSubAgent: true, startedAt: at(0), completedAt: at(0), success: true }),
      tool("read", "turn-a", { startedAt: at(1), completedAt: at(2), success: true }),
      agentCall("moves-1", "moves", { startedAt: at(1), completedAt: at(4), success: true }),
      agentCall("moves-2", "moves", { startedAt: at(4), completedAt: at(9), success: false }),
      agentCall("earlier-1", "earlier", { startedAt: at(2), completedAt: at(3), success: true }),
    ]));

    expect(summarizeActivity(block!.steps)).toMatchObject({
      toolCount: 2,
      failedCount: 0,
      agentCount: 2,
      agentToolCount: 3,
      agentFailedCount: 1,
      runningCount: 0,
      durationMs: 9_000,
    });
  });

  it("does not count a delegation whose agent has done nothing yet as an agent at work", () => {
    const [block] = activity(blocksOf([
      tool("moves", "turn-a", { isSubAgent: true, completedAt: at(0), success: true }),
    ]));

    expect(summarizeActivity(block!.steps)).toMatchObject({ toolCount: 1, agentCount: 0, agentToolCount: 0 });
  });

  it("treats handing work to a background agent as done once the agent has started", () => {
    const background = record("moves", { status: "running", background: true });
    const blocking = record("review", { status: "running" });
    const launched: ToolCall = { toolCallId: "moves-call", name: "moves", isSubAgent: true, completedAt: at(0), success: true, agent: background };
    const waitedOn: ToolCall = { toolCallId: "review-call", name: "review", isSubAgent: true, agent: blocking };

    // The agent's own rows show it working; the stretch that launched it is finished.
    expect(getStepStatus(launched)).toBe("done");
    // The main agent is still inside the call that runs this one.
    expect(getStepStatus(waitedOn)).toBe("running");
  });

  it("finds the newest stretch that has a row for each agent", () => {
    const blocks = blocksOf([
      tool("moves", "turn-a", { isSubAgent: true }),
      tool("saves", "turn-a", { isSubAgent: true }),
      agentCall("saves-1", "saves"),
      { role: "assistant", content: "Both are running.", turnInstanceId: "turn-b" },
      agentCall("moves-1", "moves"),
    ]);
    const [first, second] = activity(blocks);

    expect(Object.fromEntries(mapLatestAgentBlocks(blocks))).toEqual({
      "moves-call": second!.key,
      "saves-call": first!.key,
    });
  });

  it("hands back the answer it gave before while no agent has moved to a newer stretch", () => {
    const entries: ChatEntry[] = [
      tool("moves", "turn-a", { isSubAgent: true }),
      agentCall("moves-1", "moves"),
      { role: "assistant", content: "It is running.", turnInstanceId: "turn-b" },
      agentCall("moves-2", "moves"),
    ];
    const before = mapLatestAgentBlocks(blocksOf(entries));

    // Another step in the same stretch: the rows that read this are not told it changed.
    const sameStretch = mapLatestAgentBlocks(blocksOf([...entries, agentCall("moves-3", "moves")]), before);
    expect(sameStretch).toBe(before);

    // The agent carries on after the next reply, so its newest row is now a different one.
    const moved = mapLatestAgentBlocks(blocksOf([
      ...entries,
      { role: "assistant", content: "Still running.", turnInstanceId: "turn-c" },
      agentCall("moves-4", "moves"),
    ]), before);
    expect(moved).not.toBe(before);
    expect(moved.get("moves-call")).not.toBe(before.get("moves-call"));
  });

  it("does not stretch the launching block for as long as a background agent keeps reporting", () => {
    const background = record("moves", { status: "running", background: true });
    const [block] = activity(blocksOf([
      thought("t1", "turn-a", { timestamp: at(2), reasoning: { startedAt: at(0) } }),
      // While the agent works, the stream moves its launching call's end to its latest word.
      tool("moves", "turn-a", { isSubAgent: true, startedAt: at(2), completedAt: at(95), success: true, agent: background }),
      tool("read", "turn-a", { startedAt: at(3), completedAt: at(35), success: true }),
    ]));

    expect(summarizeActivity(block!.steps)).toMatchObject({ toolCount: 2, runningCount: 0, durationMs: 35_000 });

    // Before records name the agent, the call's own arguments say it runs in the background.
    const [unnamed] = activity(blocksOf([
      tool("moves", "turn-a", { isSubAgent: true, args: { mode: "background" }, startedAt: at(2), completedAt: at(95), success: true }),
      tool("read", "turn-a", { startedAt: at(3), completedAt: at(35), success: true }),
    ]));
    expect(summarizeActivity(unnamed!.steps).durationMs).toBe(33_000);

    // An agent the main agent waits for does take the stretch's time.
    const [blocking] = activity(blocksOf([
      tool("review", "turn-a", { isSubAgent: true, startedAt: at(2), completedAt: at(95), success: true, agent: record("review") }),
    ]));
    expect(summarizeActivity(blocking!.steps).durationMs).toBe(93_000);
  });
});

describe("summarizeActivity", () => {
  function stepsOf(entries: ChatEntry[]): ActivityStep[] {
    return activity(blocksOf(entries))[0]?.steps ?? [];
  }

  it("counts tools once and measures the block from its first start to its last finish", () => {
    const summary = summarizeActivity(stepsOf([
      thought("t1", "turn-a", { timestamp: at(3), reasoning: { startedAt: at(0) } }),
      tool("read", "turn-a", { startedAt: at(3), completedAt: at(5), success: true }),
      tool("broken", "turn-a", { startedAt: at(4), completedAt: at(9), success: false }),
    ]));

    expect(summary).toMatchObject({
      toolCount: 2,
      thoughtCount: 1,
      runningCount: 0,
      failedCount: 1,
      streamingThought: false,
      durationMs: 9_000,
    });
  });

  it("does not bill the final reply's writing time to the work before it", () => {
    // The last model call ended at 40s because it also wrote a long answer; it began at 10s.
    const summary = summarizeActivity(stepsOf([
      tool("read", "turn-a", { startedAt: at(0), completedAt: at(8), success: true }),
      thought("t2", "turn-b", { timestamp: at(40), reasoning: { startedAt: at(10) } }),
    ]));

    expect(summary.durationMs).toBe(10_000);
  });

  it("keeps the clock running while a tool or a thought is still in flight", () => {
    const running = summarizeActivity(stepsOf([
      tool("test", "turn-a", { startedAt: at(0) }),
    ]), BASE_MS + 12_000);
    const thinking = summarizeActivity(stepsOf([
      thought("t1", "turn-a", { reasoning: { startedAt: at(0), streaming: true } }),
    ]), BASE_MS + 4_000);

    expect(running).toMatchObject({ runningCount: 1, durationMs: 12_000 });
    expect(thinking).toMatchObject({ streamingThought: true, durationMs: 4_000 });
  });

  it("reports no duration when the entries carry no usable times", () => {
    expect(summarizeActivity(stepsOf([tool("read", "turn-a", { success: true })])).durationMs).toBeUndefined();
  });
});

describe("reasoning text helpers", () => {
  it("prefers a heading, then the first sentence, as the one-line stand-in", () => {
    const heading = getReasoningHeadline("**Calculating total sheep in the field**\n\nI need to come up with an answer.", 25);
    expect(heading).toMatch(/^Calculating total sheep/);
    expect(heading.length).toBeLessThanOrEqual(25);
    expect(getReasoningHeadline("The scanner counts entries. It must agree with the transform.")).toBe("The scanner counts entries.");
    expect(getReasoningHeadline("   ")).toBe("");
  });

  it("returns the newest stretch of streaming text on one line, starting at a word", () => {
    const content = `first paragraph\n\n${"word ".repeat(200)}final`;
    const tail = getReasoningTail(content, 60);

    expect(tail.length).toBeLessThanOrEqual(60);
    expect(tail.endsWith("final")).toBe(true);
    expect(tail.startsWith("word")).toBe(true);
    expect(tail).not.toContain("\n");
    expect(getReasoningTail("short **thought**")).toBe("short thought");
  });
});

describe("findSupersededProgressBlockIndices", () => {
  const question = { message: "Which option?", requestedSchema: { properties: { pick: { type: "string" } } } };

  it.each([
    {
      name: "marks tool-accompanying updates once a standalone reply finishes the exchange",
      entries: [
        { role: "user", content: "Check status" },
        { role: "assistant", content: "Reading logs.", progressUpdate: true },
        tool("view", "turn-a"),
        { role: "assistant", content: "Comparing builds.", progressUpdate: true },
        tool("grep", "turn-b"),
        { role: "assistant", content: "Everything passed." },
      ] satisfies ChatEntry[],
      expected: [1, 3],
    },
    {
      name: "keeps an in-flight or interrupted progress update full-contrast until a standalone reply arrives",
      entries: [
        { role: "user", content: "Check status" },
        { role: "assistant", content: "Reading logs.", progressUpdate: true },
        tool("view", "turn-a"),
        { role: "user", content: "Try again" },
        { role: "assistant", content: "Done." },
      ] satisfies ChatEntry[],
      expected: [],
    },
    {
      name: "never dims text preceding a lifted question or across an Autopilot continuation",
      entries: [
        { role: "assistant", content: "Two configs match.", progressUpdate: true },
        tool("ask_user", "turn-a", { args: question, success: true, completedAt: at(10), result: "User responded:\npick: a" }),
        { role: "assistant", content: "Step 1 complete.", progressUpdate: true },
        { id: "cont-1", type: "continuation", turnId: "turn-c" } as ChatEntry,
        { role: "assistant", content: "Finished step 2." },
      ] satisfies ChatEntry[],
      expected: [],
    },
    {
      name: "never dims text preceding a context boundary",
      entries: [
        { role: "assistant", content: "Checking the draft.", progressUpdate: true },
        { id: "cb-1", type: "context_boundary", contextBoundary: { kind: "cleared", messagesCleared: 6 } },
        { role: "assistant", content: "Started fresh." },
      ] satisfies ChatEntry[],
      expected: [],
    },
    {
      name: "keeps multiple standalone assistant replies in one exchange full-contrast",
      entries: [
        { role: "user", content: "Summarize" },
        { role: "assistant", content: "Part one." },
        { role: "assistant", content: "Part two." },
      ] satisfies ChatEntry[],
      expected: [],
    },
  ])("$name", ({ entries, expected }) => {
    const blocks = groupActivitySegments(segmentChatEntries(entries), { includeUnfinishedQuestions: true });
    expect([...findSupersededProgressBlockIndices(blocks)]).toEqual(expected);
  });
});

describe("context_boundary segmentation", () => {
  it("splits activity blocks around cleared and compacted boundaries", () => {
    const blocks = blocksOf([
      { role: "user", content: "First question" },
      tool("read", "turn-a"),
      {
        id: "cb-clear",
        type: "context_boundary",
        contextBoundary: { kind: "cleared", messagesCleared: 8 },
        timestamp: at(10),
      },
      tool("edit", "turn-b"),
      {
        id: "cb-compact",
        type: "context_boundary",
        contextBoundary: { kind: "compacted", messagesCleared: 4, tokensRemoved: 12_000 },
        timestamp: at(20),
      },
      thought("t3", "turn-c"),
      { role: "assistant", content: "Done.", turnInstanceId: "turn-c" },
    ]);

    expect(blocks.map((block) => block.type)).toEqual([
      "message",
      "activity",
      "context-boundary-segment",
      "activity",
      "context-boundary-segment",
      "activity",
      "message",
    ]);
    expect(blocks[2]).toMatchObject({
      type: "context-boundary-segment",
      entry: { id: "cb-clear", contextBoundary: { kind: "cleared", messagesCleared: 8 } },
    });
    expect(blocks[4]).toMatchObject({
      type: "context-boundary-segment",
      entry: { id: "cb-compact", contextBoundary: { kind: "compacted", messagesCleared: 4, tokensRemoved: 12_000 } },
    });
  });
});

describe("resolveTurnImageVisuals", () => {
  const sessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

  function imageVisual(id: string, title = id, kind: VisualArtifact["kind"] = "image"): ChatEntry {
    const url = kind === "image"
      ? `/api/sessions/${sessionId}/visuals/${id}`
      : `/api/sessions/${sessionId}/visuals/${id}`;
    return {
      id: `vis-${id}`,
      type: "visual",
      visual: {
        artifactId: id,
        kind,
        title,
        displayName: `${id}.png`,
        mimeType: kind === "image" ? "image/png" : "text/vnd.mermaid",
        size: 1024,
        url,
        downloadUrl: `${url}/download`,
      },
    };
  }

  it("absorbs Markdown-embedded image visuals and merges split activity blocks around them", () => {
    const reply: ChatMessage = {
      role: "assistant",
      content: `Here is the shot:\n\n![Desktop](/api/sessions/${sessionId}/visuals/img-1)`,
    };
    const resolved = resolveTurnImageVisuals(blocksOf([
      { role: "user", content: "Show desktop" },
      tool("shot", "turn-a"),
      imageVisual("img-1", "Desktop"),
      tool("check", "turn-b"),
      reply,
    ]));

    expect(resolved.blocks.map((block) => block.type)).toEqual(["message", "activity", "message"]);
    expect(resolved.attachedVisualsByMessage.size).toBe(0);
    expect(resolved.visualsByCanonicalUrl.get(`/api/sessions/${sessionId}/visuals/img-1`)?.title).toBe("Desktop");
    const mergedActivity = resolved.blocks[1] as ActivityBlock;
    expect(mergedActivity.steps).toHaveLength(2);
  });

  it("docks unembedded turn images onto the reply even when live visuals sort after the reply", () => {
    const reply: ChatMessage = { role: "assistant", content: "Generated two concepts." };
    const resolved = resolveTurnImageVisuals(blocksOf([
      { role: "user", content: "Draw logos" },
      reply,
      imageVisual("gen-1", "Concept 1"),
      imageVisual("gen-2", "Concept 2"),
    ]));

    expect(resolved.blocks.map((block) => block.type)).toEqual(["message", "message"]);
    expect(resolved.attachedVisualsByMessage.get(reply)?.map((v) => v.artifactId)).toEqual(["gen-1", "gen-2"]);
  });

  it("keeps Mermaid cards standalone and keeps image visuals standalone before a question or without a reply", () => {
    const question = { message: "Pick one?", requestedSchema: { properties: { pick: { type: "string" } } } };
    const resolved = resolveTurnImageVisuals(
      groupActivitySegments(segmentChatEntries([
        { role: "user", content: "Review" },
        imageVisual("pre-q", "Option A"),
        tool("ask_user", "turn-a", { args: question, success: true, completedAt: at(10), result: "User responded:\npick: a" }),
        imageVisual("diag-1", "Flow", "mermaid"),
        { role: "assistant", content: "Done." },
      ]), { includeUnfinishedQuestions: true }),
    );

    expect(resolved.blocks.map((block) => block.type)).toEqual([
      "message",
      "visual-segment",
      "question",
      "visual-segment",
      "message",
    ]);
  });

  it("docks onto a closed slice's progress note before a continuation instead of stranding the image", () => {
    const note: ChatMessage = { role: "assistant", content: "Verified step 1.", progressUpdate: true };
    const resolved = resolveTurnImageVisuals(blocksOf([
      { role: "user", content: "Run autopilot" },
      imageVisual("step-1", "Step 1"),
      note,
      { id: "cont-1", type: "continuation", turnId: "turn-b" } as ChatEntry,
      { role: "assistant", content: "Step 2 finished." },
    ]));

    expect(resolved.blocks.map((block) => block.type)).toEqual([
      "message",
      "message",
      "continuation-segment",
      "message",
    ]);
    expect(resolved.attachedVisualsByMessage.get(note)?.map((v) => v.artifactId)).toEqual(["step-1"]);
  });
});

