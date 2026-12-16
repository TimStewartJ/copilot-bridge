import type { DatabaseSync } from "./db.js";
import type { SyntheticTerminalOverlay } from "../shared/session-stream.js";
import { isPlaybookName, isPlaybookSource, type PlaybookSource } from "../shared/workflow-vocabulary.js";
import { hydrateRowSafely, type RowHydrationContext } from "./store-row-hydration.js";

type BridgeSessionStateRow = {
  sessionId: string;
  archived: number;
  archivedAt: string | null;
  titleOverride: string | null;
  titleOverrideUpdatedAt: string | null;
  pinnedCwd: string | null;
  pinnedCwdUpdatedAt: string | null;
  // Only "user" and "schedule" are ever written.
  triggeredBy: "user" | "schedule" | null;
  scheduleId: string | null;
  scheduleName: string | null;
  lastVisibleActivityAt: string | null;
  lastAttentionAt: string | null;
  hiddenReason: string | null;
  hiddenAt: string | null;
  terminalOverlayJson: string | null;
  pendingAutoName: number;
  pendingAutoNameReplaceTitle: string | null;
  pendingHandoffSummary: string | null;
  playbook: string | null;
  playbookSource: string | null;
  lastReplyPreview: string | null;
  createdAt: string;
  updatedAt: string;
};

const BRIDGE_SESSION_STATE_HYDRATION: RowHydrationContext<BridgeSessionStateRow> = {
  store: "bridge-session-state",
  describeRow: (row) => String(row?.sessionId ?? "<no sessionId>"),
};

export interface BridgeSessionState {
  sessionId: string;
  archived: boolean;
  archivedAt?: string;
  titleOverride?: string;
  titleOverrideUpdatedAt?: string;
  pinnedCwd?: string;
  pinnedCwdUpdatedAt?: string;
  triggeredBy?: "user" | "schedule";
  scheduleId?: string;
  scheduleName?: string;
  lastVisibleActivityAt?: string;
  lastAttentionAt?: string;
  hiddenReason?: string;
  hiddenAt?: string;
  terminalOverlay?: SyntheticTerminalOverlay;
  pendingAutoName: boolean;
  pendingAutoNameReplaceTitle?: string;
  pendingHandoffSummary?: string;
  /** The chat's active playbook, or NO_PLAYBOOK for the direct path. */
  playbook?: string;
  playbookSource?: PlaybookSource;
  lastReplyPreview?: string;
  createdAt: string;
  updatedAt: string;
}

export type BridgeSessionStateMap = Record<string, BridgeSessionState>;

function nowIso(): string {
  return new Date().toISOString();
}

