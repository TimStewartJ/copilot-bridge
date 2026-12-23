// The single SQLite database for all app data, on Node's built-in node:sqlite.

import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseTriggerResultPrompt, triggerDeliverySourceId } from "./triggers/messages.js";
import { initializeDashboardRetirementSchema } from "./dashboard-retirement-schema.js";
import { initializeSessionUserMessagesSchema } from "./session-user-messages-schema.js";
import { migrateHelmWatchersToTriggersOnce, migrateToTriggersOnce } from "./triggers/migration.js";
import { initializeChatTriggerRetirement } from "./triggers/retirement.js";
const __dirname = dirname(fileURLToPath(import.meta.url));
const DB_FILENAME = "bridge.db";

export type DocsFtsFailureDetectedBy =
  | "create_virtual_table"
  | "schema_probe"
  | "smoke_query"
  | "repair";

export interface DocsFtsFailure {
  code: "docs_fts_init_failed";
  message: string;
  cause: string;
  detectedBy: DocsFtsFailureDetectedBy;
  checkedAt: string;
}

export type DocsFtsHealth =
  | {
      ok: true;
      status: "available";
      checkedAt: string;
      /** This connection repaired docs_fts on open or recheck; docs_pages/files stay the truth. */
      repaired?: boolean;
      previousFailure?: DocsFtsFailure;
      repairMessage?: string;
      quarantinedTable?: string;
    }
  | (DocsFtsFailure & {
      ok: false;
      status: "unavailable";
      previousFailure?: DocsFtsFailure;
    });

const docsFtsHealthByDb = new WeakMap<DatabaseSync, DocsFtsHealth>();
const docsFtsWarningLoggedByDb = new WeakSet<DatabaseSync>();
const docsFtsRepairLoggedByDb = new WeakSet<DatabaseSync>();
const DOCS_FTS_SHADOW_TABLES = [
  "docs_fts_config",
  "docs_fts_content",
  "docs_fts_data",
  "docs_fts_docsize",
  "docs_fts_idx",
] as const;

interface DocsFtsInitializeOptions {
  warnOnFailure?: boolean;
  warnOnRepair?: boolean;
  repair?: boolean;
  rebuild?: boolean;
}

interface DocsFtsRepairResult {
  health: Extract<DocsFtsHealth, { ok: true }>;
  actions: string[];
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function quoteSqlIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, "\"\"")}"`;
}

function unavailableDocsFtsFailure(
  detectedBy: DocsFtsFailureDetectedBy,
  cause: string,
): DocsFtsFailure {
  return {
    code: "docs_fts_init_failed",
    message: "Docs full-text search initialization failed. Docs search and reindex operations are unavailable until the docs_fts schema is repaired.",
    cause,
    detectedBy,
    checkedAt: new Date().toISOString(),
  };
}

function unavailableDocsFtsHealth(detectedBy: DocsFtsFailureDetectedBy, cause: string): Extract<DocsFtsHealth, { ok: false }> {
  return {
    ok: false,
    status: "unavailable",
    ...unavailableDocsFtsFailure(detectedBy, cause),
  };
}

function availableDocsFtsHealth(options: Partial<Extract<DocsFtsHealth, { ok: true }>> = {}): Extract<DocsFtsHealth, { ok: true }> {
  return {
    ok: true,
    status: "available",
    checkedAt: new Date().toISOString(),
    ...options,
  };
}

function recordDocsFtsHealth(db: DatabaseSync, health: DocsFtsHealth, options: DocsFtsInitializeOptions = {}): DocsFtsHealth {
  docsFtsHealthByDb.set(db, health);
  if (!health.ok && options.warnOnFailure !== false && !docsFtsWarningLoggedByDb.has(db)) {
    docsFtsWarningLoggedByDb.add(db);
    console.warn(`[docs-fts] ${health.message} Detected by ${health.detectedBy}. Cause: ${health.cause}`);
  }
  if (health.ok && health.repaired && options.warnOnRepair !== false && !docsFtsRepairLoggedByDb.has(db)) {
    docsFtsRepairLoggedByDb.add(db);
    const previous = health.previousFailure;
    const quarantine = health.quarantinedTable ? ` Quarantined conflicting table as ${health.quarantinedTable}.` : "";
    console.warn(`[docs-fts] Repaired docs full-text search index.${quarantine}${previous ? ` Previous failure detected by ${previous.detectedBy}: ${previous.cause}` : ""}`);
  }
  return health;
}

function getDocsFtsSchemaRow(db: DatabaseSync): { type?: string; sql?: string } | undefined {
  return db.prepare("SELECT type, sql FROM sqlite_master WHERE name = 'docs_fts'").get() as { type?: string; sql?: string } | undefined;
}

function isFts5VirtualTableSql(sql: string | undefined): boolean {
  const normalizedSql = (sql ?? "").toLowerCase().replace(/\s+/g, " ");
  // agent-text-audit: code (SQL)
  return normalizedSql.includes("create virtual table") && normalizedSql.includes("using fts5");
}

function validateDocsFtsSchema(db: DatabaseSync): DocsFtsFailure | null {
  const row = getDocsFtsSchemaRow(db);
  const sql = row?.sql;
  if (!sql) {
    return unavailableDocsFtsFailure("schema_probe", "docs_fts was not found in sqlite_master after setup");
  }

  const normalizedSql = sql.toLowerCase().replace(/\s+/g, " ");
  const hasExpectedShape = isFts5VirtualTableSql(sql)
    && /\bpath\b/.test(normalizedSql)
    && /\btitle\b/.test(normalizedSql)
    && /\btags\b/.test(normalizedSql)
    && /\bbody\b/.test(normalizedSql)
    && normalizedSql.includes("content='docs_pages'")
    && normalizedSql.includes("content_rowid='rowid'");

  if (!hasExpectedShape) {
    return unavailableDocsFtsFailure("schema_probe", `docs_fts exists but is not the expected external-content FTS5 table: ${sql}`);
  }

  return null;
}

function createDocsFtsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
      path, title, tags, body,
      content='docs_pages', content_rowid='rowid'
    );
  `);
}

function probeDocsFts(db: DatabaseSync): DocsFtsFailure | null {
  const schemaFailure = validateDocsFtsSchema(db);
  if (schemaFailure) return schemaFailure;

  try {
    db.prepare(`
      SELECT snippet(docs_fts, 3, '', '', '', 1) as snippet
      FROM docs_fts
      WHERE docs_fts MATCH ?
      LIMIT 0
    `).all("\"__bridge_docs_fts_probe__\"");
  } catch (error) {
    return unavailableDocsFtsFailure("smoke_query", getErrorMessage(error));
  }

  return null;
}

function attemptInitializeDocsFts(db: DatabaseSync): DocsFtsHealth {
  try {
    createDocsFtsTable(db);
  } catch (error) {
    return {
      ok: false,
      status: "unavailable",
      ...unavailableDocsFtsFailure("create_virtual_table", getErrorMessage(error)),
    };
  }

  const probeFailure = probeDocsFts(db);
  if (probeFailure) return { ok: false, status: "unavailable", ...probeFailure };
  return availableDocsFtsHealth();
}

function listDocsFtsShadowTables(db: DatabaseSync): string[] {
  return DOCS_FTS_SHADOW_TABLES.filter((name) =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  );
}

function createQuarantineTableName(db: DatabaseSync): string {
  let suffix = Date.now().toString(36);
  let candidate = `quarantined_docs_fts_${suffix}`;
  let index = 0;
  while (db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(candidate)) {
    index += 1;
    suffix = `${Date.now().toString(36)}_${index}`;
    candidate = `quarantined_docs_fts_${suffix}`;
  }
  return candidate;
}

function runInImmediateTransaction<T>(db: DatabaseSync, operation: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Preserve the original repair failure.
    }
    throw error;
  }
}

function repairDocsFtsCache(db: DatabaseSync, previousFailure: DocsFtsFailure, options: DocsFtsInitializeOptions): DocsFtsRepairResult {
  return runInImmediateTransaction(db, () => {
    const actions: string[] = [];
    let quarantinedTable: string | undefined;
    const existing = getDocsFtsSchemaRow(db);

    if (existing?.sql) {
      if (isFts5VirtualTableSql(existing.sql)) {
        db.exec("DROP TABLE IF EXISTS docs_fts");
        actions.push("dropped existing docs_fts virtual table");
      } else if (existing.type === "table") {
        quarantinedTable = createQuarantineTableName(db);
        db.exec(`ALTER TABLE docs_fts RENAME TO ${quoteSqlIdentifier(quarantinedTable)}`);
        actions.push(`quarantined conflicting docs_fts table as ${quarantinedTable}`);
      } else {
        throw new Error(`Cannot repair docs_fts because an unsupported ${existing.type ?? "object"} named docs_fts exists`);
      }
    }

    for (const shadowTable of listDocsFtsShadowTables(db)) {
      db.exec(`DROP TABLE IF EXISTS ${quoteSqlIdentifier(shadowTable)}`);
      actions.push(`dropped leftover docs FTS shadow table ${shadowTable}`);
    }

    createDocsFtsTable(db);
    actions.push("created docs_fts virtual table");

    if (options.rebuild !== false) {
      db.exec("INSERT INTO docs_fts(docs_fts) VALUES('rebuild')");
      actions.push("rebuilt docs_fts from docs_pages");
    }

    const probeFailure = probeDocsFts(db);
    if (probeFailure) {
      throw new Error(`docs_fts still failed validation after repair: ${probeFailure.cause}`);
    }

    return {
      actions,
      health: availableDocsFtsHealth({
        repaired: true,
        previousFailure,
        repairMessage: actions.join("; "),
        ...(quarantinedTable ? { quarantinedTable } : {}),
      }),
    };
  });
}

export function initializeDocsFts(db: DatabaseSync, options: DocsFtsInitializeOptions = {}): DocsFtsHealth {
  const health = attemptInitializeDocsFts(db);
  if (health.ok || options.repair === false) return recordDocsFtsHealth(db, health, options);

  try {
    const repaired = repairDocsFtsCache(db, health, options);
    return recordDocsFtsHealth(db, repaired.health, options);
  } catch (repairError) {
    const failedRepair = unavailableDocsFtsHealth(
      "repair",
      `Initial failure detected by ${health.detectedBy}: ${health.cause}. Repair failed: ${getErrorMessage(repairError)}`,
    );
    failedRepair.previousFailure = health;
    return recordDocsFtsHealth(db, failedRepair, options);
  }
}

export function getDocsFtsHealth(db: DatabaseSync): DocsFtsHealth {
  return docsFtsHealthByDb.get(db)
    ?? unavailableDocsFtsHealth("schema_probe", "docs FTS health was not recorded for this database connection");
}

/** Open (or create) the bridge database and initialize schema */
export function openDatabase(dataDir: string): DatabaseSync {
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });

  const db = new DatabaseSync(join(dataDir, DB_FILENAME));
  try {
    // Enable WAL mode for better concurrency and performance
    db.exec("PRAGMA journal_mode = WAL");
    // FULL fsyncs each commit, freezing the loop for seconds; NORMAL only risks loss on OS crash.
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA foreign_keys = ON");
    initSchema(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Open an in-memory database (for tests). */
export function openMemoryDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  initSchema(db);
  return db;
}

/** Idempotent DDL; a new column on an existing table also needs a guarded ALTER TABLE here. */
function initSchema(db: DatabaseSync): void {
  db.exec(`
    -- Tasks
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'task',
      muted INTEGER NOT NULL DEFAULT 0,
      deferred INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      groupId TEXT,
      cwd TEXT,
      notes TEXT NOT NULL DEFAULT '',
      instructions TEXT NOT NULL DEFAULT '',
      doneWhen TEXT,
      nextAction TEXT,
      waitingOn TEXT,
      nextTouchAt TEXT,
      priority INTEGER NOT NULL DEFAULT 0,
      "order" INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      completedAt TEXT,
      updatedAt TEXT NOT NULL
    );

    -- Task ↔ Session links
    CREATE TABLE IF NOT EXISTS task_teams (
      taskId TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      coordinatorId TEXT,
      version INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS team_runs (
      id TEXT PRIMARY KEY,
      taskId TEXT NOT NULL REFERENCES task_teams(taskId) ON DELETE CASCADE,
      coordinatorId TEXT NOT NULL,
      active INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS team_run_active_task ON team_runs(taskId) WHERE active=1;
    CREATE UNIQUE INDEX IF NOT EXISTS team_run_active_lead ON team_runs(coordinatorId) WHERE active=1;
    CREATE INDEX IF NOT EXISTS team_run_task ON team_runs(taskId);

    CREATE TABLE IF NOT EXISTS team_outcomes (
      taskId TEXT NOT NULL REFERENCES task_teams(taskId) ON DELETE CASCADE,
      key TEXT NOT NULL,
      revision INTEGER NOT NULL,
      ownerId TEXT NOT NULL,
      title TEXT NOT NULL,
      build TEXT NOT NULL,
      method TEXT NOT NULL,
      kind TEXT NOT NULL,
      progressJson TEXT NOT NULL,
      PRIMARY KEY (taskId, key, revision)
    );

    CREATE TABLE IF NOT EXISTS task_sessions (
      taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      sessionId TEXT NOT NULL,
      linkedAt TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (taskId, sessionId)
    );

    -- Audit trail of changes to a task's "where things stand" fields
    CREATE TABLE IF NOT EXISTS task_momentum_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      at TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('agent', 'user', 'system')),
      sessionId TEXT,
      scheduleId TEXT,
      scheduleName TEXT,
      changesJson TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_momentum_events_task ON task_momentum_events(taskId, id);

    -- Append-only record of what happened in a task; read on demand, never injected in full.
    CREATE TABLE IF NOT EXISTS task_history_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      at TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('agent', 'user', 'system')),
      sessionId TEXT,
      scheduleId TEXT,
      scheduleName TEXT,
      text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_history_entries_task ON task_history_entries(taskId, id);

    -- Entries a history reset moved out; kept apart so no reader of the live table can show them.
    CREATE TABLE IF NOT EXISTS task_history_archived_entries (
      id INTEGER PRIMARY KEY,
      archiveId TEXT NOT NULL,
      archivedAt TEXT NOT NULL,
      taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      at TEXT NOT NULL,
      source TEXT NOT NULL,
      sessionId TEXT,
      scheduleId TEXT,
      scheduleName TEXT,
      text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_history_archived_entries_task
      ON task_history_archived_entries(taskId, archiveId, id);

    -- Task ↔ Work Item links
    CREATE TABLE IF NOT EXISTS task_work_items (
      taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      itemId TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'ado',
      PRIMARY KEY (taskId, itemId, provider)
    );

    -- Task ↔ Pull Request links
    CREATE TABLE IF NOT EXISTS task_pull_requests (
      taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      repoId TEXT NOT NULL,
      repoName TEXT,
      prId INTEGER NOT NULL,
      provider TEXT NOT NULL DEFAULT 'ado',
      PRIMARY KEY (taskId, repoId, prId, provider)
    );

    -- Task groups
    CREATE TABLE IF NOT EXISTS task_groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT 'blue',
      notes TEXT NOT NULL DEFAULT '',
      "order" INTEGER NOT NULL DEFAULT 0,
      collapsed INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    -- Bridge-owned session UX state overlay
    CREATE TABLE IF NOT EXISTS bridge_session_state (
      sessionId TEXT PRIMARY KEY,
      archived INTEGER NOT NULL DEFAULT 0,
      archivedAt TEXT,
      titleOverride TEXT,
      titleOverrideUpdatedAt TEXT,
      pinnedCwd TEXT,
      pinnedCwdUpdatedAt TEXT,
      triggeredBy TEXT,
      scheduleId TEXT,
      scheduleName TEXT,
      lastVisibleActivityAt TEXT,
      lastAttentionAt TEXT,
      hiddenReason TEXT,
      hiddenAt TEXT,
      terminalOverlayJson TEXT,
      pendingAutoName INTEGER NOT NULL DEFAULT 0,
      pendingAutoNameReplaceTitle TEXT,
      promptProfile TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bridge_session_state_archived
      ON bridge_session_state(archived);
    CREATE INDEX IF NOT EXISTS idx_bridge_session_state_lastVisibleActivityAt
      ON bridge_session_state(lastVisibleActivityAt);

    -- Per-run schedule history
    CREATE TABLE IF NOT EXISTS schedule_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scheduleId TEXT NOT NULL,
      sessionId TEXT NOT NULL,
      recordedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS schedule_run_claims (
      scheduleId TEXT NOT NULL,
      runKey TEXT NOT NULL,
      source TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'claimed',
      claimedAt TEXT NOT NULL,
      leaseExpiresAt TEXT NOT NULL,
      finishedAt TEXT,
      sessionId TEXT,
      PRIMARY KEY (scheduleId, runKey)
    );
    -- Settings (key-value, main entry is key='app')
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- Schedules
    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      taskId TEXT NOT NULL,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      type TEXT NOT NULL,
      cron TEXT,
      runAt TEXT,
      timezone TEXT,
      -- No longer read (schedules follow modelTier); kept so an older release can still write them.
      model TEXT,
      reasoningEffort TEXT,
      contextTier TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      lastSessionId TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      lastRunAt TEXT,
      nextRunAt TEXT,
      runCount INTEGER NOT NULL DEFAULT 0,
      maxRuns INTEGER,
      expiresAt TEXT,
      autoArchiveKeep INTEGER,
      promptProfile TEXT,
      modelTier TEXT
    );

    -- Read state
    CREATE TABLE IF NOT EXISTS read_state (
      sessionId TEXT PRIMARY KEY,
      lastReadAt TEXT NOT NULL
    );

    -- Checklist items (per-task checklists or global/unparented)
    CREATE TABLE IF NOT EXISTS checklist_items (
      id TEXT PRIMARY KEY,
      taskId TEXT REFERENCES tasks(id) ON DELETE CASCADE,
      text TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0,
      "order" INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      completedAt TEXT,
      deadline TEXT
    );

    -- Indexes for common queries
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    CREATE INDEX IF NOT EXISTS idx_task_sessions_session ON task_sessions(sessionId);
    CREATE INDEX IF NOT EXISTS idx_schedules_taskId ON schedules(taskId);
    CREATE INDEX IF NOT EXISTS idx_schedules_enabled ON schedules(enabled);
    CREATE INDEX IF NOT EXISTS idx_schedules_enabled_nextRunAt ON schedules(enabled, nextRunAt);
    CREATE INDEX IF NOT EXISTS idx_schedule_runs_schedule ON schedule_runs(scheduleId, recordedAt DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_schedule_run_claims_status ON schedule_run_claims(status, leaseExpiresAt);
    CREATE INDEX IF NOT EXISTS idx_checklist_items_taskId ON checklist_items(taskId);

    CREATE TABLE IF NOT EXISTS voice_jobs (
      id TEXT PRIMARY KEY,
      composerKey TEXT NOT NULL,
      taskId TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      targetSessionId TEXT,
      status TEXT NOT NULL,
      audioPath TEXT NOT NULL,
      transcript TEXT,
      error TEXT,
      mode TEXT,
      speechGapSeconds REAL,
      speechGapStart REAL,
      reviewReason TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_voice_jobs_composer ON voice_jobs(composerKey);
    CREATE INDEX IF NOT EXISTS idx_voice_jobs_target_session ON voice_jobs(targetSessionId);
    CREATE INDEX IF NOT EXISTS idx_voice_jobs_status ON voice_jobs(status);
    CREATE INDEX IF NOT EXISTS idx_voice_jobs_updated ON voice_jobs(updatedAt);
    CREATE INDEX IF NOT EXISTS idx_voice_jobs_taskId ON voice_jobs(taskId);

    -- Helm conversations: orchestration chats kept out of the normal session lists.
    -- At most one row is current (the phone app's); any number are open side by side on the web.
    CREATE TABLE IF NOT EXISTS helm_conversations (
      sessionId TEXT PRIMARY KEY,
      createdAt TEXT NOT NULL,
      lastActiveAt TEXT NOT NULL,
      turnCount INTEGER NOT NULL DEFAULT 0,
      isCurrent INTEGER NOT NULL DEFAULT 0,
      kept INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_helm_conversations_lastActiveAt ON helm_conversations(lastActiveAt);

    -- Any chat can be pinned. Remember unpins so a late browser import cannot undo them.
    CREATE TABLE IF NOT EXISTS helm_pins (
      position INTEGER PRIMARY KEY,
      sessionId TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK (state IN ('pinned', 'unpinned', 'deleted'))
    );

    -- Helm's brief and memory: layered memory, one row per run (with its brief), item states, feedback,
    -- routine things it handled (undoable) and its settings.
    CREATE TABLE IF NOT EXISTS helm_memory (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      key TEXT,
      text TEXT NOT NULL,
      source TEXT,
      author TEXT NOT NULL,
      status TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      confirmedAt TEXT NOT NULL,
      uses INTEGER NOT NULL DEFAULT 0,
      fromSources TEXT,
      owner TEXT,
      holdUntil TEXT,
      basis TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_helm_memory_key ON helm_memory(kind, key) WHERE key IS NOT NULL AND status != 'forgotten';
    CREATE TABLE IF NOT EXISTS helm_runs (
      id TEXT PRIMARY KEY,
      sessionId TEXT NOT NULL UNIQUE,
      trigger TEXT NOT NULL,
      rebuild INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      startedAt TEXT NOT NULL,
      finishedAt TEXT,
      error TEXT,
      model TEXT,
      effort TEXT,
      credits REAL,
      changeCount INTEGER,
      bridgesJson TEXT,
      contextJson TEXT,
      briefJson TEXT,
      changesJson TEXT,
      sessionDeleted INTEGER NOT NULL DEFAULT 0,
      sourcesJson TEXT,
      fromSourcesJson TEXT,
      publishedKind TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_helm_runs_startedAt ON helm_runs(startedAt);
    CREATE TABLE IF NOT EXISTS helm_item_state (
      runId TEXT NOT NULL,
      itemId TEXT NOT NULL,
      status TEXT NOT NULL,
      outcome TEXT,
      updatedAt TEXT NOT NULL,
      PRIMARY KEY (runId, itemId)
    );
    CREATE TABLE IF NOT EXISTS helm_feedback (
      id TEXT PRIMARY KEY,
      runId TEXT NOT NULL,
      itemId TEXT NOT NULL,
      kind TEXT NOT NULL,
      note TEXT,
      itemTitle TEXT,
      at TEXT NOT NULL,
      consumedByRun TEXT
    );
    CREATE TABLE IF NOT EXISTS helm_handled (
      id TEXT PRIMARY KEY,
      runId TEXT NOT NULL,
      kind TEXT NOT NULL,
      bridge TEXT NOT NULL,
      sessionId TEXT NOT NULL,
      title TEXT NOT NULL,
      why TEXT NOT NULL,
      previousReadAt TEXT,
      readThrough TEXT,
      at TEXT NOT NULL,
      undoneAt TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_helm_handled_runId ON helm_handled(runId);
    CREATE TABLE IF NOT EXISTS helm_kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- Docs knowledge base — structured metadata table
    CREATE TABLE IF NOT EXISTS docs_pages (
      rowid INTEGER PRIMARY KEY,
      path TEXT UNIQUE NOT NULL,
      title TEXT,
      tags TEXT,
      body TEXT,
      frontmatter_json TEXT,
      folder TEXT,
      created TEXT,
      modified TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_docs_pages_folder ON docs_pages(folder);

    -- Telemetry spans (performance profiling)
    CREATE TABLE IF NOT EXISTS telemetry_spans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      sessionId TEXT,
      duration REAL NOT NULL,
      metadata TEXT,
      source TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_telemetry_name ON telemetry_spans(name);
    CREATE INDEX IF NOT EXISTS idx_telemetry_session ON telemetry_spans(sessionId);
    CREATE INDEX IF NOT EXISTS idx_telemetry_session_name_latest ON telemetry_spans(sessionId, name, source, createdAt DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_telemetry_created ON telemetry_spans(createdAt);
    CREATE TABLE IF NOT EXISTS telemetry_ingest_keys (
      id TEXT PRIMARY KEY,
      createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_telemetry_ingest_keys_created ON telemetry_ingest_keys(createdAt);

    -- Provider-neutral per-session context telemetry
    CREATE TABLE IF NOT EXISTS session_context_summary (
      sessionId TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      providerSessionId TEXT,
      updatedAt TEXT NOT NULL,
      currentModel TEXT,
      latestBridgeTurnId TEXT,
      latestSnapshotAt TEXT,
      contextWindow INTEGER,
      tokensUsed INTEGER,
      tokensRemaining INTEGER,
      usageRatio REAL,
      modelUsageJson TEXT,
      provenanceJson TEXT,
      contextWindowCapability TEXT NOT NULL DEFAULT 'unavailable',
      modelUsageCapability TEXT NOT NULL DEFAULT 'unavailable',
      snapshotCount INTEGER NOT NULL DEFAULT 0,
      compactionCount INTEGER NOT NULL DEFAULT 0,
      truncationCount INTEGER NOT NULL DEFAULT 0,
      shutdownCount INTEGER NOT NULL DEFAULT 0,
      lastSnapshotHash TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_session_context_summary_provider
      ON session_context_summary(provider, providerSessionId);
    CREATE TABLE IF NOT EXISTS session_context_turns (
      sessionId TEXT NOT NULL,
      bridgeTurnId TEXT NOT NULL,
      provider TEXT NOT NULL,
      providerSessionId TEXT,
      providerTurnId TEXT,
      attribution TEXT NOT NULL,
      startedAt TEXT,
      endedAt TEXT,
      latestEventAt TEXT,
      model TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      PRIMARY KEY (sessionId, bridgeTurnId)
    );
    CREATE INDEX IF NOT EXISTS idx_session_context_turns_provider
      ON session_context_turns(provider, providerSessionId, providerTurnId);
    CREATE TABLE IF NOT EXISTS session_context_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sessionId TEXT NOT NULL,
      provider TEXT NOT NULL,
      providerSessionId TEXT,
      providerEventId TEXT,
      providerTurnId TEXT,
      bridgeTurnId TEXT,
      attribution TEXT NOT NULL,
      type TEXT NOT NULL,
      occurredAt TEXT NOT NULL,
      model TEXT,
      contextWindow INTEGER,
      tokensUsed INTEGER,
      tokensRemaining INTEGER,
      usageRatio REAL,
      modelUsageJson TEXT,
      provenanceJson TEXT,
      metadataJson TEXT,
      dedupeKey TEXT NOT NULL,
      snapshotHash TEXT,
      contextWindowCapability TEXT NOT NULL DEFAULT 'unavailable',
      modelUsageCapability TEXT NOT NULL DEFAULT 'unavailable',
      createdAt TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_session_context_events_dedupe
      ON session_context_events(sessionId, dedupeKey);
    CREATE INDEX IF NOT EXISTS idx_session_context_events_session_recent
      ON session_context_events(sessionId, occurredAt DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_session_context_events_provider
      ON session_context_events(provider, providerSessionId, providerEventId);
    CREATE TABLE IF NOT EXISTS session_context_backfills (
      sessionId TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      providerSessionId TEXT,
      eventsPath TEXT NOT NULL,
      fileSize INTEGER NOT NULL,
      mtimeMs REAL NOT NULL,
      backfilledAt TEXT NOT NULL,
      normalizerVersion INTEGER NOT NULL DEFAULT 0
    );

    -- Canonical MCP server registry
    CREATE TABLE IF NOT EXISTS mcp_servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      config TEXT NOT NULL,
      enabledByDefault INTEGER NOT NULL DEFAULT 0,
      enabledForHelm INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_servers_enabledByDefault ON mcp_servers(enabledByDefault);

    -- Tags
    CREATE TABLE IF NOT EXISTS tags (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      nameKey TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT 'slate',
      instructions TEXT NOT NULL DEFAULT '',
      "order" INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    -- Tag ↔ Entity junction
    CREATE TABLE IF NOT EXISTS entity_tags (
      entityType TEXT NOT NULL,
      entityId TEXT NOT NULL,
      tagId TEXT NOT NULL,
      PRIMARY KEY (entityType, entityId, tagId),
      FOREIGN KEY (tagId) REFERENCES tags(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_entity_tags_tag ON entity_tags(tagId);

    -- Tag ↔ canonical MCP server references
    CREATE TABLE IF NOT EXISTS tag_mcp_server_refs (
      tagId TEXT NOT NULL,
      serverId TEXT NOT NULL,
      PRIMARY KEY (tagId, serverId),
      FOREIGN KEY (tagId) REFERENCES tags(id) ON DELETE CASCADE,
      FOREIGN KEY (serverId) REFERENCES mcp_servers(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_tag_mcp_server_refs_server ON tag_mcp_server_refs(serverId);

    -- Deferred prompts (same-session deferred execution)
    CREATE TABLE IF NOT EXISTS deferred_prompts (
      id TEXT PRIMARY KEY,
      sessionId TEXT NOT NULL,
      prompt TEXT NOT NULL,
      purpose TEXT NOT NULL DEFAULT 'defer',
      sourceId TEXT,
      runAt TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      claimToken TEXT,
      leaseExpiresAt TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      lastError TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_deferred_prompts_status_runAt
      ON deferred_prompts(status, runAt);
    CREATE INDEX IF NOT EXISTS idx_deferred_prompts_sessionId_status_runAt
      ON deferred_prompts(sessionId, status, runAt);

    -- Accepted runs still in flight. A row that survives to the next boot marks a run
    -- cut off by a server kill or crash, since graceful shutdown drives runs to idle.
    -- retryScheduled is 1 while lastResumedAt names a resume that was put off, not one made at once.
    CREATE TABLE IF NOT EXISTS interrupted_run_markers (
      sessionId TEXT PRIMARY KEY,
      attentionMode TEXT NOT NULL,
      acceptedAt TEXT NOT NULL,
      lastResumedAt TEXT,
      retryScheduled INTEGER NOT NULL DEFAULT 0
    );

    -- Commands the agent left running in a session's attached shell. stoppedAt is NULL while the
    -- command runs in a loaded session. A row that keeps it NULL to the next boot was cut off by
    -- the server stopping; a row with stoppedAt set is a loss the agent has not been told about.
    -- pid is the command's process, which can outlive a crash of the server or the runtime.
    CREATE TABLE IF NOT EXISTS background_command_markers (
      sessionId TEXT NOT NULL,
      shellId TEXT NOT NULL,
      startedAt TEXT NOT NULL,
      description TEXT,
      command TEXT,
      stoppedAt TEXT,
      stoppedBy TEXT,
      pid INTEGER,
      PRIMARY KEY (sessionId, shellId, startedAt)
    );

    -- Recurring same-session deferred execution loops
    CREATE TABLE IF NOT EXISTS defer_loops (
      id TEXT PRIMARY KEY,
      sessionId TEXT NOT NULL,
      name TEXT,
      prompt TEXT NOT NULL,
      checkpoint TEXT,
      intervalSeconds INTEGER NOT NULL,
      nextRunAt TEXT NOT NULL,
      status TEXT NOT NULL,
      runCount INTEGER NOT NULL DEFAULT 0,
      maxRuns INTEGER,
      expiresAt TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      claimToken TEXT,
      leaseExpiresAt TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      lastError TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_defer_loops_status_nextRunAt
      ON defer_loops(status, nextRunAt);
    CREATE INDEX IF NOT EXISTS idx_defer_loops_sessionId_status_nextRunAt
      ON defer_loops(sessionId, status, nextRunAt);

    -- Triggers: every automation (chat wake-ups, task chats, new tasks). See src/server/triggers.
    CREATE TABLE IF NOT EXISTS triggers (
      id TEXT PRIMARY KEY,
      name TEXT,
      prompt TEXT NOT NULL,
      sessionId TEXT,
      taskId TEXT,
      lane TEXT NOT NULL,
      whenJson TEXT NOT NULL,
      checkJson TEXT,
      actionJson TEXT NOT NULL,
      status TEXT NOT NULL,
      nextRunAt TEXT,
      runNow INTEGER NOT NULL DEFAULT 0,
      runCount INTEGER NOT NULL DEFAULT 0,
      fireCount INTEGER NOT NULL DEFAULT 0,
      maxRuns INTEGER,
      expiresAt TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      claimToken TEXT,
      leaseExpiresAt TEXT,
      lastError TEXT,
      lastRunAt TEXT,
      lastFiredAt TEXT,
      lastSessionId TEXT,
      lastTaskId TEXT,
      checkpoint TEXT,
      lastCheckJson TEXT,
      checkPendingJson TEXT,
      createdBySessionId TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_triggers_lane_status_nextRunAt ON triggers(lane, status, nextRunAt);
    CREATE INDEX IF NOT EXISTS idx_triggers_session_status ON triggers(sessionId, status);
    CREATE INDEX IF NOT EXISTS idx_triggers_task_status ON triggers(taskId, status);

    -- Chats (and tasks) a trigger started
    CREATE TABLE IF NOT EXISTS trigger_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      triggerId TEXT NOT NULL,
      sessionId TEXT NOT NULL,
      taskId TEXT,
      occurrence TEXT,
      recordedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_trigger_runs_trigger ON trigger_runs(triggerId, recordedAt DESC, id DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_trigger_runs_occurrence
      ON trigger_runs(triggerId, occurrence) WHERE occurrence IS NOT NULL;

    DROP TABLE IF EXISTS push_subscriptions;

    -- Durable management jobs (self update / staging preview / staging deploy)
    CREATE TABLE IF NOT EXISTS management_jobs (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      input TEXT NOT NULL DEFAULT '{}',
      result TEXT,
      error TEXT,
      logPath TEXT,
      runnerPid INTEGER,
      heartbeatAt TEXT,
      cancelRequestedAt TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      startedAt TEXT,
      completedAt TEXT,
      originSessionId TEXT,
      CHECK (type IN ('self_update', 'staging_preview', 'staging_deploy')),
      CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled'))
    );
    CREATE INDEX IF NOT EXISTS idx_management_jobs_status_created
      ON management_jobs(status, createdAt);
    CREATE INDEX IF NOT EXISTS idx_management_jobs_active_update_deploy
      ON management_jobs(type, status, createdAt);
    CREATE INDEX IF NOT EXISTS idx_management_jobs_heartbeat
      ON management_jobs(status, heartbeatAt);

    -- Last-known-good cache of SDK-provided model token prices.
    CREATE TABLE IF NOT EXISTS copilot_model_prices (
      id TEXT PRIMARY KEY,
      name TEXT,
      metadataJson TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS copilot_usage_sessions (
      sessionId TEXT PRIMARY KEY,
      parserVersion INTEGER NOT NULL,
      fingerprintJson TEXT NOT NULL,
      resultJson TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS copilot_usage_scan_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      completedAt TEXT
    );

    -- Durable event-log stats folds so large session logs resume scanning after restarts
    CREATE TABLE IF NOT EXISTS event_log_stats_folds (
      sessionId TEXT NOT NULL,
      eventsPath TEXT NOT NULL,
      schemaVersion INTEGER NOT NULL,
      scannedBytes INTEGER NOT NULL,
      fingerprint TEXT NOT NULL,
      fileId TEXT NOT NULL,
      stateJson TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      PRIMARY KEY (sessionId, eventsPath)
    );
    CREATE INDEX IF NOT EXISTS idx_event_log_stats_folds_updated ON event_log_stats_folds(updatedAt);

    -- Calendar events the Bridge owns. Timed events keep UTC instants; all-day events keep dates.
    CREATE TABLE IF NOT EXISTS calendar_events (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      allDay INTEGER NOT NULL DEFAULT 0,
      start TEXT NOT NULL,
      "end" TEXT NOT NULL,
      timezone TEXT NOT NULL,
      repeatEvery TEXT,
      repeatInterval INTEGER,
      repeatUntil TEXT,
      location TEXT,
      notes TEXT,
      taskId TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      createdBy TEXT NOT NULL DEFAULT 'user',
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      externalId TEXT,
      source TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_calendar_events_taskId ON calendar_events(taskId);

    -- The browser's id for a chat message, by the runtime id of the user message it was sent as
    CREATE TABLE IF NOT EXISTS chat_message_client_ids (
      sessionId TEXT NOT NULL,
      messageId TEXT NOT NULL,
      clientMessageId TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      PRIMARY KEY (sessionId, messageId)
    );

    -- Durable idempotency log for session_open_task_chat tool calls across restarts
    CREATE TABLE IF NOT EXISTS open_task_chat_calls (
      callKey TEXT PRIMARY KEY,
      taskId TEXT,
      requestText TEXT NOT NULL,
      sessionId TEXT NOT NULL,
      taskLinked INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_open_task_chat_calls_updated
      ON open_task_chat_calls(updatedAt);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_tags_name_key ON tags(nameKey);
    CREATE INDEX IF NOT EXISTS idx_tasks_nextTouchAt ON tasks(nextTouchAt);
    CREATE INDEX IF NOT EXISTS idx_bridge_session_state_lastAttentionAt
      ON bridge_session_state(lastAttentionAt);
  `);

  const addColumn = (table: string, column: string, definition: string) => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (columns.some((existing) => existing.name === column)) return;
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    } catch (error) {
      // The management job runner opens the same database and may have added it first.
      // agent-text-audit: error (SQLite errors)
      if (!/duplicate column name/i.test(error instanceof Error ? error.message : String(error))) throw error;
    }
  };
  addColumn("bridge_session_state", "promptProfile", "TEXT");
  addColumn("bridge_session_state", "pendingHandoffSummary", "TEXT");
  addColumn("session_context_summary", "lastClearedAt", "TEXT");
  addColumn("schedules", "promptProfile", "TEXT");
  addColumn("schedules", "modelTier", "TEXT");
  // Playbooks replace prompt profiles; Monitor chats and schedules become Watch.
  addColumn("bridge_session_state", "playbook", "TEXT");
  addColumn("bridge_session_state", "playbookSource", "TEXT");
  addColumn("bridge_session_state", "lastReplyPreview", "TEXT");
  addColumn("schedules", "playbook", "TEXT");
  addColumn("tasks", "playbook", "TEXT");
  addColumn("mcp_servers", "enabledForHelm", "INTEGER NOT NULL DEFAULT 0");
  db.exec(`
    UPDATE bridge_session_state SET playbook = 'watch', playbookSource = 'user'
      WHERE promptProfile = 'monitor' AND playbook IS NULL;
    UPDATE schedules SET playbook = 'watch' WHERE promptProfile = 'monitor' AND playbook IS NULL;
    CREATE TABLE IF NOT EXISTS skill_usage (
      skillName TEXT PRIMARY KEY,
      useCount INTEGER NOT NULL DEFAULT 0,
      lastUsedAt TEXT NOT NULL,
      lastSessionId TEXT
    );
  `);
  // A task's page: one HTML document an agent published for the user to see where the task stands.
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_pages (
      taskId TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      html TEXT NOT NULL,
      sessionId TEXT,
      updatedAt TEXT NOT NULL
    );
  `);
  // What verify_complete recorded: the evidence a chat showed that its work was done.
  db.exec(`
    CREATE TABLE IF NOT EXISTS completion_reports (
      id TEXT PRIMARY KEY,
      sessionId TEXT NOT NULL,
      taskId TEXT,
      playbook TEXT,
      playbookLabel TEXT,
      status TEXT NOT NULL,
      summary TEXT NOT NULL,
      evidenceJson TEXT NOT NULL,
      unverifiedJson TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_completion_reports_session ON completion_reports(sessionId, createdAt);
    CREATE INDEX IF NOT EXISTS idx_completion_reports_task ON completion_reports(taskId, createdAt);
  `);
  addColumn("completion_reports", "notesJson", "TEXT NOT NULL DEFAULT '[]'");
  addColumn("completion_reports", "openReviewIndexesJson", "TEXT");
  db.exec(`CREATE INDEX IF NOT EXISTS idx_open_reviews ON completion_reports(createdAt)
    WHERE openReviewIndexesJson IS NOT NULL`);
  // Suggested chats on a task (shared/task-starters.ts). A new set replaces the task's open ones.
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_starters (
      id TEXT PRIMARY KEY,
      taskId TEXT NOT NULL,
      position INTEGER NOT NULL,
      label TEXT NOT NULL,
      prompt TEXT NOT NULL,
      playbook TEXT,
      source TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      usedAt TEXT,
      dismissedAt TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_task_starters_task ON task_starters(taskId, position);
  `);
  // Each refresh of a task's suggested chats, for the auto-refresh cooldown and daily cap.
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_starter_refreshes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      taskId TEXT NOT NULL,
      trigger TEXT NOT NULL,
      startedAt TEXT NOT NULL,
      finishedAt TEXT,
      outcome TEXT,
      count INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_task_starter_refreshes_task ON task_starter_refreshes(taskId, startedAt);
    CREATE INDEX IF NOT EXISTS idx_task_starter_refreshes_started ON task_starter_refreshes(trigger, startedAt);
  `);
  // An event's ID in the calendar it was imported from, so a repeat import updates it in place.
  addColumn("calendar_events", "externalId", "TEXT");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_calendar_events_externalId ON calendar_events(externalId) WHERE externalId IS NOT NULL");
  // The calendar an imported event comes from, so the calendar can say where it came from.
  addColumn("calendar_events", "source", "TEXT");
  // Side-by-side model comparison pairs (model-comparison.ts); kept when a chat is deleted.
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_comparisons (
      id TEXT PRIMARY KEY,
      testStartedAt TEXT NOT NULL,
      mainSessionId TEXT NOT NULL UNIQUE,
      twinSessionId TEXT UNIQUE,
      mainArm TEXT NOT NULL CHECK (mainArm IN ('a', 'b')),
      setupsJson TEXT NOT NULL,
      taskId TEXT,
      playbook TEXT,
      status TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      promptAt TEXT,
      twinStartedAt TEXT,
      metricsJson TEXT,
      judgementJson TEXT,
      userVote TEXT CHECK (userVote IN ('a', 'b', 'tie')),
      votedAt TEXT,
      failure TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_model_comparisons_test ON model_comparisons(testStartedAt);
    CREATE INDEX IF NOT EXISTS idx_model_comparisons_status ON model_comparisons(status);
  `);
  addColumn("model_comparisons", "twinStartedAt", "TEXT");
  addColumn("model_comparisons", "twinRepo", "TEXT");
  addColumn("model_comparisons", "twinWorktree", "TEXT");
  addColumn("model_comparisons", "combinedAt", "TEXT");
  addColumn("model_comparisons", "combinedArm", "TEXT");
  addColumn("model_comparisons", "dismissedAt", "TEXT");
  // Trajectory classifier results per graded chat: labels, metrics, token counts, never transcript.
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_grades (
      sessionId TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('graded', 'skipped')),
      reason TEXT,
      detail TEXT,
      gradedAt TEXT NOT NULL,
      trajectoryFingerprint TEXT,
      eventCount INTEGER NOT NULL DEFAULT 0,
      inputTokens INTEGER NOT NULL DEFAULT 0,
      outputTokens INTEGER NOT NULL DEFAULT 0,
      cachedInputTokens INTEGER NOT NULL DEFAULT 0,
      result TEXT
    );
  `);
  // One receipt per chat watching another for its result (session-watch-store.ts).
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_watches (
      id TEXT PRIMARY KEY,
      watcherSessionId TEXT NOT NULL,
      targetSessionId TEXT NOT NULL,
      source TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'fired', 'cancelled')),
      dispatches INTEGER NOT NULL DEFAULT 1,
      createdAt TEXT NOT NULL,
      armedAt TEXT NOT NULL,
      acceptedAt TEXT,
      turnEndedAt TEXT,
      notifiedQuestionIdsJson TEXT NOT NULL DEFAULT '[]',
      firedAt TEXT,
      outcome TEXT,
      inlineToolCallId TEXT,
      resultJson TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_session_watches_active_pair
      ON session_watches(watcherSessionId, targetSessionId) WHERE status = 'active';
    CREATE INDEX IF NOT EXISTS idx_session_watches_target ON session_watches(targetSessionId, status);
    CREATE INDEX IF NOT EXISTS idx_session_watches_watcher ON session_watches(watcherSessionId, status);
  `);

  const taskColumns = db.prepare("PRAGMA table_info(tasks)").all();
  if (!taskColumns.some(column => column.name === "deferred")) {
    db.exec("ALTER TABLE tasks ADD COLUMN deferred INTEGER NOT NULL DEFAULT 0");
  }
  if (!taskColumns.some(column => column.name === "instructions")) {
    try {
      db.exec("ALTER TABLE tasks ADD COLUMN instructions TEXT NOT NULL DEFAULT ''");
    } catch (error) {
      // The management job runner opens the same database and may have added it first.
      // agent-text-audit: error (SQLite errors)
      if (!/duplicate column name/i.test(error instanceof Error ? error.message : String(error))) throw error;
    }
  }

  const managementJobColumns = db.prepare("PRAGMA table_info(management_jobs)").all() as Array<{ name: string }>;
  if (!managementJobColumns.some((column) => column.name === "originSessionId")) {
    try {
      db.exec("ALTER TABLE management_jobs ADD COLUMN originSessionId TEXT");
    } catch (error) {
      // The management job runner opens the same database and may have added it first.
      // agent-text-audit: error (SQLite errors)
      if (!/duplicate column name/i.test(error instanceof Error ? error.message : String(error))) throw error;
    }
  }

  const voiceJobColumns = db.prepare("PRAGMA table_info(voice_jobs)").all() as Array<{ name: string }>;
  for (const [column, type] of [["mode", "TEXT"], ["speechGapSeconds", "REAL"], ["speechGapStart", "REAL"], ["reviewReason", "TEXT"]] as const) {
    if (voiceJobColumns.some((existing) => existing.name === column)) continue;
    try {
      db.exec(`ALTER TABLE voice_jobs ADD COLUMN ${column} ${type}`);
    } catch (error) {
      // The management job runner opens the same database and may have added it first.
      // agent-text-audit: error (SQLite errors)
      if (!/duplicate column name/i.test(error instanceof Error ? error.message : String(error))) throw error;
    }
  }

  const deferLoopColumns = new Set(
    (db.prepare("PRAGMA table_info(defer_loops)").all() as Array<{ name: string }>)
      .map((column) => column.name),
  );
  if (!deferLoopColumns.has("checkpoint")) {
    db.exec("ALTER TABLE defer_loops ADD COLUMN checkpoint TEXT");
  }
  // A recurring defer's check command and what its last run printed.
  for (const column of ["checkSpec", "checkFingerprint", "checkOutput", "lastCheckAt", "lastCheckOutcome", "checkPending"]) {
    if (!deferLoopColumns.has(column)) db.exec(`ALTER TABLE defer_loops ADD COLUMN ${column} TEXT`);
  }

  const backgroundCommandColumns = new Set(
    (db.prepare("PRAGMA table_info(background_command_markers)").all() as Array<{ name: string }>)
      .map((column) => column.name),
  );
  if (!backgroundCommandColumns.has("pid")) {
    try {
      db.exec("ALTER TABLE background_command_markers ADD COLUMN pid INTEGER");
    } catch (error) {
      // The management job runner opens the same database and may have added it first.
      // agent-text-audit: error (SQLite errors)
      if (!/duplicate column name/i.test(error instanceof Error ? error.message : String(error))) throw error;
    }
  }

  const interruptedRunColumns = new Set(
    (db.prepare("PRAGMA table_info(interrupted_run_markers)").all() as Array<{ name: string }>)
      .map((column) => column.name),
  );
  if (!interruptedRunColumns.has("retryScheduled")) {
    try {
      db.exec("ALTER TABLE interrupted_run_markers ADD COLUMN retryScheduled INTEGER NOT NULL DEFAULT 0");
    } catch (error) {
      // The management job runner opens the same database and may have added it first.
      // agent-text-audit: error (SQLite errors)
      if (!/duplicate column name/i.test(error instanceof Error ? error.message : String(error))) throw error;
    }
  }

  // Helm's sources per run and memory entry, its last reply per thread, and when briefs were seen.
  const helmConversationColumns = new Set((db.prepare("PRAGMA table_info(helm_conversations)").all() as Array<{ name: string }>).map((entry) => entry.name));
  if (!helmConversationColumns.has("isOpen")) {
    db.exec("ALTER TABLE helm_conversations ADD COLUMN isOpen INTEGER NOT NULL DEFAULT 0");
    db.exec("UPDATE helm_conversations SET isOpen = isCurrent");
  }
  for (const [table, column] of [
    ["helm_memory", "fromSources"], ["helm_runs", "sourcesJson"], ["helm_runs", "fromSourcesJson"],
    ["helm_conversations", "lastReplyAt"], ["helm_conversations", "cardJson"],
    ["helm_runs", "seenAt"], ["helm_runs", "publishedKind"],
    ["helm_runs", "sessionReleasedAt"],
    // Thread lines: whose move a task is, how long it holds off, and the task fields it read.
    ["helm_memory", "owner"], ["helm_memory", "holdUntil"], ["helm_memory", "basis"],
  ] as const) {
    const columns = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((entry) => entry.name));
    if (columns.has(column)) continue;
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
      // Briefs written before Bridge tracked this count as seen, so the update does not light Home.
      if (column === "seenAt") db.exec("UPDATE helm_runs SET seenAt = COALESCE(finishedAt, startedAt) WHERE seenAt IS NULL");
    } catch (error) {
      // agent-text-audit: error (SQLite errors)
      if (!/duplicate column name/i.test(error instanceof Error ? error.message : String(error))) throw error;
    }
  }
  // Thread owners stored under the user's old owner value now read "user".
  db.exec(`UPDATE helm_memory SET owner = 'user'
    WHERE owner IS NOT NULL AND owner != '' AND owner NOT IN ('user', 'agent', 'others', 'nobody')`);

  const contextBackfillColumns = new Set(
    (db.prepare("PRAGMA table_info(session_context_backfills)").all() as Array<{ name: string }>)
      .map((column) => column.name),
  );
  if (!contextBackfillColumns.has("normalizerVersion")) {
    db.exec("ALTER TABLE session_context_backfills ADD COLUMN normalizerVersion INTEGER NOT NULL DEFAULT 0");
  }

  const deferredPromptColumns = new Set(
    (db.prepare("PRAGMA table_info(deferred_prompts)").all() as Array<{ name: string }>)
      .map((column) => column.name),
  );
  if (!deferredPromptColumns.has("peerJson")) db.exec("ALTER TABLE deferred_prompts ADD COLUMN peerJson TEXT");
  if (!deferredPromptColumns.has("peerRuntime")) db.exec("ALTER TABLE deferred_prompts ADD COLUMN peerRuntime TEXT");
  if (!db.prepare("SELECT 1 FROM pragma_table_info('session_watches') WHERE name = 'peerIdsJson'").get()) {
    db.exec("ALTER TABLE session_watches ADD COLUMN peerIdsJson TEXT NOT NULL DEFAULT '[]'");
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('session_watches') WHERE name = 'firstIdleJson'").get()) {
    db.exec("ALTER TABLE session_watches ADD COLUMN firstIdleJson TEXT");
  }
  const needsPurposeColumn = !deferredPromptColumns.has("purpose");
  const needsSourceIdColumn = !deferredPromptColumns.has("sourceId");
  const hasMessageOutbox = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_message_outbox'",
  ).get();
  if (needsPurposeColumn || needsSourceIdColumn || hasMessageOutbox) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (needsPurposeColumn) {
        db.exec("ALTER TABLE deferred_prompts ADD COLUMN purpose TEXT NOT NULL DEFAULT 'defer'");
      }
      if (needsSourceIdColumn) {
        db.exec("ALTER TABLE deferred_prompts ADD COLUMN sourceId TEXT");
      }
      if (hasMessageOutbox) {
        db.exec(`
          DELETE FROM deferred_prompts
          WHERE id IN (
            SELECT prompt.id
            FROM deferred_prompts prompt
            JOIN session_message_outbox outbox ON outbox.id = prompt.id
            WHERE prompt.sessionId = outbox.sessionId AND prompt.prompt = outbox.prompt
          )
        `);
        const conflicts = db.prepare(`
          SELECT outbox.id
          FROM session_message_outbox outbox
          JOIN deferred_prompts prompt ON prompt.id = outbox.id
        `).all() as Array<{ id: string }>;
        const rekeyConflict = db.prepare(`
          UPDATE session_message_outbox
          SET id = ?, prompt = replace(prompt, ?, ?)
          WHERE id = ?
        `);
        for (const conflict of conflicts) {
          const replacementId = randomUUID();
          rekeyConflict.run(
            replacementId,
            `deliveryId: ${conflict.id}`,
            `deliveryId: ${replacementId}`,
            conflict.id,
          );
        }
        db.exec(`
          INSERT INTO deferred_prompts
            (id, sessionId, prompt, purpose, sourceId, runAt, status, attempts,
             claimToken, leaseExpiresAt, createdAt, updatedAt, lastError)
          SELECT id, sessionId, prompt, 'delivery', sourceId, availableAt, status, attempts,
                 claimToken, leaseExpiresAt, createdAt, updatedAt, lastError
          FROM session_message_outbox;
          DROP TABLE session_message_outbox;
        `);
      }
      if (needsPurposeColumn || needsSourceIdColumn) {
        const legacyDeliveryRows = db.prepare(`
          SELECT id, prompt
          FROM deferred_prompts
          WHERE purpose = 'defer' AND prompt LIKE '<deferred-work-result>%'
        `).all() as Array<{ id: string; prompt: string }>;
        const markLegacyDelivery = db.prepare(`
          UPDATE deferred_prompts
          SET purpose = 'delivery', sourceId = ?,
              status = CASE WHEN status = 'completed' THEN status ELSE 'pending' END,
              attempts = CASE WHEN status = 'completed' THEN attempts ELSE 0 END,
              claimToken = NULL, leaseExpiresAt = NULL, lastError = NULL
          WHERE id = ?
        `);
        for (const row of legacyDeliveryRows) {
          const parsed = parseTriggerResultPrompt(row.prompt);
          if (parsed) markLegacyDelivery.run(triggerDeliverySourceId(parsed.triggerId), row.id);
        }
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  initializeDashboardRetirementSchema(db);
  initializeSessionUserMessagesSchema(db);
  settleArchivedTaskConversationsOnce(db);
  migrateToTriggersOnce(db);
  migrateHelmWatchersToTriggersOnce(db);
  initializeChatTriggerRetirement(db);

  // Docs FTS5 virtual table (separate from main schema — FTS5 needs special handling)
  initializeDocsFts(db);
}

/** One-time: mark read the unread chats under tasks archived before archiving did so. */
function settleArchivedTaskConversationsOnce(db: DatabaseSync): void {
  const marker = "migration:archived-task-chats-read";
  if (db.prepare("SELECT 1 FROM settings WHERE key = ?").get(marker)) return;
  const now = new Date().toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    // The management job runner opens the same database; whoever inserts the marker does the work.
    const claimed = db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)").run(marker, now);
    if (Number(claimed.changes) > 0) {
      db.prepare(`
        INSERT INTO read_state (sessionId, lastReadAt)
        SELECT DISTINCT ts.sessionId, ?
        FROM task_sessions ts
        JOIN tasks owner ON owner.id = ts.taskId
        LEFT JOIN bridge_session_state b ON b.sessionId = ts.sessionId
        WHERE COALESCE(b.archived, 0) = 0
          AND NOT EXISTS (
            SELECT 1 FROM task_sessions other JOIN tasks t ON t.id = other.taskId
            WHERE other.sessionId = ts.sessionId AND t.status = 'active'
          )
        ON CONFLICT(sessionId) DO UPDATE SET
          lastReadAt = CASE
            WHEN read_state.lastReadAt < excluded.lastReadAt THEN excluded.lastReadAt
            ELSE read_state.lastReadAt
          END
      `).run(now);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export interface LegacyCoordinationRetirementResult {
  retiredWatches: number;
  retiredTeamRuns: number;
  recordedHistoryTasks: string[];
}

/** Retires stranded legacy session_watches and team_runs rows idempotently on startup. */
export function retireLegacyCoordinationState(
  db: DatabaseSync,
  now = new Date().toISOString(),
): LegacyCoordinationRetirementResult {
  return runInImmediateTransaction(db, () => {
    let retiredWatches = 0;
    let retiredTeamRuns = 0;
    const recordedHistoryTasks: string[] = [];

    const hasTable = (name: string) => Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
    );

    if (hasTable("session_watches")) {
      const watchResult = db.prepare(`
        UPDATE session_watches
        SET status = 'cancelled',
            outcome = 'retired',
            firedAt = COALESCE(firedAt, ?)
        WHERE status IN ('active', 'armed', 'pending')
      `).run(now) as { changes?: number | bigint };
      retiredWatches = Number(watchResult.changes ?? 0);
    }

    if (hasTable("team_runs")) {
      const affectedTaskRows = hasTable("tasks")
        ? db.prepare(`
          SELECT DISTINCT tr.taskId
          FROM team_runs tr
          JOIN tasks t ON t.id = tr.taskId
          WHERE tr.active = 1
          ORDER BY tr.taskId ASC
        `).all() as Array<{ taskId: string }>
        : [];
      const teamRunResult = db.prepare(
        "UPDATE team_runs SET active = 0 WHERE active = 1",
      ).run() as { changes?: number | bigint };
      retiredTeamRuns = Number(teamRunResult.changes ?? 0);

      if (retiredTeamRuns > 0 && affectedTaskRows.length > 0 && hasTable("task_history_entries")) {
        const insertHistory = db.prepare(`
          INSERT INTO task_history_entries (taskId, at, source, text)
          VALUES (?, ?, 'system', ?)
        `);
        const note = "Retired legacy active team run during Bridge upgrade.";
        for (const row of affectedTaskRows) {
          insertHistory.run(row.taskId, now, note);
          recordedHistoryTasks.push(row.taskId);
        }
      }
    }

    return { retiredWatches, retiredTeamRuns, recordedHistoryTasks };
  });
}

export type { DatabaseSync };
