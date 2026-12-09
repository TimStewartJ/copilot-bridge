// Moves defers/schedules to triggers; old rows retire in the same transaction so none run twice.

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { computeNextRunAt } from "../cron-next-run.js";
import type { ModelPresetSlot } from "../../shared/model-presets.js";
import { parseTriggerCheckSpecJson, TRIGGER_CHECK_DEFAULT_TIMEOUT_SECONDS, type TriggerCheckOutcome, type TriggerCheckSpec } from "./check.js";
import type { TriggerAction, TriggerLastCheck, TriggerStatus, TriggerWhen } from "./types.js";

const MARKER = "migration:triggers";
const HELM_WATCHER_MARKER = "migration:helm-watchers-to-triggers";
const DEFAULT_MIGRATED_HELM_PROMPT = "Review this Helm watcher event and merge an actionable item onto Home if it needs the user; otherwise publish mode: quiet.";
const RETIRED = "Moved to triggers";

function parseJson(json: unknown): unknown {
  if (typeof json !== "string" || !json) return undefined;
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

function tableExists(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

// Row shapes are type aliases, not interfaces, so a node:sqlite row array casts to them.
type DeferLoopRow = {
  id: string;
  sessionId: string;
  name: string | null;
  prompt: string;
  checkpoint: string | null;
  intervalSeconds: number;
  nextRunAt: string;
  status: string;
  runCount: number;
  maxRuns: number | null;
  expiresAt: string | null;
  attempts: number;
  createdAt: string;
  lastError: string | null;
  checkSpec: string | null;
  checkFingerprint: string | null;
  checkOutput: string | null;
  lastCheckAt: string | null;
  lastCheckOutcome: TriggerCheckOutcome | null;
  checkPending: string | null;
};

type DeferredPromptRow = {
  id: string;
  sessionId: string;
  prompt: string;
  runAt: string;
  status: string;
  attempts: number;
  createdAt: string;
  lastError: string | null;
};

type ScheduleRow = {
  id: string;
  taskId: string;
  name: string;
  prompt: string;
  type: string;
  cron: string | null;
  runAt: string | null;
  timezone: string | null;
  enabled: number;
  lastSessionId: string | null;
  createdAt: string;
  lastRunAt: string | null;
  nextRunAt: string | null;
  runCount: number;
  maxRuns: number | null;
  expiresAt: string | null;
  autoArchiveKeep: number | null;
  modelTier: ModelPresetSlot | null;
  playbook: string | null;
};

export interface TriggerMigrationReport {
  loops: number;
  oneShots: number;
  schedules: number;
  runs: number;
}

export function migrateToTriggersOnce(db: DatabaseSync, now = new Date()): TriggerMigrationReport | undefined {
  if (db.prepare("SELECT 1 FROM settings WHERE key = ?").get(MARKER)) return undefined;
  const nowIso = now.toISOString();
  const report: TriggerMigrationReport = { loops: 0, oneShots: 0, schedules: 0, runs: 0 };
  db.exec("BEGIN IMMEDIATE");
  try {
    // The management job runner opens the same database; whoever inserts the marker does the work.
    const claimed = db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)").run(MARKER, nowIso);
    if (Number(claimed.changes) === 0) {
      db.exec("COMMIT");
      return undefined;
    }
    const insert = db.prepare(`
      INSERT OR IGNORE INTO triggers
        (id, name, prompt, sessionId, taskId, lane, whenJson, checkJson, actionJson, status, nextRunAt, runNow,
         runCount, fireCount, maxRuns, expiresAt, attempts, lastError, lastRunAt, lastFiredAt, lastSessionId,
         checkpoint, lastCheckJson, checkPendingJson, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertTrigger = (row: {
      id: string; name?: string | null; prompt: string; sessionId?: string; taskId?: string;
      when: TriggerWhen; checkJson?: string | null; action: TriggerAction; status: TriggerStatus;
      nextRunAt?: string | null; runCount: number; fireCount: number; maxRuns?: number | null; expiresAt?: string | null;
      attempts?: number; lastError?: string | null; lastRunAt?: string | null; lastSessionId?: string | null;
      checkpoint?: string | null; lastCheck?: TriggerLastCheck; checkPendingJson?: string | null; createdAt: string;
    }) => Number(insert.run(
      row.id, row.name ?? null, row.prompt, row.sessionId ?? null, row.taskId ?? null,
      row.action.kind === "chat" ? "chat" : "task",
      JSON.stringify(row.when), row.checkJson ?? null, JSON.stringify(row.action), row.status, row.nextRunAt ?? null,
      row.runCount, row.fireCount, row.maxRuns ?? null, row.expiresAt ?? null, row.attempts ?? 0, row.lastError ?? null,
      row.lastRunAt ?? null, row.runCount > 0 ? row.lastRunAt ?? null : null, row.lastSessionId ?? null,
      row.checkpoint ?? null, row.lastCheck ? JSON.stringify(row.lastCheck) : null, row.checkPendingJson ?? null,
      row.createdAt, nowIso,
    ).changes) > 0;

    if (tableExists(db, "defer_loops")) {
      const loops = db.prepare("SELECT * FROM defer_loops WHERE status IN ('active', 'running')").all() as DeferLoopRow[];
      for (const loop of loops) {
        const check = loop.checkSpec ? parseTriggerCheckSpecJson(loop.checkSpec) : undefined;
        const output = parseJson(loop.checkOutput) as TriggerLastCheck["output"] | undefined;
        const lastCheck: TriggerLastCheck | undefined = check && loop.lastCheckAt && loop.lastCheckOutcome
          ? {
              at: loop.lastCheckAt,
              outcome: loop.lastCheckOutcome,
              ...(loop.checkFingerprint ? { fingerprint: loop.checkFingerprint } : {}),
              ...(output ? { output } : {}),
            }
          : undefined;
        const moved = insertTrigger({
          id: loop.id, name: loop.name, prompt: loop.prompt, sessionId: loop.sessionId,
          when: { kind: "every", seconds: loop.intervalSeconds },
          checkJson: check ? JSON.stringify(check) : null,
          action: { kind: "chat", via: "worker" },
          // A loop running when the old release stopped runs again, as an expired lease would.
          status: "active",
          nextRunAt: loop.status === "running" ? nowIso : loop.nextRunAt,
          runCount: loop.runCount, fireCount: loop.runCount, maxRuns: loop.maxRuns, expiresAt: loop.expiresAt,
          attempts: loop.status === "running" ? Math.max(0, loop.attempts - 1) : loop.attempts,
          lastError: loop.lastError, checkpoint: loop.checkpoint, lastCheck,
          checkPendingJson: check ? loop.checkPending : null, createdAt: loop.createdAt,
        });
        if (moved) report.loops += 1;
      }
      db.prepare(`
        UPDATE defer_loops SET status = 'cancelled', claimToken = NULL, leaseExpiresAt = NULL, lastError = ?, updatedAt = ?
        WHERE status IN ('active', 'running')
      `).run(RETIRED, nowIso);
    }

    if (tableExists(db, "deferred_prompts")) {
      // Only checks the old release ran in a worker. Restart-recovery messages stay in the outbox.
      const oneShots = db.prepare(`
        SELECT * FROM deferred_prompts
        WHERE purpose = 'defer' AND status IN ('pending', 'running') AND prompt NOT LIKE '<bridge_notice>%'
      `).all() as DeferredPromptRow[];
      for (const row of oneShots) {
        const moved = insertTrigger({
          id: row.id, prompt: row.prompt, sessionId: row.sessionId,
          when: { kind: "at", at: row.runAt },
          action: { kind: "chat", via: "worker" },
          status: "active",
          nextRunAt: row.status === "running" ? nowIso : row.runAt,
          runCount: 0, fireCount: 0, maxRuns: 1,
          attempts: row.status === "running" ? Math.max(0, row.attempts - 1) : row.attempts,
          lastError: row.lastError, createdAt: row.createdAt,
        });
        if (moved) report.oneShots += 1;
        db.prepare(`
          UPDATE deferred_prompts SET status = 'cancelled', claimToken = NULL, leaseExpiresAt = NULL, lastError = ?, updatedAt = ?
          WHERE id = ?
        `).run(RETIRED, nowIso, row.id);
      }
    }

    if (tableExists(db, "schedules")) {
      const schedules = db.prepare("SELECT * FROM schedules").all() as ScheduleRow[];
      for (const schedule of schedules) {
        const timezone = schedule.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
        const when: TriggerWhen = schedule.type === "cron" && schedule.cron
          ? { kind: "cron", cron: schedule.cron, timezone }
          : { kind: "at", at: schedule.runAt ?? schedule.createdAt };
        const action: TriggerAction = {
          kind: "new_chat",
          ...(schedule.modelTier ? { modelTier: schedule.modelTier } : {}),
          ...(schedule.playbook ? { playbook: schedule.playbook } : {}),
          ...(schedule.autoArchiveKeep !== null && schedule.autoArchiveKeep !== undefined ? { keepChats: schedule.autoArchiveKeep } : {}),
        };
        const limitReached = schedule.maxRuns && schedule.runCount >= schedule.maxRuns;
        const expired = schedule.expiresAt && Date.parse(schedule.expiresAt) <= now.getTime();
        const status: TriggerStatus = when.kind === "at" && schedule.runCount > 0
          ? "completed"
          : limitReached ? "completed" : expired ? "expired" : schedule.enabled === 1 ? "active" : "paused";
        const nextRunAt = when.kind === "at"
          ? when.at
          : schedule.nextRunAt ?? computeNextRunAt(when.cron, when.timezone, now) ?? null;
        const moved = insertTrigger({
          id: schedule.id, name: schedule.name, prompt: schedule.prompt, taskId: schedule.taskId,
          when, action, status, nextRunAt,
          runCount: schedule.runCount, fireCount: schedule.runCount, maxRuns: schedule.maxRuns, expiresAt: schedule.expiresAt,
          lastRunAt: schedule.lastRunAt, lastSessionId: schedule.lastSessionId, createdAt: schedule.createdAt,
        });
        if (moved) report.schedules += 1;
      }
      db.prepare("UPDATE schedules SET enabled = 0, updatedAt = ? WHERE enabled = 1").run(nowIso);
      if (tableExists(db, "schedule_runs")) {
        report.runs = Number(db.prepare(`
          INSERT INTO trigger_runs (triggerId, sessionId, recordedAt)
          SELECT scheduleId, sessionId, recordedAt FROM schedule_runs
          WHERE scheduleId IN (SELECT id FROM triggers)
          ORDER BY recordedAt ASC, id ASC
        `).run().changes);
      }
    }

    db.exec("COMMIT");
    if (report.loops + report.oneShots + report.schedules > 0 && process.env.NODE_ENV !== "test") {
      console.log(`[triggers] Moved ${report.loops} recurring defer(s), ${report.oneShots} one-time defer(s) and ${report.schedules} schedule(s) to triggers`);
    }
    return report;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

type LegacyHelmWatcher = {
  id?: unknown;
  name?: unknown;
  enabled?: unknown;
  command?: unknown;
  cwd?: unknown;
  intervalMinutes?: unknown;
  fireOn?: unknown;
  prompt?: unknown;
};

type LegacyWatcherState = {
  fingerprint?: unknown;
  lastCheckedAt?: unknown;
  lastOutcome?: unknown;
  lastFiredAt?: unknown;
  lastError?: unknown;
};

const VALID_CHECK_OUTCOMES = new Set<TriggerCheckOutcome>(["baseline", "unchanged", "changed", "quiet", "fired"]);

/** Moves legacy helm_kv watchers into the unified triggers table (lane: "helm") once. */
export function migrateHelmWatchersToTriggersOnce(db: DatabaseSync, now = new Date()): number {
  if (!tableExists(db, "helm_kv") || !tableExists(db, "triggers")) return 0;
  if (db.prepare("SELECT 1 FROM settings WHERE key = ?").get(HELM_WATCHER_MARKER)) return 0;
  const nowIso = now.toISOString();
  let migrated = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    const claimed = db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)").run(HELM_WATCHER_MARKER, nowIso);
    if (Number(claimed.changes) === 0) {
      db.exec("COMMIT");
      return 0;
    }
    const settingsRow = db.prepare("SELECT value FROM helm_kv WHERE key = 'settings'").get() as { value: string } | undefined;
    const settingsObj = parseJson(settingsRow?.value);
    const watchers = settingsObj && typeof settingsObj === "object" && !Array.isArray(settingsObj)
      ? (settingsObj as Record<string, unknown>).watchers
      : undefined;
    if (!Array.isArray(watchers) || watchers.length === 0) {
      db.prepare("DELETE FROM helm_kv WHERE key = 'watcherState'").run();
      db.exec("COMMIT");
      return 0;
    }
    const stateRow = db.prepare("SELECT value FROM helm_kv WHERE key = 'watcherState'").get() as { value: string } | undefined;
    const statesObj = parseJson(stateRow?.value);
    const states = statesObj && typeof statesObj === "object" && !Array.isArray(statesObj)
      ? statesObj as Record<string, LegacyWatcherState>
      : {};
    const existsStmt = db.prepare("SELECT 1 FROM triggers WHERE id = ?");
    const insertStmt = db.prepare(`
      INSERT INTO triggers
        (id, name, prompt, sessionId, taskId, lane, whenJson, checkJson, actionJson, status, nextRunAt, runNow,
         runCount, fireCount, attempts, lastError, lastRunAt, lastFiredAt, lastCheckJson, createdAt, updatedAt)
      VALUES (?, ?, ?, NULL, NULL, 'helm', ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?, ?, ?, ?)
    `);

    for (const raw of watchers as LegacyHelmWatcher[]) {
      if (!raw || typeof raw !== "object") continue;
      const command = Array.isArray(raw.command)
        ? raw.command.filter((part): part is string => typeof part === "string" && Boolean(part.trim())).map((part) => part.trim())
        : [];
      if (command.length === 0) continue;
      const rawId = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : randomUUID();
      const id = existsStmt.get(rawId) ? `helm-${rawId}-${randomUUID().slice(0, 6)}` : rawId;
      const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : rawId;
      const prompt = typeof raw.prompt === "string" && raw.prompt.trim() ? raw.prompt.trim() : DEFAULT_MIGRATED_HELM_PROMPT;
      const intervalMinutes = typeof raw.intervalMinutes === "number" && Number.isFinite(raw.intervalMinutes)
        ? Math.max(1, Math.min(1440, Math.round(raw.intervalMinutes)))
        : 15;
      const seconds = intervalMinutes * 60;
      const fireOn = raw.fireOn === "exit_code" ? "exit_code" : "change";
      const cwd = typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : undefined;
      const check: TriggerCheckSpec = {
        command,
        ...(cwd ? { cwd } : {}),
        timeoutSeconds: TRIGGER_CHECK_DEFAULT_TIMEOUT_SECONDS,
        fireOn,
      };
      const when: TriggerWhen = { kind: "every", seconds };
      // Migrate with decision gate off so existing watcher semantics stay identical until opted in.
      const action: TriggerAction = { kind: "helm" };
      const status: TriggerStatus = raw.enabled === false ? "paused" : "active";
      const state = states[rawId];
      const lastCheckedAt = typeof state?.lastCheckedAt === "string" ? state.lastCheckedAt : null;
      const lastFiredAt = typeof state?.lastFiredAt === "string" ? state.lastFiredAt : null;
      const lastError = typeof state?.lastError === "string" ? state.lastError : null;
      const fingerprint = typeof state?.fingerprint === "string" ? state.fingerprint : undefined;
      const outcome = typeof state?.lastOutcome === "string" && VALID_CHECK_OUTCOMES.has(state.lastOutcome as TriggerCheckOutcome)
        ? state.lastOutcome as TriggerCheckOutcome
        : "baseline";
      const lastCheck: TriggerLastCheck | undefined = lastCheckedAt && fingerprint
        ? { at: lastCheckedAt, outcome, fingerprint }
        : undefined;
      const nextMs = lastCheckedAt && Number.isFinite(Date.parse(lastCheckedAt))
        ? Math.max(now.getTime(), Date.parse(lastCheckedAt) + seconds * 1000)
        : now.getTime();
      const nextRunAt = status === "active" ? new Date(nextMs).toISOString() : null;
      insertStmt.run(
        id, name, prompt, JSON.stringify(when), JSON.stringify(check), JSON.stringify(action), status, nextRunAt,
        lastError, lastCheckedAt, lastFiredAt, lastCheck ? JSON.stringify(lastCheck) : null, nowIso, nowIso,
      );
      migrated += 1;
    }

    const cleaned = { ...(settingsObj as Record<string, unknown>) };
    delete cleaned.watchers;
    db.prepare("INSERT INTO helm_kv (key, value) VALUES ('settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify(cleaned));
    db.prepare("DELETE FROM helm_kv WHERE key = 'watcherState'").run();
    db.exec("COMMIT");
    if (migrated > 0 && process.env.NODE_ENV !== "test") {
      console.log(`[triggers] Moved ${migrated} legacy Helm watcher(s) into triggers`);
    }
    return migrated;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
