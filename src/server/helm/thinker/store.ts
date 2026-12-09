// Helm memory and runs; user-authored memory is only ever changed by the user.
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "../../db.js";
import {
  HELM_THINKER_DEFAULTS,
  type HelmBridgeStatus,
  type HelmBrief,
  type HelmBriefItem,
  type HelmBriefStatus,
  type HelmHandledView,
  type HelmItemState,
  type HelmItemStatus,
  type HelmMemoryAuthor,
  type HelmThreadOwner,
  type HelmMemoryChange,
  type HelmMemoryEntry,
  type HelmMemoryKind,
  type HelmMemoryStatus,
  type HelmPublishedKind,
  type HelmRunSourceStatus,
  type HelmRunStatus,
  type HelmRunTrigger,
  type HelmRunView,
  type HelmThinkerSettings,
  type HelmWatcherEvent,
  type HelmWatcherStatus,
} from "../../../shared/helm-thinker.js";

/** Persisted per-watcher status plus the last output fingerprint for change mode. */
export interface StoredWatcherState extends HelmWatcherStatus {
  fingerprint?: string;
}

const MAX_PENDING_WATCHER_EVENTS = 20;

export interface HelmRunRecord extends Omit<HelmRunView, "transcriptAvailable"> {
  contextJson: string | null;
  briefJson: string | null;
  changesJson: string | null;
  sessionDeleted: boolean;
}

export interface HelmFeedbackRecord {
  id: string;
  runId: string;
  itemId: string;
  kind: string;
  note: string | null;
  itemTitle: string | null;
  at: string;
}

export interface HelmHandledRecord extends HelmHandledView {
  runId: string;
  previousReadAt: string | null;
  readThrough: string | null;
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== "string") return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function stringList(value: unknown): string[] {
  const parsed = parseJson<unknown>(value, []);
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
}

/** Sorted, without duplicates: how provenance is stored. */
export function mergeSourceIds(...lists: ReadonlyArray<readonly string[]>): string[] {
  return [...new Set(lists.flat())].sort();
}

function sourceIdsJson(ids: readonly string[]): string | null {
  return ids.length ? JSON.stringify(mergeSourceIds(ids)) : null;
}

// A mapped copy of an interface converts from node:sqlite's row records; the interface does not.
type SqlRow<T> = Pick<T, keyof T>;

/** A thread line's structured part; undefined leaves a stored value as it is. */
type ThreadFields = { owner?: HelmThreadOwner | null; holdUntil?: string | null; basis?: string | null };

// Enum-typed columns hold only the values this store writes.
type HelmMemoryRow = {
  id: string; kind: HelmMemoryKind; key: string | null; text: string; source: string | null;
  author: HelmMemoryAuthor; status: HelmMemoryStatus; createdAt: string; updatedAt: string; confirmedAt: string;
  uses: number; fromSources: string | null; owner: HelmThreadOwner | null; holdUntil: string | null; basis: string | null;
};

type HelmRunRow = {
  id: string; sessionId: string; trigger: HelmRunTrigger; rebuild: number; status: HelmRunStatus; startedAt: string;
  finishedAt: string | null; error: string | null; model: string | null; effort: string | null; credits: number | null;
  changeCount: number | null; bridgesJson: string | null; contextJson: string | null; briefJson: string | null;
  changesJson: string | null; sessionDeleted: number; sourcesJson: string | null; fromSourcesJson: string | null;
  seenAt: string | null; publishedKind: HelmPublishedKind | null;
};

type HelmHandledRow = {
  id: string; runId: string; kind: HelmHandledView["kind"]; bridge: string; sessionId: string; title: string; why: string;
  previousReadAt: string | null; readThrough: string | null; at: string; undoneAt: string | null;
};

function hydrateMemory(row: HelmMemoryRow): HelmMemoryEntry {
  return {
    id: row.id, kind: row.kind, key: row.key ?? null, text: row.text, source: row.source ?? null,
    author: row.author, status: row.status, createdAt: row.createdAt, updatedAt: row.updatedAt,
    confirmedAt: row.confirmedAt, uses: Number(row.uses) || 0, fromSources: stringList(row.fromSources),
    ...(row.kind === "thread" ? { owner: row.owner ?? null, holdUntil: row.holdUntil ?? null, basis: row.basis ?? null } : {}),
  };
}

