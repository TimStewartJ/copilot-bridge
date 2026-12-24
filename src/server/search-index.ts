import { open } from "node:fs/promises";
import { join } from "node:path";
import type {
  BridgeSearchRequest,
  BridgeSearchResponse,
  SearchChatHit,
  SearchDocHit,
  SearchMessageMatch,
  SearchTaskHit,
} from "../shared/search.js";
import { meaningfulSearchTerms } from "../shared/search-terms.js";
import type { DatabaseSync } from "./db.js";
import { runImmediateTransaction } from "./db-transaction.js";
import type { DocsIndex } from "./docs-index.js";
import type { GlobalBus } from "./global-bus.js";
import {
  continuesFrom,
  isMissingFile,
  readLogFingerprint,
  readLogSegments,
  type LogFingerprint,
} from "./search-chat-log.js";
import { createChatMatcher, type RankedChat, type TimeRange } from "./search-chat-match.js";
import { createSearchChatStore, type IndexedChat } from "./search-chat-store.js";
import { importLegacyChatIndex } from "./search-legacy-import.js";
import { createPlainSearchSnippet, parseSearchQuery } from "./search-query.js";
import type { SessionMetaStore } from "./session-meta-store.js";
import type { SessionTitlesStore } from "./session-titles.js";
import type { Task, TaskStore } from "./task-store.js";

const CHECK_BATCH_SIZE = 32;
const REMOVAL_BATCH_SIZE = 25;
const CHAT_MATCHES_PER_SESSION = 5;
const UNTITLED_CHAT = "Untitled chat";
/** The CLI writes a turn's last lines a moment after the turn ends. */
const LOG_FLUSH_DELAY_MS = 1_000;

