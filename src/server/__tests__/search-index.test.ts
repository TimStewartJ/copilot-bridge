import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import fsPromises, { utimes } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openDatabase, type DatabaseSync } from "../db.js";
import { createDocsIndex } from "../docs-index.js";
import { createDocsStore } from "../docs-store.js";
import { readLogFingerprint } from "../search-chat-log.js";
import { clearSearchIndex, createSearchChatStore } from "../search-chat-store.js";
import { createSearchIndex } from "../search-index.js";
import { createSessionMetaStore } from "../session-meta-store.js";
import { createSessionTitlesStore } from "../session-titles.js";
import { createTaskStore } from "../task-store.js";
import { createTestBus, makeTestDir, setupTestDb } from "./helpers.js";

const SENT_AT = "2026-09-01T10:00:00.000Z";

function event(type: string, id: string, content: string, timestamp: string, data: Record<string, unknown> = {}) {
  return { type, id, timestamp, data: { content, ...data } };
}

const message = (id: string, content: string) => event("user.message", id, content, SENT_AT);
const eventsPath = (copilotHome: string, sessionId: string) => join(copilotHome, "session-state", sessionId, "events.jsonl");
const toLines = (events: unknown[]) => events.map((item) => `${JSON.stringify(item)}\n`).join("");

function writeEvents(copilotHome: string, sessionId: string, events: unknown[]): void {
  mkdirSync(join(copilotHome, "session-state", sessionId), { recursive: true });
  writeFileSync(eventsPath(copilotHome, sessionId), toLines(events));
}

/** Gives a rewritten log a time of its own, however coarse the file system's clock is. */
async function rewriteEvents(copilotHome: string, sessionId: string, events: unknown[]): Promise<void> {
  writeEvents(copilotHome, sessionId, events);
  const later = new Date(Date.now() + 2_000);
  await utimes(eventsPath(copilotHome, sessionId), later, later);
}

type IndexDeps = Parameters<typeof createSearchIndex>[1];

function fixture(overrides: Partial<IndexDeps> = {}, db: DatabaseSync = setupTestDb(), copilotHome = makeTestDir("search-index")) {
  const bus = createTestBus();
  const taskStore = createTaskStore(db, bus);
  const sessionMetaStore = createSessionMetaStore(db);
  const sessionTitles = createSessionTitlesStore(db);
  const docsStore = createDocsStore(makeTestDir("search-docs"));
  const docsIndex = createDocsIndex(db, docsStore);
  docsIndex.reindex();
  const sessions: Array<{ sessionId: string; title?: string }> = [
    { sessionId: "11111111-1111-4111-8111-111111111111", title: "Archived launch chat" },
    { sessionId: "22222222-2222-4222-8222-222222222222", title: "Active chat" },
  ];
  const deps: IndexDeps = {
    copilotHome,
    taskStore,
    sessionMetaStore,
    sessionTitles,
    docsIndex,
    globalBus: bus,
    listSessionIds: async () => sessions.map((session) => session.sessionId),
    readSessionTitle: async (sessionId) => sessions.find((session) => session.sessionId === sessionId)?.title,
    // Waits end when the work does; these only have to outlast a loaded machine.
    catchUpMs: 60_000,
    firstIndexMs: 60_000,
    ...overrides,
  };
  const index = createSearchIndex(db, deps);
  const indexedId = (sessionId: string) => (db.prepare("SELECT id FROM search_chats WHERE sessionId = ?").get(sessionId) as { id: number } | undefined)?.id;
  return { bus, copilotHome, db, docsIndex, docsStore, index, indexedId, sessionMetaStore, sessions, sessionTitles, taskStore };
}

const request = {
  q: "needle",
  scope: "global" as const,
  taskId: "",
  sessionId: "",
  kind: "all" as const,
  limit: 20,
  offset: 0,
};
const chatRequest = { ...request, kind: "chat" as const };
/** Only what the index was told or already knows, as when the screen polls. */
const pollRequest = { ...chatRequest, refreshOnly: true };