function hydrateRun(row: HelmRunRow): HelmRunRecord {
  return {
    id: row.id, sessionId: row.sessionId, trigger: row.trigger,
    rebuild: Number(row.rebuild) === 1, status: row.status, publishedKind: row.publishedKind ?? null,
    startedAt: row.startedAt, finishedAt: row.finishedAt ?? null,
    error: row.error ?? null, model: row.model ?? null, effort: row.effort ?? null,
    credits: typeof row.credits === "number" ? row.credits : null,
    changeCount: typeof row.changeCount === "number" ? row.changeCount : null,
    bridges: parseJson<HelmBridgeStatus[]>(row.bridgesJson, []),
    sources: parseJson<HelmRunSourceStatus[]>(row.sourcesJson, []),
    fromSources: stringList(row.fromSourcesJson),
    contextJson: row.contextJson ?? null, briefJson: row.briefJson ?? null, changesJson: row.changesJson ?? null,
    sessionDeleted: Number(row.sessionDeleted) === 1,
    seenAt: row.seenAt ?? null,
  };
}

export function toRunView(run: HelmRunRecord): HelmRunView {
  const { contextJson: _c, briefJson: _b, changesJson: _ch, sessionDeleted, ...view } = run;
  return { ...view, transcriptAvailable: !sessionDeleted };
}

function hydrateHandled(row: HelmHandledRow): HelmHandledRecord {
  return {
    id: row.id, runId: row.runId, kind: row.kind, bridge: row.bridge, sessionId: row.sessionId, title: row.title,
    why: row.why, at: row.at, undoneAt: row.undoneAt ?? null, previousReadAt: row.previousReadAt ?? null,
    readThrough: row.readThrough ?? null,
  };
}

