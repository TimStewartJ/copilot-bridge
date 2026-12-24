import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { makeTestDir, setupTestDb } from "./helpers.js";
import {
  buildChatGradeUnits,
  createChatGradeStore,
  createChatGrader,
  createChatGradesService,
  excerptsFor,
  readChatEventsForGrading,
  selectChatsForGrading,
  type ChatGrade,
} from "../chat-grading.js";
import type { AgentTrajectoryClassification, AgentTrajectoryClassifyRequest, AgentTrajectoryClassifyResult } from "../agent-backend/types.js";
import { createComparisonTwinSessionId } from "../comparison-twin.js";
import { createScratchSessionId } from "../scratch-sessions.js";

const GRADED_AT = "2026-03-02T09:00:00.000Z";

function row(overrides: Partial<AgentTrajectoryClassification>): AgentTrajectoryClassification {
  return {
    classifier: "task_outcome",
    classifierVersion: 1,
    scope: "task",
    unitId: "task-1",
    ordinal: 1,
    closeReason: "eof",
    status: "success",
    labels: {},
    metrics: {},
    textTruncated: false,
    unresolvedBoundaries: 0,
    ...overrides,
  };
}

function graded(sessionId: string, classifications: AgentTrajectoryClassification[]): ChatGrade {
  return {
    sessionId,
    status: "graded",
    gradedAt: GRADED_AT,
    trajectoryFingerprint: `fp-${sessionId}`,
    eventCount: 10,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    result: { classifications, trajectoryFingerprint: `fp-${sessionId}` },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("choosing chats to grade", () => {
  const active = [
    { sessionId: "chat-a", model: "model-a", date: "2026-03-03" },
    { sessionId: "chat-b", model: "model-b", date: "2026-03-03" },
    { sessionId: "chat-scheduled", model: "model-a", date: "2026-03-04" },
    { sessionId: "chat-no-log", model: "model-b", date: "2026-03-04" },
  ];

  it.each([
    [{}, ["chat-a", "chat-b"]],
    [{ includeScheduled: true, models: ["model-a"] }, ["chat-a", "chat-scheduled"]],
    [{ sessionIds: ["chat-b", "chat-no-log", "chat-scheduled"] }, ["chat-b"]],
  ])("keeps people's chats with a log unless asked otherwise: %j", async (filters, expected) => {
    const matching = await selectChatsForGrading({
      active,
      scheduled: new Set(["chat-scheduled"]),
      hasEventsLog: async (sessionId) => sessionId !== "chat-no-log",
      filters,
    });
    expect(matching.map((chat) => chat.sessionId)).toEqual(expected);
  });
});

describe("grading A/B twins", () => {
  const twin = createComparisonTwinSessionId();
  const scratch = createScratchSessionId();
  const chat = (sessionId: string, model: string) => ({ sessionId, model, date: "2026-03-02" });
  const active = [chat("chat-main", "model-a"), chat(twin, "model-b"), chat(scratch, "model-a")];

  it("grades a twin on its own model but leaves other unlisted chats out", async () => {
    const matching = await selectChatsForGrading({ active, scheduled: new Set(), hasEventsLog: async () => true, filters: {} });
    expect(matching).toEqual([
      { sessionId: "chat-main", model: "model-a", date: "2026-03-02" },
      { sessionId: twin, model: "model-b", date: "2026-03-02" },
    ]);
  });

  it("shows a graded twin under its user chat's title and task, marked as that chat's twin", async () => {
    const grades = [graded("chat-main", [row({ labels: { outcome: "succeeded" } })]), graded(twin, [row({ labels: { outcome: "failed" } })])];
    const service = createChatGradesService({
      store: { listFor: (ids) => grades.filter((grade) => ids.includes(grade.sessionId)) },
      grader: { start: () => "nothing", status: () => ({ running: false, total: 0, done: 0, judgeTokens: 0 }) },
      activeChats: () => active,
      scheduledSessionIds: () => new Set(),
      hasEventsLog: async () => true,
      chatTitles: async (ids) => new Map(ids.map((id) => [id, id === "chat-main" ? "Fix the build" : ""])),
      chatContext: (ids) => new Map(ids.flatMap((id) => (id === "chat-main" ? [[id, { taskId: "task-1", taskTitle: "Build" }]] : []))),
      twinSourceOf: (id) => (id === twin ? "chat-main" : undefined),
      readEvents: async () => ({ kind: "missing" }),
    });

    const { chats } = await service.units({});
    expect(chats.find((chat) => chat.sessionId === twin)).toMatchObject({
      title: "Fix the build", model: "model-b", taskId: "task-1", taskTitle: "Build", twinOf: "chat-main",
    });
    expect(chats.find((chat) => chat.sessionId === "chat-main")?.twinOf).toBeUndefined();
  });
});

describe("chat grade units", () => {
  it("keeps the latest row per classifier, scope and unit, with failed rows and only typed values", () => {
    const units = buildChatGradeUnits([
      graded("chat-1", [
        row({ classifier: "session_taxonomy", scope: "session", unitId: "s", ordinal: 1, labels: { l1: "coding" } }),
        row({ classifier: "session_taxonomy", scope: "session", unitId: "s", ordinal: 2, labels: { l1: "debugging" }, model: "judge-x" }),
        row({ classifier: "session_taxonomy", scope: "turn", unitId: "s", labels: { l1: "chat" } }),
        row({ unitId: "task-1", anchorEventId: "ev-1", labels: { outcome: "failed", skipped: undefined }, metrics: { confidence: 0.7 } }),
        row({ unitId: "task-2", status: "failed", errorKind: "http", textTruncated: true }),
      ]),
      { ...graded("chat-2", [row({})]), status: "skipped", reason: "too-large" },
    ]);
    expect(units.map((unit) => [unit.classifier, unit.scope, unit.unitId, unit.status, unit.labels])).toEqual([
      ["session_taxonomy", "session", "s", "success", { l1: "debugging" }],
      ["session_taxonomy", "turn", "s", "success", { l1: "chat" }],
      ["task_outcome", "task", "task-1", "success", { outcome: "failed" }],
      ["task_outcome", "task", "task-2", "failed", {}],
    ]);
    expect(units[0].judgeModel).toBe("judge-x");
    expect(units[2]).toMatchObject({ sessionId: "chat-1", anchorEventId: "ev-1", metrics: { confidence: 0.7 } });
    expect(units[3].textTruncated).toBe(true);
  });

  it("keeps continuations with a user anchor but never borrows a scheduled or peer reply", () => {
    const events = [
      { type: "user.message", id: "u1", data: { content: "Make the build pass" } },
      { type: "assistant.message", id: "a1", data: { content: "Looking." } },
      { type: "user.message", id: "resume", data: { source: "automation-recovery", content: "Resume the turn." } },
      { type: "user.message", id: "auto", data: { isAutopilotContinuation: true } },
      { type: "user.message", id: "skill", data: { source: "skill-build", content: "Build instructions" } },
      { type: "assistant.message", id: "a4", data: { content: "Done, tests pass." } },
      { type: "assistant.message", id: "a2", agentId: "helper", data: { content: "sub-agent text" } },
      { type: "assistant.message", id: "a3", data: { content: "" } },
      { type: "user.message", id: "job", data: { source: "automation-schedule", content: "Run report" } },
      { type: "assistant.message", id: "a5", data: { content: "Schedule reply." } },
      { type: "user.message", id: "u2", data: { content: "x".repeat(700) } },
      { type: "tool.execution_start", id: "t1", data: {} },
      { type: "system.notification", id: "peer", data: { kind: { metadata: {
        peerMessage: { senderSessionId: "other-chat", content: "Check the report" },
      } } } },
      { type: "assistant.message", id: "a6", data: { content: "Peer reply." } },
    ];
    const excerpts = excerptsFor(events, new Set(["u1", "u2", "job", "peer", "t1", "missing"]));
    expect(excerpts.get("u1")).toEqual({ user: "Make the build pass", agent: "Done, tests pass." });
    expect(excerpts.get("u2")).toEqual({ user: `${"x".repeat(599)}\u2026`, agent: "" });
    expect([...excerpts.keys()]).toEqual(["u1", "u2"]);
  });
});

describe("chat grader", () => {
  function setup(classify: (request: AgentTrajectoryClassifyRequest) => Promise<AgentTrajectoryClassifyResult>) {
    const copilotHome = makeTestDir("chat-grading");
    const eventsPath = (sessionId: string) => join(copilotHome, sessionId, "events.jsonl");
    const store = createChatGradeStore(setupTestDb());
    const classifyMock = vi.fn(classify);
    const grader = createChatGrader({
      store,
      classify: classifyMock,
      readEvents: (sessionId) => readChatEventsForGrading(eventsPath(sessionId)),
      logger: { log: vi.fn(), warn: vi.fn() },
    });
    const writeEvents = (sessionId: string, content: string) => {
      mkdirSync(join(copilotHome, sessionId), { recursive: true });
      writeFileSync(eventsPath(sessionId), content);
    };
    const byId = (sessionIds: string[]) => new Map(store.listFor(sessionIds).map((grade) => [grade.sessionId, grade]));
    return { store, grader, classify: classifyMock, writeEvents, byId };
  }
  const CHATS = ["chat-1", "chat-2", "chat-3"];

  it("grades only ungraded chats, records a missing log, and runs one grading at a time", async () => {
    const release = deferred<void>();
    const { store, grader, classify, writeEvents, byId } = setup(async () => {
      await release.promise;
      return {
        trajectoryFingerprint: "fp-new",
        classifications: [row({ labels: { outcome: "succeeded" }, inputTokens: 300, outputTokens: 20, cachedInputTokens: 100 })],
      };
    });
    store.save(graded("chat-1", [row({ labels: { outcome: "succeeded" } })]));
    writeEvents("chat-1", '{"type":"user.message","id":"e0"}\n');
    writeEvents("chat-2", '{"type":"user.message","id":"e1"}\r\nnot json\n{"type":"assistant.message","id":"e2"}');

    expect(grader.start(CHATS)).toBe("started");
    expect(grader.start(CHATS, { regrade: true })).toBe("running");
    expect(grader.status()).toMatchObject({ running: true, total: 2 });
    release.resolve();
    await grader.settled();

    expect(classify).toHaveBeenCalledTimes(1);
    expect(classify).toHaveBeenCalledWith({ events: [{ type: "user.message", id: "e1" }, { type: "assistant.message", id: "e2" }] });
    const grades = byId(CHATS);
    expect(grades.get("chat-2")).toMatchObject({
      status: "graded",
      trajectoryFingerprint: "fp-new",
      eventCount: 2,
      inputTokens: 300,
      outputTokens: 20,
      cachedInputTokens: 100,
    });
    expect(grades.get("chat-3")).toMatchObject({ status: "skipped", reason: "missing" });
    expect(grader.status()).toMatchObject({ running: false, total: 2, done: 2, judgeTokens: 320 });
    expect(grader.start(CHATS)).toBe("nothing");
  });

  it("on a regrade, retries only the failed rows of a chat whose log is unchanged", async () => {
    const kept = row({ labels: { outcome: "succeeded" }, inputTokens: 300, outputTokens: 20 });
    const previous = graded("chat-1", [kept, row({ classifier: "effort", status: "failed", errorKind: "http" })]);
    const { store, grader, classify, writeEvents, byId } = setup(async (request) => request.validateOnly
      ? { classifications: [], trajectoryFingerprint: "fp-chat-1", validation: { valid: true, inputBytes: 40, errors: [] } }
      : {
        classifications: [...(request.previousResult ? [kept] : []), row({ classifier: "effort", inputTokens: 40, outputTokens: 4 })],
        trajectoryFingerprint: "fp-other",
      });
    store.save(previous);
    writeEvents("chat-1", '{"type":"user.message","id":"e0"}\n');
    writeEvents("chat-2", '{"type":"user.message","id":"e1"}\n');

    expect(grader.start(CHATS, { regrade: true })).toBe("started");
    await grader.settled();

    const fullRuns = classify.mock.calls.map(([request]) => request).filter((request) => !request.validateOnly);
    expect(fullRuns).toEqual(expect.arrayContaining([
      {
        events: [{ type: "user.message", id: "e0" }],
        previousResult: { ...previous.result, validation: { valid: true, inputBytes: 40, errors: [] } },
      },
      { events: [{ type: "user.message", id: "e1" }] },
    ]));
    expect(fullRuns).toHaveLength(2);
    // One retried row and one new chat; the row chat-1 kept was paid for before.
    expect(grader.status().judgeTokens).toBe(88);
    // chat-3 had no log and nothing to keep, so the regrade records why.
    expect(byId(["chat-3"]).get("chat-3")).toMatchObject({ status: "skipped", reason: "missing" });
  });

  it("judges sentiment the runtime declined for want of a model with the judge it used elsewhere", async () => {
    const sentiment = (anchorEventId: string, overrides: Partial<AgentTrajectoryClassification>) => row({
      classifier: "user_message_sentiment", scope: "prompt", unitId: `unit-${anchorEventId}`, anchorEventId, classifierVersion: 7, ...overrides,
    });
    const outcome = row({ labels: { outcome: "succeeded" }, model: "judge-a", inputTokens: 200 });
    const firstPrompt = sentiment("e0", { status: "declined", errorKind: "nothing_to_classify" });
    const judgeless = sentiment("e1", { status: "declined", errorKind: "model_not_offered" });
    const judged = sentiment("e1", { unitId: "fresh-unit", labels: { sentiment: "frustrated" }, model: "judge-a", inputTokens: 500, outputTokens: 50 });
    const chatOf = (request: AgentTrajectoryClassifyRequest) => (request.events[0] as { chat: string }).chat;
    const { store, grader, classify, writeEvents, byId } = setup(async (request) => {
      const trajectoryFingerprint = `fp-${chatOf(request)}`;
      if (request.validateOnly) return { classifications: [], trajectoryFingerprint, validation: { valid: true, inputBytes: 40, errors: [] } };
      if (!request.judge) return { classifications: [outcome, firstPrompt, judgeless], trajectoryFingerprint };
      if (chatOf(request) === "chat-3") throw new Error("judge unavailable");
      return { classifications: [sentiment("e0", { status: "failed", errorKind: "http", inputTokens: 100 }), judged], trajectoryFingerprint };
    });
    store.save(graded("chat-2", [outcome, firstPrompt, judgeless]));
    for (const chat of CHATS) writeEvents(chat, `{"type":"user.message","id":"e0","chat":"${chat}"}\n`);

    expect(grader.start(CHATS, { regrade: true })).toBe("started");
    await grader.settled();

    const requests = classify.mock.calls.map(([request]) => request);
    expect(requests.filter((request) => request.judge).map((request) => ({ ...request, events: chatOf(request) }))
      .sort((left, right) => left.events.localeCompare(right.events))).toEqual(CHATS.map((chat) => ({
      events: chat, classifiers: ["user_message_sentiment"], judge: { model: "judge-a" },
    })));
    // chat-2's log is unchanged, so only its declined rows are judged again.
    expect(requests.filter((request) => chatOf(request) === "chat-2" && !request.validateOnly && !request.judge)).toEqual([]);
    const grades = byId(CHATS);
    for (const chat of ["chat-1", "chat-2"]) expect(grades.get(chat)?.result?.classifications).toEqual([outcome, firstPrompt, judged]);
    // Tokens count the whole extra call, including the row it did not keep.
    expect(grades.get("chat-1")).toMatchObject({ inputTokens: 800, outputTokens: 50 });
    // chat-2 kept its earlier outcome, so this run paid only for its extra call.
    expect(grader.status().judgeTokens).toBe(850 + 650 + 200);
    expect(grades.get("chat-3")).toMatchObject({ status: "graded", result: { classifications: [outcome, firstPrompt, judgeless] } });
  });
});
