import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { openDatabase, openMemoryDatabase, retireLegacyCoordinationState } from "../db.js";
import { makeTestDir } from "./helpers.js";

interface SchemaObjectRow {
  type: string;
  name: string;
  tbl_name: string;
  sql: string | null;
}

// `rootpage` differs between databases with identical schemas, so it is excluded.
function schemaObjects(db: DatabaseSync): string[] {
  return (
    db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
      .all() as unknown as SchemaObjectRow[]
  ).map((row) => `${row.type}|${row.name}|${row.tbl_name}|${(row.sql ?? "").replace(/\s+/g, " ").trim()}`);
}

describe("fresh database schema", () => {
  it("matches the fresh bootstrap on reopen, discarding legacy browser endpoints", () => {
    const fresh = openMemoryDatabase();
    const dataDir = makeTestDir("db-fresh-parity");
    const persistent = openDatabase(dataDir);
    const expected = schemaObjects(fresh);
    expect(fresh.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    expect(schemaObjects(persistent)).toEqual(expected);
    persistent.exec("CREATE TABLE push_subscriptions(endpoint TEXT); INSERT INTO push_subscriptions VALUES('legacy');");
    persistent.close();

    for (let start = 0; start < 2; start++) {
      const reopened = openDatabase(dataDir);
      expect(schemaObjects(reopened)).toEqual(expected);
      reopened.close();
    }

    fresh.close();
  });

  it("creates every table, column and index the stores depend on", () => {
    const fresh = openMemoryDatabase();

    const names = new Set(
      (
        fresh.prepare("SELECT name FROM sqlite_master").all() as unknown as { name: string }[]
      ).map((row) => row.name),
    );
    for (const name of [
      "copilot_model_prices",
      "copilot_usage_sessions",
      "copilot_usage_scan_state",
      "event_log_stats_folds",
      "idx_event_log_stats_folds_updated",
      "chat_message_client_ids",
      "idx_tags_name_key",
      "idx_tasks_nextTouchAt",
      "task_momentum_events",
      "idx_task_momentum_events_task",
      "idx_bridge_session_state_lastAttentionAt",
      "triggers",
      "trigger_runs",
      "idx_triggers_lane_status_nextRunAt",
    ]) {
      expect(names, `missing ${name}`).toContain(name);
    }

    const columnNames = (table: string) =>
      (fresh.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]).map((row) => row.name);
    expect(columnNames("tasks")).toContain("completedAt");
    expect(columnNames("tasks")).toContain("deferred");
    expect(columnNames("schedules")).toEqual(expect.arrayContaining(["reasoningEffort", "contextTier", "modelTier"]));
    expect(columnNames("bridge_session_state")).toEqual(
      expect.arrayContaining(["pendingAutoName", "pendingAutoNameReplaceTitle"]),
    );
    expect(columnNames("defer_loops")).toContain("checkpoint");

    fresh.close();
  });

  it("adds task deferral without changing old task context, and preserves it on reopen", () => {
    const dataDir = makeTestDir("task-deferral-migration");
    const legacy = openDatabase(dataDir);
    legacy.exec(`
      ALTER TABLE tasks DROP COLUMN deferred;
      INSERT INTO tasks(id,title,kind,status,notes,nextAction,waitingOn,nextTouchAt,createdAt,updatedAt)
      VALUES('old-task','Keep context','ongoing','active','Original notes','Read reply','External reply','2030-01-01T00:00:00Z','2026-01-01','2026-01-01');
    `);
    const before = legacy.prepare("SELECT * FROM tasks").get();
    legacy.close();
    const migrated = openDatabase(dataDir);
    expect(migrated.prepare("SELECT * FROM tasks").get()).toEqual({ ...before, deferred: 0 });
    migrated.prepare("UPDATE tasks SET deferred=1 WHERE id=?").run("old-task");
    migrated.close();
    const reopened = openDatabase(dataDir);
    expect(reopened.prepare("SELECT * FROM tasks").get()).toEqual({ ...before, deferred: 1 });
    expect(reopened.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    reopened.close();
  });

  it("adds the origin session column to existing management jobs without inventing one", () => {
    const dataDir = makeTestDir("management-job-origin-migration");
    const legacy = openDatabase(dataDir);
    legacy.exec(`
      ALTER TABLE management_jobs DROP COLUMN originSessionId;
      INSERT INTO management_jobs(id,type,status,input,createdAt,updatedAt)
      VALUES('old-job','staging_preview','failed','{}','2026-01-01','2026-01-01');
    `);
    legacy.close();
    const migrated = openDatabase(dataDir);
    expect(migrated.prepare("SELECT id, originSessionId FROM management_jobs").get())
      .toEqual({ id: "old-job", originSessionId: null });
    migrated.close();
    const reopened = openDatabase(dataDir);
    expect(reopened.prepare("SELECT COUNT(*) AS count FROM management_jobs").get()).toEqual({ count: 1 });
    reopened.close();
  });

  it("adds the send mode column to existing voice jobs without inventing one", () => {
    const dataDir = makeTestDir("voice-job-mode-migration");
    const legacy = openDatabase(dataDir);
    legacy.exec(`
      ALTER TABLE voice_jobs DROP COLUMN mode;
      INSERT INTO voice_jobs(id,composerKey,status,audioPath,createdAt,updatedAt)
      VALUES('old-voice','session-1','accepted','old.wav','2026-01-01','2026-01-01');
    `);
    legacy.close();
    const migrated = openDatabase(dataDir);
    expect(migrated.prepare("SELECT id, mode FROM voice_jobs").get())
      .toEqual({ id: "old-voice", mode: null });
    migrated.close();
  });

  it("adds the review columns to existing voice jobs without judging old transcripts", () => {
    const dataDir = makeTestDir("voice-job-review-migration");
    const legacy = openDatabase(dataDir);
    legacy.exec(`
      ALTER TABLE voice_jobs DROP COLUMN speechGapSeconds;
      ALTER TABLE voice_jobs DROP COLUMN speechGapStart;
      ALTER TABLE voice_jobs DROP COLUMN reviewReason;
      INSERT INTO voice_jobs(id,composerKey,status,audioPath,transcript,createdAt,updatedAt)
      VALUES('old-voice','session-1','done','old.wav','sent long ago','2026-01-01','2026-01-01');
    `);
    legacy.close();
    const migrated = openDatabase(dataDir);
    expect(migrated.prepare("SELECT id, status, speechGapSeconds, speechGapStart, reviewReason FROM voice_jobs").get())
      .toEqual({ id: "old-voice", status: "done", speechGapSeconds: null, speechGapStart: null, reviewReason: null });
    migrated.close();
  });

  it("adds the process ID column to existing background command markers without inventing one", () => {
    const dataDir = makeTestDir("background-command-pid-migration");
    const legacy = openDatabase(dataDir);
    legacy.exec(`
      ALTER TABLE background_command_markers DROP COLUMN pid;
      INSERT INTO background_command_markers(sessionId,shellId,startedAt,description,stoppedAt,stoppedBy)
      VALUES('old-session','3','2026-10-01T17:00:00.000Z','Test refresh','2026-10-01T17:10:00.000Z','unloaded');
    `);
    legacy.close();
    const migrated = openDatabase(dataDir);
    expect(migrated.prepare("SELECT sessionId, stoppedBy, pid FROM background_command_markers").get())
      .toEqual({ sessionId: "old-session", stoppedBy: "unloaded", pid: null });
    migrated.close();
    const reopened = openDatabase(dataDir);
    expect(reopened.prepare("SELECT COUNT(*) AS count FROM background_command_markers").get()).toEqual({ count: 1 });
    reopened.close();
  });

  it("adds the calendar externalId column and its unique index to existing events", () => {
    const dataDir = makeTestDir("calendar-external-id-migration");
    const legacy = openDatabase(dataDir);
    legacy.exec(`
      DROP INDEX idx_calendar_events_externalId;
      ALTER TABLE calendar_events DROP COLUMN externalId;
      INSERT INTO calendar_events(id,title,allDay,start,"end",timezone,createdAt,updatedAt)
      VALUES('old-event','Dentist',0,'2031-05-05T16:00:00.000Z','2031-05-05T17:00:00.000Z','UTC','2026-01-01','2026-01-01');
    `);
    legacy.close();
    const migrated = openDatabase(dataDir);
    expect(migrated.prepare("SELECT id, externalId FROM calendar_events").get()).toEqual({ id: "old-event", externalId: null });
    const insert = migrated.prepare(`INSERT INTO calendar_events(id,title,allDay,start,"end",timezone,createdAt,updatedAt,externalId)
      VALUES(?,'Imported',0,'2031-05-06T16:00:00.000Z','2031-05-06T17:00:00.000Z','UTC','2026-01-01','2026-01-01',?)`);
    insert.run("no-source", null);
    insert.run("imported", "source:1");
    expect(() => insert.run("duplicate", "source:1")).toThrow(/UNIQUE/);
    migrated.close();
  });

  it("adds the checkpoint column to an existing defer loop table", () => {
    const dataDir = makeTestDir("db-defer-checkpoint-migration");
    const legacy = new DatabaseSync(join(dataDir, "bridge.db"));
    legacy.exec(`
      CREATE TABLE defer_loops (
        id TEXT PRIMARY KEY,
        sessionId TEXT NOT NULL,
        name TEXT,
        prompt TEXT NOT NULL,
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
      INSERT INTO defer_loops
        (id, sessionId, prompt, intervalSeconds, nextRunAt, status, createdAt, updatedAt)
      VALUES
        ('loop-1', 'session-1', 'Check build', 300, '2030-01-01T00:00:00.000Z',
         'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    legacy.close();

    const migrated = openDatabase(dataDir);
    expect(
      (migrated.prepare("PRAGMA table_info(defer_loops)").all() as unknown as { name: string }[])
        .map((column) => column.name),
    ).toContain("checkpoint");
    expect(migrated.prepare(
      "SELECT id, checkpoint FROM defer_loops WHERE id = 'loop-1'",
    ).get()).toEqual({ id: "loop-1", checkpoint: null });
    migrated.close();
  });

  it("rewrites a legacy Helm thread owner to user and keeps the known owners", () => {
    const dataDir = makeTestDir("db-helm-thread-owner");
    const legacy = openDatabase(dataDir);
    const insert = legacy.prepare(`INSERT INTO helm_memory
      (id, kind, key, text, author, status, createdAt, updatedAt, confirmedAt, owner)
      VALUES (?, 'thread', ?, 'x', 'helm', 'active', '2026-01-01', '2026-01-01', '2026-01-01', ?)`);
    insert.run("legacy", "local:t1", "someone");
    insert.run("agent", "local:t2", "agent");
    insert.run("unset", "local:t3", null);
    legacy.close();

    const owners = (db: DatabaseSync) => Object.fromEntries(
      (db.prepare("SELECT id, owner FROM helm_memory ORDER BY id").all() as unknown as { id: string; owner: string | null }[])
        .map((row) => [row.id, row.owner]),
    );
    for (let start = 0; start < 2; start += 1) {
      const db = openDatabase(dataDir);
      expect(owners(db)).toEqual({ legacy: "user", agent: "agent", unset: null });
      db.close();
    }
  });

  it("retires stranded session_watches and team_runs idempotently on startup", () => {
    const db = openMemoryDatabase();
    const now = "2026-12-13T10:00:00.000Z";
    db.prepare(`
      INSERT INTO tasks (id, title, kind, status, notes, priority, "order", createdAt, updatedAt)
      VALUES ('task-team-1', 'Team task', 'task', 'active', '', 0, 0, ?, ?)
    `).run(now, now);
    db.prepare("INSERT INTO task_teams (taskId, coordinatorId, version) VALUES ('task-team-1', 'lead-1', 1)").run();
    db.prepare(`
      INSERT INTO team_runs (id, taskId, coordinatorId, active, data)
      VALUES
        ('run-active', 'task-team-1', 'lead-1', 1, '{}'),
        ('run-old', 'task-team-1', 'lead-1', 0, '{}')
    `).run();
    db.prepare(`
      INSERT INTO session_watches (id, watcherSessionId, targetSessionId, source, status, createdAt, armedAt)
      VALUES
        ('watch-active', 'w-1', 't-1', 'session_start', 'active', ?, ?),
        ('watch-fired', 'w-2', 't-2', 'session_start', 'fired', ?, ?)
    `).run(now, now, now, now);

    const first = retireLegacyCoordinationState(db, "2026-12-13T12:00:00.000Z");
    expect(first).toEqual({
      retiredWatches: 1,
      retiredTeamRuns: 1,
      recordedHistoryTasks: ["task-team-1"],
    });
    expect(db.prepare("SELECT id, status, outcome, firedAt FROM session_watches ORDER BY id").all()).toEqual([
      { id: "watch-active", status: "cancelled", outcome: "retired", firedAt: "2026-12-13T12:00:00.000Z" },
      { id: "watch-fired", status: "fired", outcome: null, firedAt: null },
    ]);
    expect(db.prepare("SELECT id, active FROM team_runs ORDER BY id").all()).toEqual([
      { id: "run-active", active: 0 },
      { id: "run-old", active: 0 },
    ]);
    expect(db.prepare("SELECT taskId, source, text FROM task_history_entries").all()).toEqual([
      {
        taskId: "task-team-1",
        source: "system",
        text: "Retired legacy active team run during Bridge upgrade.",
      },
    ]);

    // A second boot must be a complete no-op with no duplicate history entry.
    const second = retireLegacyCoordinationState(db, "2026-12-13T13:00:00.000Z");
    expect(second).toEqual({
      retiredWatches: 0,
      retiredTeamRuns: 0,
      recordedHistoryTasks: [],
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM task_history_entries").get()).toEqual({ count: 1 });
    db.close();
  });
});