export function createHelmThinkerStore(db: DatabaseSync, now: () => Date = () => new Date()) {
  let runSessionIds: Set<string> | undefined;
  const iso = () => now().toISOString();

  function runIds(): Set<string> {
    runSessionIds ??= new Set((db.prepare("SELECT sessionId FROM helm_runs").all() as Array<{ sessionId: string }>).map((row) => row.sessionId));
    return runSessionIds;
  }

  // ── Settings ──────────────────────────────────────────────

  function getSettings(): HelmThinkerSettings {
    const row = db.prepare("SELECT value FROM helm_kv WHERE key = 'settings'").get() as { value: string } | undefined;
    return { ...HELM_THINKER_DEFAULTS, ...parseJson<Partial<HelmThinkerSettings>>(row?.value, {}) };
  }

  function updateSettings(patch: Partial<HelmThinkerSettings>): HelmThinkerSettings {
    const next = { ...getSettings(), ...patch };
    db.prepare("INSERT INTO helm_kv (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify(next));
    return next;
  }

  // ── Memory ────────────────────────────────────────────────

  function listMemory(options: { includeForgotten?: boolean } = {}): HelmMemoryEntry[] {
    const rows = db.prepare(
      `SELECT * FROM helm_memory ${options.includeForgotten ? "" : "WHERE status != 'forgotten'"} ORDER BY kind, createdAt`,
    ).all() as HelmMemoryRow[];
    return rows.map(hydrateMemory);
  }

  function getMemory(id: string): HelmMemoryEntry | undefined {
    const row = db.prepare("SELECT * FROM helm_memory WHERE id = ?").get(id) as HelmMemoryRow | undefined;
    return row ? hydrateMemory(row) : undefined;
  }

  function findByKey(kind: HelmMemoryKind, key: string): HelmMemoryEntry | undefined {
    const row = db.prepare("SELECT * FROM helm_memory WHERE kind = ? AND key = ? AND status != 'forgotten'").get(kind, key) as HelmMemoryRow | undefined;
    return row ? hydrateMemory(row) : undefined;
  }

  function countActive(kind: HelmMemoryKind): number {
    const row = db.prepare("SELECT COUNT(*) AS n FROM helm_memory WHERE kind = ? AND status != 'forgotten'").get(kind) as { n: number };
    return Number(row.n) || 0;
  }

  function addMemory(entry: { kind: HelmMemoryKind; key?: string | null; text: string; source?: string | null; author: HelmMemoryAuthor; status: HelmMemoryStatus; fromSources?: readonly string[] } & ThreadFields): HelmMemoryEntry {
    const at = iso();
    const id = randomUUID();
    db.prepare(
      `INSERT INTO helm_memory (id, kind, key, text, source, author, status, createdAt, updatedAt, confirmedAt, uses, fromSources, owner, holdUntil, basis)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    ).run(id, entry.kind, entry.key ?? null, entry.text, entry.source ?? null, entry.author, entry.status, at, at, at, sourceIdsJson(entry.fromSources ?? []),
      entry.owner ?? null, entry.holdUntil ?? null, entry.basis ?? null);
    return getMemory(id)!;
  }

  /** addFromSources only grows provenance, even on a user edit; fromSources replaces it. */
  function updateMemory(id: string, patch: { text?: string; source?: string | null; status?: HelmMemoryStatus; author?: HelmMemoryAuthor; confirm?: boolean; addFromSources?: readonly string[]; fromSources?: readonly string[] } & ThreadFields): HelmMemoryEntry | undefined {
    const current = getMemory(id);
    if (!current) return undefined;
    const at = iso();
    db.prepare(
      `UPDATE helm_memory SET text = ?, source = ?, status = ?, author = ?, updatedAt = ?, confirmedAt = ?, fromSources = ?, owner = ?, holdUntil = ?, basis = ? WHERE id = ?`,
    ).run(
      patch.text ?? current.text,
      patch.source === undefined ? current.source : patch.source,
      patch.status ?? current.status,
      patch.author ?? current.author,
      patch.text !== undefined || patch.status !== undefined ? at : current.updatedAt,
      patch.confirm || patch.text !== undefined || patch.author === "user" ? at : current.confirmedAt,
      sourceIdsJson(mergeSourceIds(patch.fromSources ?? current.fromSources, patch.addFromSources ?? [])),
      patch.owner === undefined ? current.owner ?? null : patch.owner,
      patch.holdUntil === undefined ? current.holdUntil ?? null : patch.holdUntil,
      patch.basis === undefined ? current.basis ?? null : patch.basis,
      id,
    );
    return getMemory(id);
  }

  function noteUse(ids: readonly string[]): void {
    if (ids.length === 0) return;
    db.prepare("UPDATE helm_memory SET uses = uses + 1 WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids));
  }

  // ── Runs ──────────────────────────────────────────────────

  function createRun(run: { sessionId: string; trigger: HelmRunTrigger; rebuild: boolean; model: string | null; effort: string | null }): HelmRunRecord {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO helm_runs (id, sessionId, trigger, rebuild, status, startedAt, model, effort)
       VALUES (?, ?, ?, ?, 'running', ?, ?, ?)`,
    ).run(id, run.sessionId, run.trigger, run.rebuild ? 1 : 0, iso(), run.model, run.effort);
    runIds().add(run.sessionId);
    return getRun(id)!;
  }

  function getRun(id: string): HelmRunRecord | undefined {
    const row = db.prepare("SELECT * FROM helm_runs WHERE id = ?").get(id) as HelmRunRow | undefined;
    return row ? hydrateRun(row) : undefined;
  }

  function getBriefStatus(activeId?: string): HelmBriefStatus {
    const done = db.prepare(
      "SELECT id, seenAt FROM helm_runs WHERE status = 'done' AND briefJson IS NOT NULL AND (publishedKind IS NULL OR publishedKind = 'brief') ORDER BY startedAt DESC, rowid DESC LIMIT 1",
    ).get() as { id: string; seenAt: string | null } | undefined;
    const running = !!activeId && !!db.prepare("SELECT 1 FROM helm_runs WHERE id = ? AND status = 'running'").get(activeId);
    return { runId: done?.id ?? null, seen: !done || done.seenAt !== null, running };
  }

  function latestBriefRun(): HelmRunRecord | undefined {
    const row = db.prepare(
      "SELECT * FROM helm_runs WHERE status = 'done' AND briefJson IS NOT NULL AND (publishedKind IS NULL OR publishedKind = 'brief') ORDER BY startedAt DESC, rowid DESC LIMIT 1",
    ).get() as HelmRunRow | undefined;
    return row ? hydrateRun(row) : undefined;
  }

  /** Latest scheduled or manual run (any status), so event runs never suppress catch-up. */
  function latestNonEventRun(): HelmRunRecord | undefined {
    const row = db.prepare(
      "SELECT * FROM helm_runs WHERE trigger != 'event' ORDER BY startedAt DESC, rowid DESC LIMIT 1",
    ).get() as HelmRunRow | undefined;
    return row ? hydrateRun(row) : undefined;
  }

  function getRunBySession(sessionId: string): HelmRunRecord | undefined {
    const row = db.prepare("SELECT * FROM helm_runs WHERE sessionId = ?").get(sessionId) as HelmRunRow | undefined;
    return row ? hydrateRun(row) : undefined;
  }

  function isRunSession(sessionId: string | undefined | null): boolean {
    return typeof sessionId === "string" && runIds().has(sessionId);
  }

  function listRuns(limit = 20): HelmRunRecord[] {
    return (db.prepare("SELECT * FROM helm_runs ORDER BY startedAt DESC, rowid DESC LIMIT ?").all(limit) as HelmRunRow[])
      .map(hydrateRun);
  }

  function latestRun(status?: HelmRunStatus): HelmRunRecord | undefined {
    const row = (status
      ? db.prepare("SELECT * FROM helm_runs WHERE status = ? ORDER BY startedAt DESC, rowid DESC LIMIT 1").get(status)
      : db.prepare("SELECT * FROM helm_runs ORDER BY startedAt DESC, rowid DESC LIMIT 1").get()) as HelmRunRow | undefined;
    return row ? hydrateRun(row) : undefined;
  }

  function setRunContext(id: string, context: { contextJson: string; changeCount: number; bridges: HelmBridgeStatus[] }): void {
    db.prepare("UPDATE helm_runs SET contextJson = ?, changeCount = ?, bridgesJson = ? WHERE id = ? AND status = 'running'")
      .run(context.contextJson, context.changeCount, JSON.stringify(context.bridges), id);
  }

  /** What the run's sources looked like, and every source that may have shaped what it wrote. */
  function setRunSources(id: string, sources: HelmRunSourceStatus[], fromSources: readonly string[]): void {
    db.prepare("UPDATE helm_runs SET sourcesJson = ?, fromSourcesJson = ? WHERE id = ?")
      .run(sources.length ? JSON.stringify(sources) : null, sourceIdsJson(fromSources), id);
  }

  /** When each source was last read by a look that published: the start of that look. */
  function getSourceCoverage(): Record<string, string> {
    const row = db.prepare("SELECT value FROM helm_kv WHERE key = 'sourceCoverage'").get() as { value: string } | undefined;
    const parsed = parseJson<Record<string, unknown>>(row?.value, {});
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  }

  function setSourceCoverage(serverIds: readonly string[], at: string): void {
    if (serverIds.length === 0) return;
    const next = { ...getSourceCoverage() };
    for (const serverId of serverIds) {
      if (!next[serverId] || Date.parse(next[serverId]) < Date.parse(at)) next[serverId] = at;
    }
    db.prepare("INSERT INTO helm_kv (key, value) VALUES ('sourceCoverage', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify(next));
  }

  /** Records a publication. Only a running, not yet published run accepts one. */
  function publishRun(id: string, brief: HelmBrief, changes: HelmMemoryChange[]): boolean {
    const result = db.prepare(
      "UPDATE helm_runs SET briefJson = ?, changesJson = ?, publishedKind = 'brief' WHERE id = ? AND status = 'running' AND publishedKind IS NULL AND briefJson IS NULL",
    ).run(JSON.stringify(brief), JSON.stringify(changes), id);
    return Number(result.changes) === 1;
  }

  /** Marks an event look published quietly without replacing or lighting up the visible brief. */
  function publishQuietRun(id: string, changes: HelmMemoryChange[]): boolean {
    const result = db.prepare(
      "UPDATE helm_runs SET changesJson = ?, publishedKind = 'quiet' WHERE id = ? AND status = 'running' AND publishedKind IS NULL AND briefJson IS NULL",
    ).run(JSON.stringify(changes), id);
    return Number(result.changes) === 1;
  }

  /** Prepends event items onto the active brief in place, keeping existing items and claims. */
  function publishMergedRun(
    id: string,
    targetBriefRunId: string,
    eventBrief: HelmBrief,
    changes: HelmMemoryChange[],
  ): boolean {
    const target = getRun(targetBriefRunId);
    if (!target?.briefJson) return false;
    const result = db.prepare(
      "UPDATE helm_runs SET briefJson = ?, changesJson = ?, publishedKind = 'merged' WHERE id = ? AND status = 'running' AND publishedKind IS NULL AND briefJson IS NULL",
    ).run(JSON.stringify(eventBrief), JSON.stringify(changes), id);
    if (Number(result.changes) !== 1) return false;
    const current = JSON.parse(target.briefJson) as HelmBrief;
    const tag = id.slice(0, 6);
    const stampedItems: HelmBriefItem[] = eventBrief.items.map((item, index) => ({ ...item, id: `e_${tag}_${index + 1}` }));
    const stampedProposals = eventBrief.proposals.map((proposal, index) => ({ ...proposal, id: `ep_${tag}_${index + 1}` }));
    const merged: HelmBrief = {
      ...current,
      summary: eventBrief.summary || current.summary,
      items: [...stampedItems, ...current.items],
      proposals: [...stampedProposals, ...current.proposals],
      watching: eventBrief.watching.length > 0 ? [...eventBrief.watching, ...current.watching] : current.watching,
      ...(eventBrief.onYou ? { onYou: eventBrief.onYou, onYouMore: eventBrief.onYouMore } : {}),
    };
    db.prepare("UPDATE helm_runs SET briefJson = ?, seenAt = NULL WHERE id = ?").run(JSON.stringify(merged), targetBriefRunId);
    return true;
  }

  // ── Watchers & pending events ─────────────────────────────

  function getWatcherStates(): Record<string, StoredWatcherState> {
    const row = db.prepare("SELECT value FROM helm_kv WHERE key = 'watcherState'").get() as { value: string } | undefined;
    const parsed = parseJson<Record<string, StoredWatcherState>>(row?.value, {});
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  }

  function saveWatcherStates(states: Record<string, StoredWatcherState>): void {
    db.prepare("INSERT INTO helm_kv (key, value) VALUES ('watcherState', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify(states));
  }

  function listPendingEvents(): HelmWatcherEvent[] {
    const row = db.prepare("SELECT value FROM helm_kv WHERE key = 'pendingWatcherEvents'").get() as { value: string } | undefined;
    const parsed = parseJson<unknown>(row?.value, []);
    return Array.isArray(parsed) ? parsed as HelmWatcherEvent[] : [];
  }

  function savePendingEvents(events: readonly HelmWatcherEvent[]): void {
    const bounded = events.slice(-MAX_PENDING_WATCHER_EVENTS);
    db.prepare("INSERT INTO helm_kv (key, value) VALUES ('pendingWatcherEvents', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify(bounded));
  }

  /** Atomically updates watcher state and appends any fired event so restarts lose nothing. */
  function recordWatcherCheck(watcherId: string, state: StoredWatcherState, firedEvent?: HelmWatcherEvent): void {
    transaction(() => {
      const states = getWatcherStates();
      states[watcherId] = state;
      saveWatcherStates(states);
      if (firedEvent) {
        savePendingEvents([...listPendingEvents(), firedEvent]);
      }
    });
  }

  function consumePendingEvents(eventIds: readonly string[]): void {
    if (eventIds.length === 0) return;
    const consumed = new Set(eventIds);
    const remaining = listPendingEvents().filter((event) => !consumed.has(event.id));
    savePendingEvents(remaining);
  }

  function dropPendingEventsForWatcher(watcherId: string): void {
    const remaining = listPendingEvents().filter((event) => event.watcherId !== watcherId);
    savePendingEvents(remaining);
  }

  function syncWatchersState(previous: ReadonlyArray<{ id: string; command: string[]; cwd?: string; fireOn: string }>, next: ReadonlyArray<{ id: string; enabled: boolean; command: string[]; cwd?: string; fireOn: string }>): void {
    transaction(() => {
      const states = getWatcherStates();
      const prevById = new Map(previous.map((watcher) => [watcher.id, watcher]));
      const nextById = new Map(next.map((watcher) => [watcher.id, watcher]));
      for (const id of Object.keys(states)) {
        if (!nextById.has(id)) delete states[id];
      }
      for (const watcher of next) {
        const old = prevById.get(watcher.id);
        if (!old || JSON.stringify(old.command) !== JSON.stringify(watcher.command) || old.cwd !== watcher.cwd || old.fireOn !== watcher.fireOn) {
          if (states[watcher.id]) delete states[watcher.id]!.fingerprint;
        }
      }
      saveWatcherStates(states);
      const activeIds = new Set(next.filter((watcher) => watcher.enabled).map((watcher) => watcher.id));
      const remaining = listPendingEvents().filter((event) => activeIds.has(event.watcherId));
      savePendingEvents(remaining);
    });
  }

  function finishRun(id: string, outcome: { status: Exclude<HelmRunStatus, "running">; error?: string | null; credits?: number | null }): void {
    db.prepare("UPDATE helm_runs SET status = ?, error = ?, credits = COALESCE(?, credits), finishedAt = ? WHERE id = ? AND status = 'running'")
      .run(outcome.status, outcome.error ?? null, outcome.credits ?? null, iso(), id);
  }

  /** Returns false when the run does not exist or was already seen. */
  function markRunSeen(id: string): boolean {
    const result = db.prepare("UPDATE helm_runs SET seenAt = ? WHERE id = ? AND seenAt IS NULL").run(iso(), id);
    return Number(result.changes) === 1;
  }

  function setRunCredits(id: string, credits: number): void {
    db.prepare("UPDATE helm_runs SET credits = ? WHERE id = ?").run(credits, id);
  }

  /** Runs left `running` by a stopped server can never finish. */
  function failInterruptedRuns(reason: string): number {
    const result = db.prepare("UPDATE helm_runs SET status = 'failed', error = ?, finishedAt = ? WHERE status = 'running'").run(reason, iso());
    return Number(result.changes) || 0;
  }

  function markSessionDeleted(id: string): void {
    db.prepare("UPDATE helm_runs SET sessionDeleted = 1 WHERE id = ?").run(id);
  }

  function pruneRuns(olderThan: string): void {
    const doomed = db.prepare("SELECT id, sessionId FROM helm_runs WHERE startedAt < ? AND status != 'running' AND sessionDeleted = 1").all(olderThan) as Array<{ id: string; sessionId: string }>;
    if (doomed.length === 0) return;
    const ids = JSON.stringify(doomed.map((row) => row.id));
    db.prepare("DELETE FROM helm_item_state WHERE runId IN (SELECT value FROM json_each(?))").run(ids);
    db.prepare("DELETE FROM helm_handled WHERE runId IN (SELECT value FROM json_each(?))").run(ids);
    db.prepare("DELETE FROM helm_feedback WHERE runId IN (SELECT value FROM json_each(?))").run(ids);
    db.prepare("DELETE FROM helm_runs WHERE id IN (SELECT value FROM json_each(?))").run(ids);
    for (const row of doomed) runIds().delete(row.sessionId);
  }

  // ── Items, feedback, handled ─────────────────────────────

  function setItemState(runId: string, itemId: string, status: HelmItemStatus, outcome: string | null): HelmItemState {
    const at = iso();
    db.prepare(
      `INSERT INTO helm_item_state (runId, itemId, status, outcome, updatedAt) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(runId, itemId) DO UPDATE SET status = excluded.status, outcome = excluded.outcome, updatedAt = excluded.updatedAt`,
    ).run(runId, itemId, status, outcome, at);
    return { itemId, status, outcome, updatedAt: at };
  }

  /** Marks an open item as being acted on; false if already done, dismissed or in progress. */
  function claimItem(runId: string, itemId: string): boolean {
    const result = db.prepare(
      `INSERT INTO helm_item_state (runId, itemId, status, outcome, updatedAt) VALUES (?, ?, 'pending', NULL, ?)
       ON CONFLICT(runId, itemId) DO UPDATE SET status = 'pending', updatedAt = excluded.updatedAt WHERE helm_item_state.status = 'open'`,
    ).run(runId, itemId, iso());
    return Number(result.changes) === 1;
  }

  function getItemStates(runId: string): Record<string, HelmItemState> {
    const rows = db.prepare("SELECT * FROM helm_item_state WHERE runId = ?").all(runId) as SqlRow<HelmItemState>[];
    return Object.fromEntries(rows.map((row) => [row.itemId, { itemId: row.itemId, status: row.status, outcome: row.outcome ?? null, updatedAt: row.updatedAt }]));
  }

  function addFeedback(feedback: { runId: string; itemId: string; kind: string; note?: string | null; itemTitle?: string | null }): void {
    db.prepare(
      "INSERT INTO helm_feedback (id, runId, itemId, kind, note, itemTitle, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(randomUUID(), feedback.runId, feedback.itemId, feedback.kind, feedback.note ?? null, feedback.itemTitle ?? null, iso());
  }

  function pendingFeedback(): HelmFeedbackRecord[] {
    return (db.prepare("SELECT * FROM helm_feedback WHERE consumedByRun IS NULL ORDER BY at LIMIT 100").all() as SqlRow<HelmFeedbackRecord>[])
      .map((row) => ({ id: row.id, runId: row.runId, itemId: row.itemId, kind: row.kind, note: row.note ?? null, itemTitle: row.itemTitle ?? null, at: row.at }));
  }

  function consumeFeedback(ids: readonly string[], runId: string): void {
    if (ids.length === 0) return;
    db.prepare("UPDATE helm_feedback SET consumedByRun = ? WHERE id IN (SELECT value FROM json_each(?))").run(runId, JSON.stringify(ids));
  }

  function addHandled(entry: Omit<HelmHandledRecord, "id" | "at" | "undoneAt" | "url">): HelmHandledRecord {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO helm_handled (id, runId, kind, bridge, sessionId, title, why, previousReadAt, readThrough, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, entry.runId, entry.kind, entry.bridge, entry.sessionId, entry.title, entry.why, entry.previousReadAt, entry.readThrough, iso());
    return getHandled(id)!;
  }

  function getHandled(id: string): HelmHandledRecord | undefined {
    const row = db.prepare("SELECT * FROM helm_handled WHERE id = ?").get(id) as HelmHandledRow | undefined;
    return row ? hydrateHandled(row) : undefined;
  }

  function listHandled(runId: string): HelmHandledRecord[] {
    return (db.prepare("SELECT * FROM helm_handled WHERE runId = ? ORDER BY at").all(runId) as HelmHandledRow[])
      .map(hydrateHandled);
  }

  function markHandledUndone(id: string): void {
    db.prepare("UPDATE helm_handled SET undoneAt = ? WHERE id = ? AND undoneAt IS NULL").run(iso(), id);
  }

  function transaction<T>(work: () => T): T {
    db.exec("BEGIN");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  return {
    getSettings, updateSettings,
    listMemory, getMemory, findByKey, countActive, addMemory, updateMemory, noteUse,
    createRun, getRun, getBriefStatus, getRunBySession, isRunSession, listRuns, latestRun, latestBriefRun, latestNonEventRun, setRunContext, setRunSources, publishRun, publishQuietRun, publishMergedRun, finishRun, markRunSeen,
    getSourceCoverage, setSourceCoverage,
    getWatcherStates, listPendingEvents, recordWatcherCheck, consumePendingEvents, dropPendingEventsForWatcher, syncWatchersState,
    setRunCredits, failInterruptedRuns, markSessionDeleted, pruneRuns,
    setItemState, claimItem, getItemStates, addFeedback, pendingFeedback, consumeFeedback,
    addHandled, getHandled, listHandled, markHandledUndone,
    transaction,
  };
}

export type HelmThinkerStore = ReturnType<typeof createHelmThinkerStore>;