interface SearchIndexDeps {
  copilotHome: string;
  taskStore: TaskStore;
  sessionMetaStore: SessionMetaStore;
  sessionTitles: SessionTitlesStore;
  docsIndex?: DocsIndex;
  /** Tells the index which chats changed; without it only the full check notices. */
  globalBus?: GlobalBus;
  listSessionIds: () => Promise<string[]>;
  /** False for chats no list shows; their events must not put them in the index. */
  isListed?: (sessionId: string) => boolean;
  /** The chat's own title, for one the Bridge has not named. */
  readSessionTitle?: (sessionId: string) => Promise<string | undefined>;
  yieldControl?: () => Promise<void>;
  recordSpan?: (name: string, duration: number, metadata: Record<string, unknown>) => void;
  /** A search starts a check of every chat when the last one is older than this. */
  checkIntervalMs?: number;
  /** How long a search waits for chats that just changed. */
  catchUpMs?: number;
  /** How long the very first search waits for an index to search. */
  firstIndexMs?: number;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isSameLog(chat: IndexedChat, source: LogFingerprint | null): boolean {
  if (!source) return chat.size === -1;
  return chat.size === source.size && chat.mtimeMs === source.mtimeMs && chat.ctimeMs === source.ctimeMs && chat.ino === source.ino;
}

/** Whether the log may only have grown; `continuesFrom` rules out one cut short and regrown. */
function mayContinue(chat: IndexedChat, source: LogFingerprint): boolean {
  if (chat.ino !== source.ino) return false;
  return chat.complete ? source.size > chat.size : source.size >= chat.position;
}

function isInDateRange(value: string | undefined, request: BridgeSearchRequest): boolean {
  if (!request.after && !request.before) return true;
  const time = Date.parse(value ?? "");
  if (!Number.isFinite(time)) return false;
  return (!request.after || time >= Date.parse(request.after))
    && (!request.before || time < Date.parse(request.before));
}

function requestedRange(request: BridgeSearchRequest): TimeRange | undefined {
  if (!request.after && !request.before) return undefined;
  return {
    ...(request.after ? { after: Date.parse(request.after) } : {}),
    ...(request.before ? { before: Date.parse(request.before) } : {}),
  };
}

export function createSearchIndex(db: DatabaseSync, deps: SearchIndexDeps) {
  const store = createSearchChatStore(db);
  const matcher = createChatMatcher(db);
  db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS search_tasks USING fts5(taskId UNINDEXED, title, notes)");

  const checkIntervalMs = deps.checkIntervalMs ?? 60_000;
  const catchUpMs = deps.catchUpMs ?? 250;
  const firstIndexMs = deps.firstIndexMs ?? 2_000;
  const isListed = deps.isListed ?? (() => true);

  // Chats someone is waiting for, and chats a full check found changed. One worker takes both.
  const urgent = new Set<string>();
  const backlog = new Set<string>();
  const runningChats = new Set<string>();
  const settlingChats = new Map<string, ReturnType<typeof setTimeout>>();
  const rewrittenChats = new Set<string>();
  const chatErrors = new Map<string, string>();
  const waiters = new Set<() => void>();
  let generalError: string | undefined;
  let checkRequested = false;
  let lastCheckAt: number | undefined;
  let importPending = true;
  let refreshing: string | undefined;
  let working: Promise<void> | undefined;
  let stopped = false;

  const eventsPath = (sessionId: string) => join(deps.copilotHome, "session-state", sessionId, "events.jsonl");

  async function yieldControl(): Promise<void> {
    if (deps.yieldControl) await deps.yieldControl();
    else await new Promise<void>((resolve) => setImmediate(resolve));
  }

  async function resolveTitle(sessionId: string, indexedTitle: string | undefined): Promise<string> {
    return deps.sessionTitles.getTitle(sessionId)?.trim()
      || (await deps.readSessionTitle?.(sessionId))?.trim()
      || indexedTitle
      || UNTITLED_CHAT;
  }

  /** Brings one chat up to date, reading only what its log gained when it has only grown. */
  async function refreshChat(sessionId: string): Promise<void> {
    // Taken before the first wait, so a history cut that arrives later is left for the next read.
    if (rewrittenChats.delete(sessionId)) store.invalidate(sessionId);
    const indexed = store.get(sessionId);
    const [source, title] = await Promise.all([
      readLogFingerprint(eventsPath(sessionId)),
      resolveTitle(sessionId, indexed?.title),
    ]);
    if (stopped) return;
    if (!source) {
      if (!indexed || indexed.size !== -1 || !indexed.complete || indexed.title !== title) {
        store.transaction(() => store.insertWhole(sessionId, title));
      }
      return;
    }
    if (indexed?.complete && isSameLog(indexed, source)) {
      if (indexed.title !== title) store.finish(indexed, source, title);
      return;
    }

    const file = await open(eventsPath(sessionId));
    try {
      const { size, mtimeMs, ctimeMs, ino } = await file.stat();
      const opened = { size, mtimeMs, ctimeMs, ino };
      const continues = indexed && mayContinue(indexed, opened) && await continuesFrom(file, indexed);
      if (stopped) return;
      const chat = continues ? indexed : store.restart(sessionId, title, ino);
      for await (const { messages, ...read } of readLogSegments(file, chat.position, size)) {
        if (stopped) return;
        store.append(chat, messages, read);
        await yieldControl();
        if (stopped) return;
      }
      store.finish(chat, opened, title);
    } finally {
      await file.close();
    }
  }

  async function refreshReporting(sessionId: string): Promise<void> {
    refreshing = sessionId;
    try {
      await refreshChat(sessionId);
      chatErrors.delete(sessionId);
    } catch (error) {
      // A log deleted while it was being read is settled by the next check.
      if (!isMissingFile(error)) chatErrors.set(sessionId, `chat ${sessionId}: ${errorText(error)}`);
    } finally {
      refreshing = undefined;
    }
  }

  function takeFirst(queue: Set<string>): string | undefined {
    const [first] = queue;
    if (first !== undefined) queue.delete(first);
    return first;
  }

  function notifyWaiters(): void {
    for (const waiter of [...waiters]) waiter();
  }

  /** Also called between the steps of longer work, so a waiting search does not wait for that. */
  async function refreshUrgent(): Promise<void> {
    while (!stopped) {
      const sessionId = takeFirst(urgent);
      if (sessionId === undefined) break;
      await refreshReporting(sessionId);
    }
    notifyWaiters();
  }

  async function checkAllChats(): Promise<void> {
    const startedAt = performance.now();
    let sessionIds: string[];
    try {
      sessionIds = await deps.listSessionIds();
      generalError = undefined;
    } catch (error) {
      generalError = `chat catalog: ${errorText(error)}`;
      return;
    }
    if (stopped) return;
    const listed = new Set(sessionIds);
    const indexed = new Map(store.list().map((chat) => [chat.sessionId, chat]));
    const removed = [...indexed.values()].filter((chat) => !listed.has(chat.sessionId));
    for (let start = 0; start < removed.length; start += REMOVAL_BATCH_SIZE) {
      store.remove(removed.slice(start, start + REMOVAL_BATCH_SIZE));
      await yieldControl();
      if (stopped) return;
    }
    for (const sessionId of chatErrors.keys()) if (!listed.has(sessionId)) chatErrors.delete(sessionId);

    const changed: Array<{ sessionId: string; modifiedAt: number }> = [];
    for (let start = 0; start < sessionIds.length; start += CHECK_BATCH_SIZE) {
      await Promise.all(sessionIds.slice(start, start + CHECK_BATCH_SIZE).map(async (sessionId) => {
        const chat = indexed.get(sessionId);
        try {
          const source = await readLogFingerprint(eventsPath(sessionId));
          const title = await resolveTitle(sessionId, chat?.title);
          if (!chat?.complete || !isSameLog(chat, source) || chat.title !== title) {
            changed.push({ sessionId, modifiedAt: source?.mtimeMs ?? 0 });
          } else {
            chatErrors.delete(sessionId);
          }
        } catch (error) {
          chatErrors.set(sessionId, `chat ${sessionId}: ${errorText(error)}`);
        }
      }));
      await refreshUrgent();
      if (stopped) return;
    }
    // Newest first: while a large index is being built, the likeliest chats are found soonest.
    changed.sort((a, b) => b.modifiedAt - a.modifiedAt);
    for (const { sessionId } of changed) backlog.add(sessionId);
    lastCheckAt = performance.now();
    deps.recordSpan?.("search.check", Math.round(lastCheckAt - startedAt), {
      chats: sessionIds.length, removed: removed.length, changed: changed.length,
    });
  }

  async function importPreviousIndex(): Promise<void> {
    if (!importPending) return;
    importPending = false;
    const startedAt = performance.now();
    const before = store.countComplete();
    try {
      await importLegacyChatIndex(db, store, {
        isListed,
        eventsPath,
        isStopped: () => stopped,
        betweenSlices: async () => {
          await yieldControl();
          await refreshUrgent();
        },
      });
    } catch (error) {
      console.error("[search] Could not reuse the previous index; reading the chat logs instead:", error);
    }
    const imported = store.countComplete() - before;
    if (imported > 0) deps.recordSpan?.("search.import", Math.round(performance.now() - startedAt), { imported });
  }

  const hasWork = () => urgent.size > 0 || backlog.size > 0 || checkRequested;

  async function work(): Promise<void> {
    while (!stopped && hasWork()) {
      await refreshUrgent();
      if (stopped) return;
      if (checkRequested) {
        checkRequested = false;
        try {
          await importPreviousIndex();
          await checkAllChats();
        } catch (error) {
          generalError = `chat check: ${errorText(error)}`;
        }
      } else {
        const sessionId = takeFirst(backlog);
        if (sessionId !== undefined) await refreshReporting(sessionId);
      }
      if (!stopped && lastCheckAt !== undefined && backlog.size === 0) store.markBuilt();
      notifyWaiters();
      await yieldControl();
    }
  }

  function startWork(): void {
    if (stopped || working || !hasWork()) return;
    working = work().finally(() => {
      working = undefined;
      startWork();
      notifyWaiters();
    });
  }

  /** Resolves once `isReady`, or after `limitMs` with whatever is indexed by then. */
  async function waitUntil(isReady: () => boolean, limitMs: number): Promise<void> {
    if (isReady() || stopped) return;
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        waiters.delete(check);
        resolve();
      };
      const check = () => { if (isReady() || stopped) finish(); };
      const timer = setTimeout(finish, limitMs);
      waiters.add(check);
    });
  }

  function refreshSoon(sessionId: string): void {
    clearTimeout(settlingChats.get(sessionId));
    const timer = setTimeout(() => {
      settlingChats.delete(sessionId);
      urgent.add(sessionId);
      startWork();
    }, LOG_FLUSH_DELAY_MS);
    timer.unref();
    settlingChats.set(sessionId, timer);
  }

  const unsubscribe = deps.globalBus?.subscribe(({ type, sessionId }) => {
    if (!sessionId || !isListed(sessionId)) return;
    if (type === "session:busy") runningChats.add(sessionId);
    if (type === "session:idle") runningChats.delete(sessionId);
    if (type === "session:history-truncated") rewrittenChats.add(sessionId);
    if (type === "session:idle" || type === "session:title" || type === "session:reset" || type === "session:history-truncated") {
      refreshSoon(sessionId);
    }
  });

  /** Checks every chat in the background and resolves when the index is up to date. */
  function refreshAll(): Promise<void> {
    if (stopped) return Promise.reject(new Error("Search index is shut down"));
    checkRequested = true;
    startWork();
    return waitForIdle();
  }

  /** Chats no check has seen yet; before the first check all are, and it takes them in order. */
  function queueNewChats(sessionIds: readonly string[]): void {
    if (lastCheckAt === undefined || store.countComplete() >= sessionIds.length) return;
    const indexed = store.listCompleteIds();
    for (const sessionId of sessionIds) {
      if (!indexed.has(sessionId) && !backlog.has(sessionId) && !chatErrors.has(sessionId)) urgent.add(sessionId);
    }
  }

  async function catchUp(request: BridgeSearchRequest, sessionIds: readonly string[]): Promise<void> {
    queueNewChats(sessionIds);
    // Settling chats keep their timer: their last lines may be written after this look at them.
    const recent = [...runningChats, ...settlingChats.keys(), ...(request.scope === "session" ? [request.sessionId!] : [])];
    for (const sessionId of recent) if (isListed(sessionId)) urgent.add(sessionId);
    const isFirst = store.countComplete() === 0;
    const isStale = lastCheckAt === undefined || performance.now() - lastCheckAt >= checkIntervalMs || chatErrors.size > 0;
    if (!request.refreshOnly && isStale) checkRequested = true;
    startWork();
    if (isFirst && !request.refreshOnly) await waitUntil(() => !working && !hasWork(), firstIndexMs);
    else await waitUntil(() => urgent.size === 0 && refreshing === undefined, catchUpMs);
  }

  /** Whether what is indexed is still in the chat's log; a log that only grew still has it all. */
  async function isStillTrue({ id, sessionId }: RankedChat): Promise<boolean> {
    const chat = store.get(sessionId);
    if (!chat?.complete || chat.id !== id || rewrittenChats.has(sessionId)) return false;
    try {
      const source = await readLogFingerprint(eventsPath(sessionId));
      if (isSameLog(chat, source)) return true;
      urgent.add(sessionId);
      if (!source || !mayContinue(chat, source)) return false;
      const file = await open(eventsPath(sessionId));
      try {
        return await continuesFrom(file, chat);
      } finally {
        await file.close();
      }
    } catch (error) {
      if (!isMissingFile(error)) chatErrors.set(sessionId, `chat ${sessionId}: ${errorText(error)}`);
      return false;
    }
  }

  /** The requested page of the ranked chats, counting only chats whose text is still there. */
  async function takeValidPage(ranked: readonly RankedChat[], offset: number, limit: number) {
    const valid: RankedChat[] = [];
    let invalid = 0;
    let next = 0;
    while (next < ranked.length && valid.length < offset + limit) {
      const batch = ranked.slice(next, next + CHECK_BATCH_SIZE);
      next += batch.length;
      const checks = await Promise.all(batch.map(isStillTrue));
      batch.forEach((chat, index) => {
        if (checks[index]) valid.push(chat);
        else invalid += 1;
      });
    }
    startWork();
    return { page: valid.slice(offset, offset + limit), total: ranked.length - invalid };
  }

  async function searchChats(
    request: BridgeSearchRequest,
    sessionIds: readonly string[],
  ): Promise<{ items: SearchChatHit[]; total: number }> {
    const terms = meaningfulSearchTerms(request.q);
    const range = requestedRange(request);
    const allowed = new Set(sessionIds);
    const inSession = request.scope === "session";
    const ranked = matcher.rank(terms, range).filter((chat) => allowed.has(chat.sessionId));
    const { page, total } = inSession
      ? await takeValidPage(ranked, 0, 1)
      : await takeValidPage(ranked, request.offset!, request.limit!);

    const items = page.flatMap(({ id, sessionId, hasAllTerms, hasFullMessage }): SearchChatHit[] => {
      // The chat may have been read anew, or removed, while the rest of the page was checked.
      const chat = store.get(sessionId);
      if (!chat?.complete || chat.id !== id) return [];
      const messages = matcher.messages(chat.id, terms, hasFullMessage, inSession
        ? { limit: request.limit!, offset: request.offset! }
        : { limit: CHAT_MATCHES_PER_SESSION, offset: 0 }, range);
      const missing = hasAllTerms ? [] : matcher.missingTerms(chat.id, terms);
      const task = deps.taskStore.findTaskBySessionId(sessionId);
      return [{
        sessionId,
        title: deps.sessionTitles.getTitle(sessionId)?.trim() || chat.title,
        ...(task ? { taskId: task.id, taskTitle: task.title } : {}),
        archived: deps.sessionMetaStore.isArchived(sessionId),
        matches: messages.items.map((match): SearchMessageMatch => ({
          sourceEventId: match.sourceEventId,
          role: match.role,
          ...(match.sentAt !== null ? { timestamp: new Date(match.sentAt).toISOString() } : {}),
          snippet: createPlainSearchSnippet(match.content, terms.map((term) => term.text)),
        })),
        matchCount: messages.total,
        ...(missing.length > 0 ? { missingWords: missing } : {}),
      }];
    });
    return { items, total };
  }

  function reconcileTasks(tasks: readonly Task[]): void {
    runImmediateTransaction(db, () => {
      db.exec("DELETE FROM search_tasks");
      const insert = db.prepare("INSERT INTO search_tasks(taskId, title, notes) VALUES (?, ?, ?)");
      for (const task of tasks) insert.run(task.id, task.title, task.notes);
    });
  }

  function searchTasks(
    request: BridgeSearchRequest,
    fts: string,
    keywords: readonly string[],
    tasks: readonly Task[],
  ): { items: SearchTaskHit[]; total: number } {
    if (request.scope === "session") return { items: [], total: 0 };
    reconcileTasks(tasks);
    const scopedTaskIds = (request.scope === "task" ? tasks.filter((task) => task.id === request.taskId) : tasks)
      .filter((task) => isInDateRange(task.updatedAt, request))
      .map((task) => task.id);
    if (scopedTaskIds.length === 0) return { items: [], total: 0 };
    const placeholders = scopedTaskIds.map(() => "?").join(", ");
    const params = [fts, ...scopedTaskIds];
    // Ranked in code, not BM25 alone: long notes dilute BM25 and bury a task named for the query.
    const matched = db.prepare(`
      SELECT rowid, taskId, bm25(search_tasks, 0.0, 10.0, 1.0) AS score FROM search_tasks
      WHERE search_tasks MATCH ? AND taskId IN (${placeholders})
    `).all(...params) as Array<{ rowid: number; taskId: string; score: number }>;
    const tasksById = new Map(tasks.map((task) => [task.id, task]));
    const titleHits = new Map<string, number>();
    const titleMatch = db.prepare(`SELECT taskId FROM search_tasks WHERE search_tasks MATCH ? AND taskId IN (${placeholders})`);
    for (const keyword of new Set(keywords)) {
      const rows = titleMatch.all(`title : "${keyword.replaceAll('"', '""')}"`, ...scopedTaskIds) as Array<{ taskId: string }>;
      for (const { taskId } of rows) titleHits.set(taskId, (titleHits.get(taskId) ?? 0) + 1);
    }
    const isArchived = (taskId: string) => tasksById.get(taskId)?.status === "archived";
    const readRow = db.prepare("SELECT taskId, title, notes FROM search_tasks WHERE rowid = ?");
    const rows = matched
      .sort((a, b) => (titleHits.get(b.taskId) ?? 0) - (titleHits.get(a.taskId) ?? 0)
        || Number(isArchived(a.taskId)) - Number(isArchived(b.taskId))
        || a.score - b.score
        || a.taskId.localeCompare(b.taskId))
      .slice(request.offset!, request.offset! + request.limit!)
      .map(({ rowid }) => readRow.get(rowid) as { taskId: string; title: string; notes: string });
    return {
      total: matched.length,
      items: rows.map((row) => ({
        taskId: row.taskId,
        title: row.title,
        snippet: createPlainSearchSnippet(
          keywords.some((keyword) => row.notes.toLocaleLowerCase().includes(keyword.toLocaleLowerCase()))
            ? row.notes
            : row.title,
          keywords,
        ),
        archived: tasksById.get(row.taskId)?.status === "archived",
      })),
    };
  }

  async function search(request: BridgeSearchRequest): Promise<BridgeSearchResponse> {
    if (stopped) throw new Error("Search index is shut down");
    const errors: string[] = [];
    const includesChats = request.kind === "all" || request.kind === "chat";
    const allSessionIds = await deps.listSessionIds().catch((error: unknown) => {
      errors.push(`chat catalog: ${errorText(error)}`);
      return [];
    });
    if (includesChats) await catchUp(request, allSessionIds);
    let chats: { items: SearchChatHit[]; total: number } = { items: [], total: 0 };
    if (includesChats) {
      const scoped = request.scope === "session"
        ? [request.sessionId!]
        : request.scope === "task" ? deps.taskStore.listSessionIdsForTask(request.taskId!) : allSessionIds;
      chats = await searchChats(request, scoped);
    }
    let taskResults: { items: SearchTaskHit[]; total: number } = { items: [], total: 0 };
    if (request.kind !== "chat" && request.kind !== "doc") {
      try {
        const parsed = parseSearchQuery(request.q, { anyWord: request.anyWord });
        taskResults = searchTasks(request, parsed.fts, parsed.keywords, deps.taskStore.listTasks());
      } catch (error) {
        errors.push(`tasks: ${errorText(error)}`);
      }
    }

    let docs: { items: SearchDocHit[]; total: number } = { items: [], total: 0 };
    if (
      request.scope === "global"
      && request.kind !== "chat"
      && request.kind !== "task"
      && deps.docsIndex
    ) {
      try {
        const result = deps.docsIndex.search(request.q, request.limit, request.offset, {
          anyWord: request.anyWord,
          ...(request.after ? { after: request.after } : {}),
          ...(request.before ? { before: request.before } : {}),
        });
        docs = {
          total: result.total,
          items: result.results.map((item) => ({
            path: item.path,
            title: item.title,
            snippet: item.snippet.replace(/<\/?mark>/g, ""),
          })),
        };
      } catch (error) {
        errors.push(`docs: ${errorText(error)}`);
      }
    }

    const indexedSessions = Math.min(store.countComplete(), allSessionIds.length);
    if (generalError) errors.push(generalError);
    errors.push(...chatErrors.values());
    return {
      chats,
      tasks: taskResults,
      docs,
      coverage: {
        reconciling: working !== undefined,
        state: errors.length > 0
          ? "partial"
          : indexedSessions < allSessionIds.length || urgent.size > 0 || backlog.size > 0 || refreshing !== undefined
            ? "indexing"
            : "ready",
        indexedSessions,
        totalSessions: allSessionIds.length,
        errors: [...new Set(errors)],
      },
    };
  }

  async function waitForIdle(): Promise<void> {
    while (working) await working;
  }

  async function shutdown(): Promise<void> {
    stopped = true;
    unsubscribe?.();
    for (const timer of settlingChats.values()) clearTimeout(timer);
    settlingChats.clear();
    notifyWaiters();
    await waitForIdle();
  }

  return { search, refreshAll, waitForIdle, shutdown };
}

export type SearchIndex = ReturnType<typeof createSearchIndex>;