export function createBridgeSessionStateStore(db: DatabaseSync) {
  /** Optional display data: a bad overlay must not break listStates() and every session list. */
  function parseTerminalOverlay(row: BridgeSessionStateRow): SyntheticTerminalOverlay | undefined {
    if (!row.terminalOverlayJson) return undefined;
    try {
      return JSON.parse(row.terminalOverlayJson) as SyntheticTerminalOverlay;
    } catch (error) {
      console.warn(
        `[bridge-session-state] Ignoring unreadable terminal overlay for session ${String(row.sessionId)}: `
        + (error instanceof Error ? error.message : String(error)),
      );
      return undefined;
    }
  }

  function hydrate(row: BridgeSessionStateRow): BridgeSessionState {
    return {
      sessionId: row.sessionId,
      archived: row.archived === 1,
      archivedAt: row.archivedAt ?? undefined,
      titleOverride: row.titleOverride ?? undefined,
      titleOverrideUpdatedAt: row.titleOverrideUpdatedAt ?? undefined,
      pinnedCwd: row.pinnedCwd ?? undefined,
      pinnedCwdUpdatedAt: row.pinnedCwdUpdatedAt ?? undefined,
      triggeredBy: row.triggeredBy ?? undefined,
      scheduleId: row.scheduleId ?? undefined,
      scheduleName: row.scheduleName ?? undefined,
      lastVisibleActivityAt: row.lastVisibleActivityAt ?? undefined,
      lastAttentionAt: row.lastAttentionAt ?? undefined,
      hiddenReason: row.hiddenReason ?? undefined,
      hiddenAt: row.hiddenAt ?? undefined,
      terminalOverlay: parseTerminalOverlay(row),
      pendingAutoName: row.pendingAutoName === 1,
      pendingAutoNameReplaceTitle: row.pendingAutoNameReplaceTitle ?? undefined,
      pendingHandoffSummary: row.pendingHandoffSummary ?? undefined,
      playbook: isPlaybookName(row.playbook) ? row.playbook : undefined,
      playbookSource: isPlaybookName(row.playbook) && isPlaybookSource(row.playbookSource) ? row.playbookSource : undefined,
      lastReplyPreview: row.lastReplyPreview !== null ? row.lastReplyPreview : undefined,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  function getState(sessionId: string): BridgeSessionState | undefined {
    const row = db.prepare("SELECT * FROM bridge_session_state WHERE sessionId = ?").get(sessionId) as
      BridgeSessionStateRow | undefined;
    return row ? hydrate(row) : undefined;
  }

  function listStates(): BridgeSessionStateMap {
    const rows = db.prepare("SELECT * FROM bridge_session_state").all() as BridgeSessionStateRow[];
    return hydrateStateRows(rows);
  }

  /** Only rows with a pinned cwd. */
  function listPinnedCwdStates(): BridgeSessionStateMap {
    const rows = db.prepare("SELECT * FROM bridge_session_state WHERE pinnedCwd IS NOT NULL").all() as BridgeSessionStateRow[];
    return hydrateStateRows(rows);
  }

  /** The table holds every session ever, so readers ask only for the sessions they need. */
  function listStatesFor(sessionIds: readonly string[]): BridgeSessionStateMap {
    if (sessionIds.length === 0) return {};
    const rows = db.prepare(
      "SELECT * FROM bridge_session_state WHERE sessionId IN (SELECT value FROM json_each(?))",
    ).all(JSON.stringify(sessionIds)) as BridgeSessionStateRow[];
    return hydrateStateRows(rows);
  }

  function listSessionIds(archivedOnly: boolean): string[] {
    // One JSON value instead of a row object per id: nearly every session is archived.
    const row = db.prepare(`SELECT json_group_array(sessionId) AS ids FROM bridge_session_state ${archivedOnly ? "WHERE archived = 1" : ""}`)
      .get() as { ids: string };
    return JSON.parse(row.ids) as string[];
  }

  function hydrateStateRows(rows: BridgeSessionStateRow[]): BridgeSessionStateMap {
    const states: BridgeSessionStateMap = {};
    for (const row of rows) {
      const state = hydrateRowSafely(row, hydrate, BRIDGE_SESSION_STATE_HYDRATION);
      if (state) states[row.sessionId] = state;
    }
    return states;
  }

  function pruneIfDefault(sessionId: string): void {
    db.prepare(`
      DELETE FROM bridge_session_state
      WHERE sessionId = ?
        AND archived = 0
        AND archivedAt IS NULL
        AND titleOverride IS NULL
        AND titleOverrideUpdatedAt IS NULL
        AND pinnedCwd IS NULL
        AND pinnedCwdUpdatedAt IS NULL
        AND triggeredBy IS NULL
        AND scheduleId IS NULL
        AND scheduleName IS NULL
        AND lastVisibleActivityAt IS NULL
        AND lastAttentionAt IS NULL
        AND hiddenReason IS NULL
        AND hiddenAt IS NULL
        AND terminalOverlayJson IS NULL
        AND pendingAutoName = 0
        AND pendingAutoNameReplaceTitle IS NULL
        AND pendingHandoffSummary IS NULL
        AND promptProfile IS NULL
        AND playbook IS NULL
        AND lastReplyPreview IS NULL
    `).run(sessionId);
  }

  function setArchived(sessionId: string, archived: boolean): BridgeSessionState | undefined {
    const now = nowIso();
    if (archived) {
      db.prepare(`
        INSERT INTO bridge_session_state (sessionId, archived, archivedAt, createdAt, updatedAt)
        VALUES (?, 1, ?, ?, ?)
        ON CONFLICT(sessionId) DO UPDATE SET
          archived = 1,
          archivedAt = excluded.archivedAt,
          updatedAt = excluded.updatedAt
      `).run(sessionId, now, now, now);
    } else {
      db.prepare(`
        UPDATE bridge_session_state
        SET archived = 0,
            archivedAt = NULL,
            updatedAt = ?
        WHERE sessionId = ?
      `).run(now, sessionId);
      pruneIfDefault(sessionId);
    }
    return getState(sessionId);
  }

  function setTitleOverride(sessionId: string, title: string): BridgeSessionState {
    const now = nowIso();
    db.prepare(`
      INSERT INTO bridge_session_state (sessionId, titleOverride, titleOverrideUpdatedAt, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(sessionId) DO UPDATE SET
        titleOverride = excluded.titleOverride,
        titleOverrideUpdatedAt = excluded.titleOverrideUpdatedAt,
        updatedAt = excluded.updatedAt
    `).run(sessionId, title, now, now, now);
    return getState(sessionId)!;
  }

  function clearTitleOverride(sessionId: string): void {
    const now = nowIso();
    db.prepare(`
      UPDATE bridge_session_state
      SET titleOverride = NULL,
          titleOverrideUpdatedAt = NULL,
          updatedAt = ?
      WHERE sessionId = ?
    `).run(now, sessionId);
    pruneIfDefault(sessionId);
  }

  function clearAllTitleOverrides(): void {
    const now = nowIso();
    db.prepare(`
      UPDATE bridge_session_state
      SET titleOverride = NULL,
          titleOverrideUpdatedAt = NULL,
          updatedAt = ?
      WHERE titleOverride IS NOT NULL
         OR titleOverrideUpdatedAt IS NOT NULL
    `).run(now);
    db.prepare(`
      DELETE FROM bridge_session_state
      WHERE archived = 0
        AND archivedAt IS NULL
        AND titleOverride IS NULL
        AND titleOverrideUpdatedAt IS NULL
        AND pinnedCwd IS NULL
        AND pinnedCwdUpdatedAt IS NULL
        AND triggeredBy IS NULL
        AND scheduleId IS NULL
        AND scheduleName IS NULL
        AND lastVisibleActivityAt IS NULL
        AND lastAttentionAt IS NULL
        AND hiddenReason IS NULL
        AND hiddenAt IS NULL
        AND terminalOverlayJson IS NULL
        AND pendingAutoName = 0
        AND pendingAutoNameReplaceTitle IS NULL
        AND pendingHandoffSummary IS NULL
        AND promptProfile IS NULL
        AND playbook IS NULL
        AND lastReplyPreview IS NULL
    `).run();
  }

  function setPendingAutoName(
    sessionId: string,
    replaceTitle?: string,
  ): BridgeSessionState {
    const now = nowIso();
    db.prepare(`
      INSERT INTO bridge_session_state (
        sessionId,
        pendingAutoName,
        pendingAutoNameReplaceTitle,
        createdAt,
        updatedAt
      )
      VALUES (?, 1, ?, ?, ?)
      ON CONFLICT(sessionId) DO UPDATE SET
        pendingAutoName = 1,
        pendingAutoNameReplaceTitle = excluded.pendingAutoNameReplaceTitle,
        updatedAt = excluded.updatedAt
    `).run(sessionId, replaceTitle ?? null, now, now);
    return getState(sessionId)!;
  }

  function clearPendingAutoName(sessionId: string): void {
    const now = nowIso();
    db.prepare(`
      UPDATE bridge_session_state
      SET pendingAutoName = 0,
          pendingAutoNameReplaceTitle = NULL,
          updatedAt = ?
      WHERE sessionId = ?
    `).run(now, sessionId);
    pruneIfDefault(sessionId);
  }

  function setPendingHandoffSummary(sessionId: string, summary: string): BridgeSessionState {
    const now = nowIso();
    db.prepare(`
      INSERT INTO bridge_session_state (
        sessionId,
        pendingHandoffSummary,
        createdAt,
        updatedAt
      )
      VALUES (?, ?, ?, ?)
      ON CONFLICT(sessionId) DO UPDATE SET
        pendingHandoffSummary = excluded.pendingHandoffSummary,
        updatedAt = excluded.updatedAt
    `).run(sessionId, summary, now, now);
    return getState(sessionId)!;
  }

  function clearPendingHandoffSummary(sessionId: string): void {
    const now = nowIso();
    db.prepare(`
      UPDATE bridge_session_state
      SET pendingHandoffSummary = NULL,
          updatedAt = ?
      WHERE sessionId = ?
    `).run(now, sessionId);
    pruneIfDefault(sessionId);
  }

  function setPinnedCwd(sessionId: string, cwd: string): BridgeSessionState {
    const now = nowIso();
    db.prepare(`
      INSERT INTO bridge_session_state (sessionId, pinnedCwd, pinnedCwdUpdatedAt, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(sessionId) DO UPDATE SET
        pinnedCwd = excluded.pinnedCwd,
        pinnedCwdUpdatedAt = excluded.pinnedCwdUpdatedAt,
        updatedAt = excluded.updatedAt
    `).run(sessionId, cwd, now, now, now);
    return getState(sessionId)!;
  }

  function clearPinnedCwd(sessionId: string): void {
    const now = nowIso();
    db.prepare(`
      UPDATE bridge_session_state
      SET pinnedCwd = NULL,
          pinnedCwdUpdatedAt = NULL,
          updatedAt = ?
      WHERE sessionId = ?
    `).run(now, sessionId);
    pruneIfDefault(sessionId);
  }

  function setPlaybook(sessionId: string, playbook: string, source: PlaybookSource): BridgeSessionState {
    const now = nowIso();
    db.prepare(`
      INSERT INTO bridge_session_state (sessionId, playbook, playbookSource, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(sessionId) DO UPDATE SET
        playbook = excluded.playbook,
        playbookSource = excluded.playbookSource,
        updatedAt = excluded.updatedAt
    `).run(sessionId, playbook, source, now, now);
    return getState(sessionId)!;
  }

  function clearPlaybook(sessionId: string): void {
    const now = nowIso();
    db.prepare(`
      UPDATE bridge_session_state
      SET playbook = NULL,
          playbookSource = NULL,
          updatedAt = ?
      WHERE sessionId = ?
    `).run(now, sessionId);
    pruneIfDefault(sessionId);
  }

  function setScheduleMeta(sessionId: string, scheduleId: string, scheduleName: string): BridgeSessionState {
    const now = nowIso();
    db.prepare(`
      INSERT INTO bridge_session_state (sessionId, triggeredBy, scheduleId, scheduleName, createdAt, updatedAt)
      VALUES (?, 'schedule', ?, ?, ?, ?)
      ON CONFLICT(sessionId) DO UPDATE SET
        triggeredBy = 'schedule',
        scheduleId = excluded.scheduleId,
        scheduleName = excluded.scheduleName,
        updatedAt = excluded.updatedAt
    `).run(sessionId, scheduleId, scheduleName, now, now);
    return getState(sessionId)!;
  }

  function setLastVisibleActivityAt(sessionId: string, lastVisibleActivityAt: string): BridgeSessionState {
    const now = nowIso();
    db.prepare(`
      INSERT INTO bridge_session_state (sessionId, lastVisibleActivityAt, createdAt, updatedAt)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(sessionId) DO UPDATE SET
        lastVisibleActivityAt = CASE
          WHEN bridge_session_state.lastVisibleActivityAt IS NULL
            OR bridge_session_state.lastVisibleActivityAt < excluded.lastVisibleActivityAt
          THEN excluded.lastVisibleActivityAt
          ELSE bridge_session_state.lastVisibleActivityAt
        END,
        updatedAt = CASE
          WHEN bridge_session_state.lastVisibleActivityAt IS NULL
            OR bridge_session_state.lastVisibleActivityAt < excluded.lastVisibleActivityAt
          THEN excluded.updatedAt
          ELSE bridge_session_state.updatedAt
        END
    `).run(sessionId, lastVisibleActivityAt, now, now);
    return getState(sessionId)!;
  }

  function replaceLastVisibleActivityAt(
    sessionId: string,
    lastVisibleActivityAt: string | undefined,
  ): BridgeSessionState | undefined {
    const now = nowIso();
    if (lastVisibleActivityAt === undefined) {
      db.prepare(`
        UPDATE bridge_session_state
        SET lastVisibleActivityAt = NULL,
            updatedAt = ?
        WHERE sessionId = ?
      `).run(now, sessionId);
      pruneIfDefault(sessionId);
      return getState(sessionId);
    }
    db.prepare(`
      INSERT INTO bridge_session_state (sessionId, lastVisibleActivityAt, createdAt, updatedAt)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(sessionId) DO UPDATE SET
        lastVisibleActivityAt = excluded.lastVisibleActivityAt,
        updatedAt = excluded.updatedAt
    `).run(sessionId, lastVisibleActivityAt, now, now);
    return getState(sessionId);
  }

  function setLastAttentionAt(sessionId: string, lastAttentionAt: string): BridgeSessionState {
    const now = nowIso();
    db.prepare(`
      INSERT INTO bridge_session_state (sessionId, lastAttentionAt, createdAt, updatedAt)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(sessionId) DO UPDATE SET
        lastAttentionAt = CASE
          WHEN bridge_session_state.lastAttentionAt IS NULL
            OR bridge_session_state.lastAttentionAt < excluded.lastAttentionAt
          THEN excluded.lastAttentionAt
          ELSE bridge_session_state.lastAttentionAt
        END,
        updatedAt = CASE
          WHEN bridge_session_state.lastAttentionAt IS NULL
            OR bridge_session_state.lastAttentionAt < excluded.lastAttentionAt
          THEN excluded.updatedAt
          ELSE bridge_session_state.updatedAt
        END
    `).run(sessionId, lastAttentionAt, now, now);
    return getState(sessionId)!;
  }

  function replaceLastAttentionAt(
    sessionId: string,
    lastAttentionAt: string | undefined,
  ): BridgeSessionState | undefined {
    const now = nowIso();
    if (lastAttentionAt === undefined) {
      db.prepare(`
        UPDATE bridge_session_state
        SET lastAttentionAt = NULL,
            updatedAt = ?
        WHERE sessionId = ?
      `).run(now, sessionId);
      pruneIfDefault(sessionId);
      return getState(sessionId);
    }
    db.prepare(`
      INSERT INTO bridge_session_state (sessionId, lastAttentionAt, createdAt, updatedAt)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(sessionId) DO UPDATE SET
        lastAttentionAt = excluded.lastAttentionAt,
        updatedAt = excluded.updatedAt
    `).run(sessionId, lastAttentionAt, now, now);
    return getState(sessionId);
  }

  function setHidden(sessionId: string, hiddenReason: string): BridgeSessionState {
    const now = nowIso();
    db.prepare(`
      INSERT INTO bridge_session_state (sessionId, hiddenReason, hiddenAt, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(sessionId) DO UPDATE SET
        hiddenReason = excluded.hiddenReason,
        hiddenAt = excluded.hiddenAt,
        updatedAt = excluded.updatedAt
    `).run(sessionId, hiddenReason, now, now, now);
    return getState(sessionId)!;
  }

  function clearHidden(sessionId: string): void {
    const now = nowIso();
    db.prepare(`
      UPDATE bridge_session_state
      SET hiddenReason = NULL,
          hiddenAt = NULL,
          updatedAt = ?
      WHERE sessionId = ?
    `).run(now, sessionId);
    pruneIfDefault(sessionId);
  }

  function setTerminalOverlay(
    sessionId: string,
    terminalOverlay: SyntheticTerminalOverlay,
  ): BridgeSessionState {
    const now = nowIso();
    db.prepare(`
      INSERT INTO bridge_session_state (sessionId, terminalOverlayJson, createdAt, updatedAt)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(sessionId) DO UPDATE SET
        terminalOverlayJson = excluded.terminalOverlayJson,
        updatedAt = excluded.updatedAt
    `).run(sessionId, JSON.stringify(terminalOverlay), now, now);
    return getState(sessionId)!;
  }

  function clearTerminalOverlay(sessionId: string): void {
    const now = nowIso();
    db.prepare(`
      UPDATE bridge_session_state
      SET terminalOverlayJson = NULL,
          updatedAt = ?
      WHERE sessionId = ?
    `).run(now, sessionId);
    pruneIfDefault(sessionId);
  }

  function setLastReplyPreview(sessionId: string, preview: string): void {
    const now = nowIso();
    db.prepare(`
      INSERT INTO bridge_session_state (sessionId, lastReplyPreview, createdAt, updatedAt)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(sessionId) DO UPDATE SET
        lastReplyPreview = excluded.lastReplyPreview,
        updatedAt = excluded.updatedAt
    `).run(sessionId, preview, now, now);
  }

  /** Stores a backfilled preview only when the column is still NULL; returns true if written. */
  function setLastReplyPreviewIfNull(sessionId: string, preview: string): boolean {
    const now = nowIso();
    const result = db.prepare(`
      INSERT INTO bridge_session_state (sessionId, lastReplyPreview, createdAt, updatedAt)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(sessionId) DO UPDATE SET
        lastReplyPreview = excluded.lastReplyPreview,
        updatedAt = excluded.updatedAt
      WHERE bridge_session_state.lastReplyPreview IS NULL
    `).run(sessionId, preview, now, now);
    return Number(result.changes) > 0;
  }

  function clearLastReplyPreview(sessionId: string): void {
    const now = nowIso();
    db.prepare(`
      UPDATE bridge_session_state
      SET lastReplyPreview = NULL,
          updatedAt = ?
      WHERE sessionId = ?
    `).run(now, sessionId);
    pruneIfDefault(sessionId);
  }

  function deleteState(sessionId: string): void {
    db.prepare("DELETE FROM bridge_session_state WHERE sessionId = ?").run(sessionId);
  }

  return {
    getState,
    listStates,
    listStatesFor,
    listSessionIds: () => listSessionIds(false),
    listArchivedSessionIds: () => listSessionIds(true),
    listPinnedCwdStates,
    setArchived,
    setTitleOverride,
    clearTitleOverride,
    clearAllTitleOverrides,
    setPinnedCwd,
    clearPinnedCwd,
    setPlaybook,
    clearPlaybook,
    setScheduleMeta,
    setLastVisibleActivityAt,
    replaceLastVisibleActivityAt,
    setLastAttentionAt,
    replaceLastAttentionAt,
    setHidden,
    clearHidden,
    setTerminalOverlay,
    clearTerminalOverlay,
    setLastReplyPreview,
    setLastReplyPreviewIfNull,
    clearLastReplyPreview,
    setPendingAutoName,
    clearPendingAutoName,
    setPendingHandoffSummary,
    clearPendingHandoffSummary,
    deleteState,
    pruneIfDefault,
  };
}

export type BridgeSessionStateStore = ReturnType<typeof createBridgeSessionStateStore>;