describe("global search index", () => {
  it("groups only visible messages in global search, preserving Unicode snippets and exact event IDs", async () => {
    const { copilotHome, index, sessionMetaStore, sessions, taskStore } = fixture();
    writeEvents(copilotHome, sessions[0]!.sessionId, [
      event("user.message", "user-1", "Find the quoted launch needle", "2026-09-01T10:00:00.000Z"),
      event("assistant.message", "assistant-1", "needle\u2028separator\u2029tail", "2026-09-01T10:00:01.000Z"),
      event("tool.execution_complete", "tool-1", "needle must not be searchable", "2026-09-01T10:00:02.000Z", {
        toolCallId: "call-1",
        result: "needle tool output",
      }),
      event("user.message", "agent-1", "needle injected text", "2026-09-01T10:00:03.000Z", {
        source: "agent-task",
        parentAgentTaskId: "parent",
      }),
    ]);
    writeEvents(copilotHome, sessions[1]!.sessionId, []);
    sessionMetaStore.setArchived(sessions[0]!.sessionId, true);
    const task = taskStore.createTask("Needle deployment task");
    taskStore.updateTask(task.id, { notes: "Keep the launch needle documented", muted: true });
    taskStore.linkSession(task.id, sessions[0]!.sessionId);

    const result = await index.search(request);

    expect(result.coverage).toMatchObject({ state: "ready", indexedSessions: 2, totalSessions: 2, errors: [] });
    expect(result.chats.items).toHaveLength(1);
    expect(result.chats.items[0]).toMatchObject({
      sessionId: sessions[0]!.sessionId,
      archived: true,
      taskId: task.id,
      matchCount: 2,
    });
    expect(result.chats.items[0]!.matches.map((match) => match.sourceEventId).sort())
      .toEqual(["assistant-1", "user-1"]);
    expect(result.chats.items[0]!.matches.find((match) => match.sourceEventId === "assistant-1")?.snippet)
      .toBe("needle separator tail");
    expect(result.tasks.items).toMatchObject([{ taskId: task.id, archived: false }]);
    expect(JSON.stringify(result)).not.toContain("<mark>");
    expect(JSON.stringify(result)).not.toContain("tool output");
    expect(JSON.stringify(result)).not.toContain("injected text");
    await index.shutdown();
  });

  it("ranks a chat named for the query before chats that only mention it", async () => {
    const { copilotHome, index, sessions } = fixture();
    writeEvents(copilotHome, sessions[0]!.sessionId, []);
    writeEvents(copilotHome, sessions[1]!.sessionId, [
      event("user.message", "launch-1", "launch", "2026-09-01T10:00:00.000Z"),
    ]);
    const result = await index.search({ ...request, q: "launch", kind: "chat" });
    expect(result.chats.items.map((hit) => hit.sessionId)).toEqual([sessions[0]!.sessionId, sessions[1]!.sessionId]);
    await index.shutdown();
  });

  it("searches message text and titles when there are more chats than SQLite allows bound values", async () => {
    const { copilotHome, db, index, sessions } = fixture();
    writeEvents(copilotHome, sessions[0]!.sessionId, []);
    writeEvents(copilotHome, sessions[1]!.sessionId, [
      event("user.message", "launch-1", "launch", "2026-09-01T10:00:00.000Z"),
    ]);
    await index.search({ ...request, q: "launch", kind: "chat" });
    await index.waitForIdle();
    // Written straight into the index: indexing this many one by one ran past the test timeout.
    db.exec(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 33000)
      INSERT INTO search_chats(sessionId, title, complete) SELECT 'other-' || i, 'Other chat', 1 FROM n
    `);
    for (let i = 1; i <= 33_000; i++) sessions.push({ sessionId: `other-${i}`, title: "Other chat" });
    const result = await index.search({ ...request, q: "launch", kind: "chat", refreshOnly: true });
    expect(result.chats.total).toBe(2);
    expect(result.chats.items.map((hit) => hit.sessionId)).toEqual([sessions[0]!.sessionId, sessions[1]!.sessionId]);
    await index.shutdown();
  });

  it("supports quoted phrase keywords and strict task/session scopes", async () => {
    const { copilotHome, index, sessions, taskStore } = fixture();
    writeEvents(copilotHome, sessions[0]!.sessionId, [
      event("user.message", "phrase-1", "alpha exact phrase omega", "2026-09-01T10:00:00.000Z"),
    ]);
    writeEvents(copilotHome, sessions[1]!.sessionId, [
      event("user.message", "words-1", "exact unrelated phrase", "2026-09-01T10:00:00.000Z"),
      event("user.message", "words-2", "this one ends with exact", "2026-09-01T10:00:01.000Z"),
      event("user.message", "words-3", "phrase starts this one", "2026-09-01T10:00:02.000Z"),
    ]);
    const task = taskStore.createTask("Phrase task");
    taskStore.linkSession(task.id, sessions[0]!.sessionId);

    const phrase = await index.search({ ...request, q: "\"exact phrase\"", kind: "chat" });
    expect(phrase.chats.items.map((hit) => hit.sessionId)).toEqual([sessions[0]!.sessionId]);

    const taskScope = await index.search({
      ...request,
      scope: "task",
      taskId: task.id,
      q: "exact",
      kind: "chat",
    });
    expect(taskScope.chats.items.map((hit) => hit.sessionId)).toEqual([sessions[0]!.sessionId]);

    const sessionScope = await index.search({
      ...request,
      scope: "session",
      sessionId: sessions[1]!.sessionId,
      q: "exact",
    });
    expect(sessionScope.chats.items.map((hit) => hit.sessionId)).toEqual([sessions[1]!.sessionId]);
    expect(sessionScope.tasks).toEqual({ items: [], total: 0 });
    expect(sessionScope.docs).toEqual({ items: [], total: 0 });
    await index.shutdown();
  });

  it("uses session-scope offset and limit to page every matching message", async () => {
    const { copilotHome, index, sessions } = fixture();
    writeEvents(
      copilotHome,
      sessions[0]!.sessionId,
      Array.from({ length: 12 }, (_, messageIndex) =>
        event(
          "user.message",
          `match-${messageIndex}`,
          `needle message ${messageIndex}`,
          `2026-09-01T10:00:${String(messageIndex).padStart(2, "0")}.000Z`,
        )),
    );
    writeEvents(copilotHome, sessions[1]!.sessionId, []);

    const result = await index.search({
      ...request,
      scope: "session",
      sessionId: sessions[0]!.sessionId,
      kind: "chat",
      limit: 5,
      offset: 5,
    });

    expect(result.chats.total).toBe(1);
    expect(result.chats.items[0]!.matchCount).toBe(12);
    expect(result.chats.items[0]!.matches.map((match) => match.sourceEventId))
      .toEqual(["match-5", "match-6", "match-7", "match-8", "match-9"]);
    await index.shutdown();
  });

  it("limits messages to the date range, and chats found by title, tasks and docs to their last change", async () => {
    const { copilotHome, docsIndex, docsStore, index, sessions, taskStore } = fixture();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      writeEvents(copilotHome, sessions[0]!.sessionId, [
        event("user.message", "september", "needle in September", "2026-09-01T10:00:00.000Z"),
        event("user.message", "october", "needle in October", "2026-10-15T10:00:00.000Z"),
        event("user.message", "october-2", "needle again in October", "2026-10-16T10:00:00.000Z"),
      ]);
      sessions[1]!.title = "Needle planning";
      writeEvents(copilotHome, sessions[1]!.sessionId, [
        event("user.message", "plain", "nothing to find", "2026-09-02T10:00:00.000Z"),
      ]);
      vi.setSystemTime(new Date("2026-09-03T10:00:00.000Z"));
      taskStore.createTask("September needle task");
      docsStore.writePage("notes/september", "# September\n\nA needle page.");
      vi.setSystemTime(new Date("2026-10-20T10:00:00.000Z"));
      taskStore.createTask("October needle task");
      docsStore.writePage("notes/october", "# October\n\nA needle page.");
      docsIndex.reindex();
    } finally {
      vi.useRealTimers();
    }
    const october = { after: "2026-10-01T00:00:00.000Z", before: "2026-11-01T00:00:00.000Z" };

    const result = await index.search({ ...request, ...october });
    expect(result.chats.items.map((hit) => [hit.sessionId, hit.matchCount])).toEqual([[sessions[0]!.sessionId, 2]]);
    expect(result.chats.items[0]!.matches.map((match) => match.sourceEventId).sort()).toEqual(["october", "october-2"]);
    expect(result.tasks.items.map((hit) => hit.title)).toEqual(["October needle task"]);
    expect(result.docs.items.map((hit) => hit.path)).toEqual(["notes/october"]);
    expect(result.docs.total).toBe(1);

    const september = await index.search({ ...request, before: "2026-10-01T00:00:00.000Z" });
    expect(september.chats.items.map((hit) => [hit.sessionId, hit.matchCount]).sort())
      .toEqual([[sessions[0]!.sessionId, 1], [sessions[1]!.sessionId, 0]].sort());
    expect(september.tasks.items.map((hit) => hit.title)).toEqual(["September needle task"]);

    const page = await index.search({
      ...request, ...october, scope: "session", sessionId: sessions[0]!.sessionId, kind: "chat", limit: 1, offset: 1,
    });
    expect(page.chats.items[0]).toMatchObject({ matchCount: 2, matches: [{ sourceEventId: expect.stringMatching(/^october/) }] });

    const unbounded = await index.search(request);
    expect(unbounded.chats.total).toBe(2);
    expect(unbounded.tasks.total).toBe(2);
    await index.shutdown();
  });

  it("finds a chat whose words are in different messages, forms or order, and says which are missing", async () => {
    const { copilotHome, index, sessions } = fixture();
    writeEvents(copilotHome, sessions[0]!.sessionId, [
      message("spread-1", "The heaters were deployed on Monday."),
      message("spread-2", "Now the garden lanterns flicker."),
    ]);
    writeEvents(copilotHome, sessions[1]!.sessionId, [message("some-1", "A lantern for the porch")]);

    const result = await index.search({ ...chatRequest, q: "why did the lantern flicker after deploying" });
    expect(result.chats.items.map((hit) => [hit.sessionId, hit.missingWords])).toEqual([
      [sessions[0]!.sessionId, ["after"]],
      [sessions[1]!.sessionId, ["flicker", "after", "deploying"]],
    ]);
    expect(result.chats.items[0]!.matches.map((match) => match.sourceEventId)).toEqual(["spread-2", "spread-1"]);

    const all = await index.search({ ...chatRequest, q: "deploying lantern" });
    expect(all.chats.items[0]).toMatchObject({ sessionId: sessions[0]!.sessionId, matchCount: 2 });
    expect(all.chats.items[0]!.missingWords).toBeUndefined();
    expect((await index.search({ ...chatRequest, q: "- & ?" })).chats.total).toBe(0);
    await index.shutdown();
  });

  it("finds a new chat and a running chat's new message without checking every chat", async () => {
    const { bus, copilotHome, index, indexedId, sessions } = fixture();
    for (const { sessionId } of sessions) writeEvents(copilotHome, sessionId, [message(`${sessionId}-1`, "needle")]);
    await index.refreshAll();
    const before = indexedId(sessions[0]!.sessionId);

    const added = "33333333-3333-4333-8333-333333333333";
    sessions.push({ sessionId: added, title: "New chat" });
    writeEvents(copilotHome, added, [message("new-1", "lantern")]);
    appendFileSync(eventsPath(copilotHome, sessions[0]!.sessionId), toLines([message("grown", "lantern again")]));
    expect((await index.search({ ...pollRequest, q: "again" })).chats.total).toBe(0);
    bus.emit({ type: "session:busy", sessionId: sessions[0]!.sessionId });

    const result = await index.search({ ...pollRequest, q: "lantern" });
    expect(result.chats.items.map((hit) => hit.sessionId).sort()).toEqual([sessions[0]!.sessionId, added].sort());
    expect(result.coverage).toMatchObject({ state: "ready", indexedSessions: 3 });
    // The same row: only what the log gained was read.
    expect(indexedId(sessions[0]!.sessionId)).toBe(before);
    expect((await index.search({ ...pollRequest, scope: "session", sessionId: sessions[0]!.sessionId })).chats.items[0]!.matchCount).toBe(1);
    await index.shutdown();
  });

  it("reads a finished chat again for lines written after a search already looked", async () => {
    const { bus, copilotHome, index, sessions } = fixture();
    const { sessionId } = sessions[0]!;
    writeEvents(copilotHome, sessionId, [message("first", "ordinary")]);
    await index.refreshAll();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      bus.emit({ type: "session:idle", sessionId });
      expect((await index.search(pollRequest)).chats.total).toBe(0);
      appendFileSync(eventsPath(copilotHome, sessionId), toLines([message("late", "needle")]));
      vi.runAllTimers();
    } finally {
      vi.useRealTimers();
    }
    await index.waitForIdle();
    expect((await index.search(pollRequest)).chats.total).toBe(1);
    await index.shutdown();
  });

  it("does not index a chat no list shows when its turn ends", async () => {
    const hidden = "44444444-4444-4444-8444-444444444444";
    const { bus, copilotHome, index, indexedId, sessions } = fixture({ isListed: (sessionId) => sessionId !== hidden });
    writeEvents(copilotHome, sessions[0]!.sessionId, [message("shown", "needle")]);
    writeEvents(copilotHome, hidden, [message("hidden", "needle")]);
    bus.emit({ type: "session:busy", sessionId: hidden });
    expect((await index.search(chatRequest)).chats.items.map((hit) => hit.sessionId)).toEqual([sessions[0]!.sessionId]);
    expect(indexedId(hidden)).toBeUndefined();
    await index.shutdown();
  });

  it("keeps showing a chat that only grew, and hides one that was rewritten, until it is read again", async () => {
    const { copilotHome, index, sessions } = fixture({ catchUpMs: 0 });
    for (const { sessionId } of sessions) writeEvents(copilotHome, sessionId, [message(`${sessionId}-1`, "needle"), message(`${sessionId}-2`, "more")]);
    await index.refreshAll();

    appendFileSync(eventsPath(copilotHome, sessions[0]!.sessionId), toLines([message("grown", "lantern")]));
    await rewriteEvents(copilotHome, sessions[1]!.sessionId, [message("replaced", `lantern ${"x".repeat(500)}`)]);
    const result = await index.search(pollRequest);
    expect(result.chats).toMatchObject({ total: 1, items: [{ sessionId: sessions[0]!.sessionId }] });

    await index.waitForIdle();
    expect((await index.search(pollRequest)).chats.total).toBe(1);
    expect((await index.search({ ...pollRequest, q: "lantern" })).chats.total).toBe(2);
    await index.shutdown();
  });

  it.each([
    { change: "rewritten", events: [message("new-1", "replacement text")] },
    { change: "cut short", events: [message("kept", "ordinary")] },
    { change: "rewritten without changing its length", events: [message("kept", "ordinary"), message("old-1", "stale noodle")] },
  ])("forgets the text of a log that was $change", async ({ events }) => {
    const { copilotHome, index, sessions } = fixture({ checkIntervalMs: 0 });
    const { sessionId } = sessions[0]!;
    writeEvents(copilotHome, sessionId, [message("kept", "ordinary"), message("old-1", "stale needle")]);
    expect((await index.search(chatRequest)).chats.total).toBe(1);

    await rewriteEvents(copilotHome, sessionId, events);
    expect((await index.search(chatRequest)).chats.total).toBe(0);
    await index.waitForIdle();
    expect((await index.search(chatRequest)).chats.total).toBe(0);
    expect((await index.search({ ...chatRequest, q: "ordinary OR replacement" })).chats.total).toBe(1);
    await index.shutdown();
  });

  it("reads a chat from the start after its history was cut, even if its last lines are the same", async () => {
    const { bus, copilotHome, index, sessions } = fixture();
    const { sessionId } = sessions[0]!;
    const ending = message("ending", "y".repeat(5_000));
    writeEvents(copilotHome, sessionId, [message("old-1", "stale needle"), ending]);
    expect((await index.search(chatRequest)).chats.total).toBe(1);

    await rewriteEvents(copilotHome, sessionId, [message("old-1", "stale noodle"), ending, message("after", "later")]);
    bus.emit({ type: "session:history-truncated", sessionId });
    expect((await index.search(pollRequest)).chats.total).toBe(0);
    expect((await index.search({ ...pollRequest, q: "noodle" })).chats.total).toBe(1);
    await index.shutdown();
  });

  it("does not lose a history cut that arrives while the chat is being read", async () => {
    let onRead: (() => void) | undefined;
    const { bus, copilotHome, index, sessions } = fixture({
      readSessionTitle: async () => { onRead?.(); onRead = undefined; return "Chat"; },
    });
    const { sessionId } = sessions[0]!;
    const ending = message("ending", "y".repeat(5_000));
    writeEvents(copilotHome, sessionId, [message("old-1", "stale needle"), ending]);
    await index.refreshAll();
    writeEvents(copilotHome, sessionId, [message("old-1", "stale noodle"), ending, message("after", "later")]);
    bus.emit({ type: "session:busy", sessionId });
    onRead = () => bus.emit({ type: "session:history-truncated", sessionId });
    await index.search(pollRequest);
    expect((await index.search(pollRequest)).chats.total).toBe(0);
    expect((await index.search({ ...pollRequest, q: "noodle" })).chats.total).toBe(1);
    await index.shutdown();
  });

  it("drops a match that is read anew while its page is being checked", async () => {
    const { copilotHome, index, sessions } = fixture({ catchUpMs: 0 });
    const { sessionId } = sessions[0]!;
    writeEvents(copilotHome, sessionId, [message("old", "needle")]);
    await index.refreshAll();
    const originalStat = fsPromises.stat;
    let intercepted = false;
    try {
      fsPromises.stat = (async (...args: Parameters<typeof originalStat>) => {
        const before = await originalStat(...args);
        if (!intercepted && args[0] === eventsPath(copilotHome, sessionId)) {
          intercepted = true;
          await rewriteEvents(copilotHome, sessionId, [message("new", "different")]);
          await index.refreshAll();
        }
        return before;
      }) as typeof originalStat;
      syncBuiltinESMExports();
      expect((await index.search(pollRequest)).chats.items).toEqual([]);
    } finally {
      fsPromises.stat = originalStat;
      syncBuiltinESMExports();
    }
    expect(intercepted).toBe(true);
    await index.shutdown();
  });

  it("removes chats that left the list, and one whose log is gone", async () => {
    const { copilotHome, db, index, sessions } = fixture();
    for (const { sessionId } of sessions) writeEvents(copilotHome, sessionId, [message(`${sessionId}-1`, "needle")]);
    await index.refreshAll();
    const [gone] = sessions.splice(0, 1);
    expect((await index.search(pollRequest)).chats.total).toBe(1);
    rmSync(eventsPath(copilotHome, sessions[0]!.sessionId));
    expect((await index.search(pollRequest)).chats.total).toBe(0);

    await index.refreshAll();
    expect(db.prepare("SELECT count(*) AS total FROM search_messages").get()).toEqual({ total: 0 });
    expect(db.prepare("SELECT count(*) AS total FROM search_chats WHERE sessionId = ?").get(gone!.sessionId)).toEqual({ total: 0 });
    expect((await index.search({ ...pollRequest, q: "active" })).chats.total).toBe(1);
    await index.shutdown();
  });

  it("numbers pages by the chats that are still valid", async () => {
    const { copilotHome, index, sessions } = fixture({ catchUpMs: 0 });
    sessions.length = 0;
    for (let n = 0; n < 5; n += 1) {
      const sessionId = `aaaaaaaa-1111-4111-8111-${String(n).padStart(12, "0")}`;
      sessions.push({ sessionId });
      // Equally good matches come newest first.
      writeEvents(copilotHome, sessionId, [event("user.message", `${n}`, "needle", `2026-09-0${5 - n}T10:00:00.000Z`)]);
    }
    await index.refreshAll();
    rmSync(eventsPath(copilotHome, sessions[0]!.sessionId));
    rmSync(eventsPath(copilotHome, sessions[3]!.sessionId));

    const pages = [];
    for (const offset of [0, 2]) pages.push((await index.search({ ...pollRequest, limit: 2, offset })).chats.items.map((hit) => hit.sessionId));
    expect(pages).toEqual([[sessions[1]!.sessionId, sessions[2]!.sessionId], [sessions[4]!.sessionId]]);
    await index.shutdown();
  });

  it("reports a broken log without losing the others, and waits for a line still being written", async () => {
    const { copilotHome, index, sessions } = fixture({ checkIntervalMs: 0 });
    writeEvents(copilotHome, sessions[0]!.sessionId, []);
    writeFileSync(eventsPath(copilotHome, sessions[0]!.sessionId), '{"broken":\n');
    const [start, end] = [toLines([message("whole", "needle")]), toLines([message("split", "lantern")])];
    writeEvents(copilotHome, sessions[1]!.sessionId, []);
    writeFileSync(eventsPath(copilotHome, sessions[1]!.sessionId), start + end.slice(0, 30));

    const result = await index.search(chatRequest);
    expect(result.chats.items.map((hit) => hit.sessionId)).toEqual([sessions[1]!.sessionId]);
    expect(result.coverage).toMatchObject({ state: "partial", reconciling: false, indexedSessions: 1, totalSessions: 2 });
    expect(result.coverage.errors).toEqual([expect.stringContaining(sessions[0]!.sessionId)]);

    appendFileSync(eventsPath(copilotHome, sessions[1]!.sessionId), end.slice(30));
    writeFileSync(eventsPath(copilotHome, sessions[0]!.sessionId), "");
    await index.refreshAll();
    const repaired = await index.search({ ...pollRequest, q: "lantern" });
    expect(repaired.chats.items.map((hit) => [hit.sessionId, hit.matchCount])).toEqual([[sessions[1]!.sessionId, 1]]);
    expect(repaired.coverage).toMatchObject({ state: "ready", errors: [] });
    await index.shutdown();
  });

  it("follows a rename at once, and keeps the last title of a chat that lost its name", async () => {
    const { bus, copilotHome, index, sessions, sessionTitles } = fixture();
    for (const { sessionId } of sessions) writeEvents(copilotHome, sessionId, [message(`${sessionId}-1`, "ordinary")]);
    await index.refreshAll();
    sessionTitles.setTitle(sessions[0]!.sessionId, "Renamed lantern");
    bus.emit({ type: "session:title", sessionId: sessions[0]!.sessionId });
    expect((await index.search({ ...pollRequest, q: "lantern" })).chats.items).toMatchObject([{ title: "Renamed lantern", matches: [] }]);
    expect((await index.search({ ...pollRequest, q: "launch" })).chats.total).toBe(0);

    delete sessions[1]!.title;
    await index.refreshAll();
    expect((await index.search({ ...pollRequest, q: "active" })).chats.items).toMatchObject([{ title: "Active chat" }]);
    await index.shutdown();
  });

  it("answers with what it has while a new index is still being built", async () => {
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const { copilotHome, index, sessions } = fixture({ firstIndexMs: 0, catchUpMs: 0, yieldControl: () => paused });
    for (const { sessionId } of sessions) writeEvents(copilotHome, sessionId, [message(`${sessionId}-1`, "needle")]);
    const first = await index.search(chatRequest);
    expect(first.coverage).toMatchObject({ state: "indexing", reconciling: true, totalSessions: 2 });
    release();
    await index.waitForIdle();
    const later = await index.search(pollRequest);
    expect(later.chats.total).toBe(2);
    expect(later.coverage).toMatchObject({ state: "ready", reconciling: false, indexedSessions: 2 });
    await index.shutdown();
  });

  it("serves docs and current task text without awaiting a paused chat read", async () => {
    let release!: () => void;
    let reached!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const reachedPause = new Promise<void>((resolve) => { reached = resolve; });
    const { copilotHome, docsIndex, docsStore, index, sessions, taskStore } = fixture({
      yieldControl: async () => { reached(); await paused; },
    });
    docsStore.writePage("notes/nonblocking", "# Nonblocking\n\nDocs remain searchable.");
    docsIndex.reindex();
    const task = taskStore.createTask("Obsolete needle");
    writeEvents(copilotHome, sessions[0]!.sessionId, [message("one", "chat")]);
    const reading = index.refreshAll();
    await reachedPause;

    const docs = await index.search({ ...request, q: "nonblocking", kind: "doc" });
    expect(docs.docs.items.map((item) => item.path)).toEqual(["notes/nonblocking"]);
    taskStore.updateTask(task.id, { title: "Current marker", notes: "Updated details" });
    expect((await index.search({ ...request, kind: "task" })).tasks.total).toBe(0);
    expect((await index.search({ ...request, q: "marker", kind: "task" })).tasks.items)
      .toMatchObject([{ taskId: task.id, title: "Current marker", snippet: "Current marker" }]);

    const shutdown = index.shutdown();
    release();
    await Promise.all([reading, shutdown]);
    await expect(index.search(request)).rejects.toThrow("shut down");
  });

  it("continues a long log where a restart interrupted it", async () => {
    let shutdown: Promise<void> | undefined;
    const first = fixture({ yieldControl: async () => { shutdown ??= first.index.shutdown(); } });
    const { sessionId } = first.sessions[0]!;
    // Longer than one segment, so the restart falls between two of them.
    const filler = event("tool.execution_complete", "tool", "", SENT_AT, { result: "z".repeat(5 * 1024 * 1024) });
    writeEvents(first.copilotHome, sessionId, [message("early", "needle one"), filler, message("late", "needle two")]);
    first.sessions.length = 1;
    first.bus.emit({ type: "session:busy", sessionId });
    await first.index.search(pollRequest);
    await shutdown;
    const interruptedId = first.indexedId(sessionId);
    expect(first.db.prepare("SELECT count(*) AS total FROM search_messages").get()).toEqual({ total: 1 });

    const second = fixture({}, first.db, first.copilotHome);
    second.sessions.length = 1;
    const result = await second.index.search(chatRequest);
    expect(result.chats.items).toMatchObject([{ matchCount: 2 }]);
    expect(second.indexedId(sessionId)).toBe(interruptedId);
    await second.index.shutdown();
  });

  /** The index before this one, holding text the logs do not, to show where it came from. */
  async function writePreviousIndex(db: DatabaseSync, copilotHome: string, chats: Array<{ sessionId: string; title: string; text?: string }>) {
    db.exec(`
      CREATE TABLE search_indexed_sessions (
        sessionId TEXT PRIMARY KEY, size INTEGER NOT NULL, mtimeMs REAL NOT NULL, ctimeMs REAL NOT NULL DEFAULT -1,
        digest TEXT NOT NULL, indexedAt TEXT NOT NULL, lastMessageAt TEXT
      );
      CREATE VIRTUAL TABLE search_chat_titles USING fts5(sessionId UNINDEXED, title);
      CREATE VIRTUAL TABLE search_chat_messages USING fts5(
        sessionId UNINDEXED, sourceEventId UNINDEXED, role UNINDEXED, timestamp UNINDEXED, content
      );
      CREATE TABLE search_index_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO search_index_state VALUES ('coordination-v1', '1');
    `);
    for (const { sessionId, title, text } of chats) {
      const log = await readLogFingerprint(eventsPath(copilotHome, sessionId));
      db.prepare("INSERT INTO search_indexed_sessions VALUES (?, ?, ?, ?, '', '', NULL)")
        .run(sessionId, log?.size ?? -1, log?.mtimeMs ?? -1, log?.ctimeMs ?? -1);
      db.prepare("INSERT INTO search_chat_titles VALUES (?, ?)").run(sessionId, title);
      if (text) db.prepare("INSERT INTO search_chat_messages VALUES (?, ?, 'user', ?, ?)").run(sessionId, `${sessionId}-1`, SENT_AT, text);
    }
  }
  const previousTables = (db: DatabaseSync) => (db.prepare("SELECT count(*) AS total FROM sqlite_master WHERE name = 'search_chat_messages'").get() as { total: number }).total;

  it("takes over the previous index, reading only the logs that changed since", async () => {
    const { copilotHome, db, index, sessions } = fixture();
    const noLog = "55555555-5555-4555-8555-555555555555";
    sessions.push({ sessionId: noLog, title: "Only a lantern title" });
    for (const { sessionId } of sessions.slice(0, 2)) writeEvents(copilotHome, sessionId, [message(`${sessionId}-1`, "needle")]);
    await writePreviousIndex(db, copilotHome, sessions.map(({ sessionId, title }) => ({
      sessionId, title: title!, ...(sessionId === noLog ? {} : { text: "carried over" }),
    })));
    await rewriteEvents(copilotHome, sessions[1]!.sessionId, [message("changed", "changed needle")]);

    await index.refreshAll();
    const carried = await index.search({ ...pollRequest, q: "carried" });
    expect(carried.chats.items).toMatchObject([{ sessionId: sessions[0]!.sessionId, matches: [{ timestamp: SENT_AT }] }]);
    expect((await index.search(pollRequest)).chats.items.map((hit) => hit.sessionId)).toEqual([sessions[1]!.sessionId]);
    expect((await index.search({ ...pollRequest, q: "lantern" })).chats.total).toBe(1);
    expect(previousTables(db)).toBe(0);

    // A chat taken over grows like any other.
    appendFileSync(eventsPath(copilotHome, sessions[0]!.sessionId), toLines([message("grown", "lantern")]));
    await index.refreshAll();
    expect((await index.search({ ...pollRequest, q: "carried lantern" })).chats.items[0]!.missingWords).toBeUndefined();
    await index.shutdown();
  });

  it("reads the logs instead when the previous index labels messages the old way", async () => {
    const { copilotHome, db, index, sessions } = fixture();
    const { sessionId } = sessions[0]!;
    writeEvents(copilotHome, sessionId, [message("one", "needle")]);
    await writePreviousIndex(db, copilotHome, [{ sessionId, title: "Chat", text: "carried over" }]);
    db.exec("DELETE FROM search_index_state");
    await index.refreshAll();
    expect((await index.search({ ...pollRequest, q: "carried" })).chats.total).toBe(0);
    expect((await index.search(pollRequest)).chats.total).toBe(1);
    expect(previousTables(db)).toBe(0);
    await index.shutdown();
  });

  it("finishes taking over the previous index after a restart in the middle", async () => {
    let shutdown: Promise<void> | undefined;
    const first = fixture({ yieldControl: async () => { if (first.indexedId(first.sessions[0]!.sessionId)) shutdown ??= first.index.shutdown(); } });
    const { copilotHome, db, sessions } = first;
    for (let n = 0; n < 40; n += 1) sessions.push({ sessionId: `aaaaaaaa-1111-4111-8111-${String(n).padStart(12, "0")}`, title: "Chat" });
    for (const { sessionId } of sessions) writeEvents(copilotHome, sessionId, [message(`${sessionId}-1`, "needle")]);
    // The first chat is the newest, so it is in the part taken over before the restart.
    await rewriteEvents(copilotHome, sessions[0]!.sessionId, [message("newest", "needle")]);
    await writePreviousIndex(db, copilotHome, sessions.map(({ sessionId }) => ({ sessionId, title: "Chat", text: "carried over" })));
    await first.index.refreshAll();
    await shutdown;
    expect(previousTables(db)).toBe(1);

    const second = fixture({}, db, copilotHome);
    second.sessions.splice(0, 2, ...sessions);
    await second.index.refreshAll();
    expect((await second.index.search({ ...pollRequest, q: "carried" })).chats.total).toBe(sessions.length);
    expect(previousTables(db)).toBe(0);
    await second.index.shutdown();
  });

  it("builds the index again from the chats on disk after it was cleared", async () => {
    const { copilotHome, db, index, sessions } = fixture();
    writeEvents(copilotHome, sessions[0]!.sessionId, [message("kept-1", "needle")]);
    expect((await index.search(chatRequest)).chats.total).toBe(1);
    await index.shutdown();

    clearSearchIndex(db);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'search!_%' ESCAPE '!'").all()).toEqual([]);
    const rebuilt = fixture({}, db, copilotHome);
    expect((await rebuilt.index.search(chatRequest)).chats.total).toBe(1);
    await rebuilt.index.shutdown();
  });

  it("saves a chat it has looked up even when another process tries to write in between", () => {
    const dataDir = makeTestDir("search-two-writers");
    const db = openDatabase(dataDir);
    const other = openDatabase(dataDir);
    try {
      other.exec("PRAGMA busy_timeout = 0; CREATE TABLE other_work (id INTEGER)");
      const store = createSearchChatStore(db);
      store.transaction(() => {
        expect(store.get("chat")).toBeUndefined();
        try {
          other.exec("INSERT INTO other_work VALUES (1)");
        } catch {
          // Turned away while the index writes; the job runner waits its turn instead.
        }
        store.insertWhole("chat", "New chat");
      });
      expect(store.get("chat")).toMatchObject({ title: "New chat", complete: 1 });
    } finally {
      other.close();
      db.close();
    }
  });

  it("reuses what it indexed after the database is reopened", async () => {
    const dataDir = makeTestDir("search-persistence-db");
    const first = fixture({}, openDatabase(dataDir));
    const { sessionId } = first.sessions[0]!;
    writeEvents(first.copilotHome, sessionId, [message("persisted-1", "persistent needle")]);
    await first.index.search(chatRequest);
    const id = first.indexedId(sessionId);
    await first.index.shutdown();
    first.db.close();

    const second = fixture({}, openDatabase(dataDir), first.copilotHome);
    expect((await second.index.search(chatRequest)).chats.total).toBe(1);
    expect(second.indexedId(sessionId)).toBe(id);
    await second.index.shutdown();
    second.db.close();
  });
});
