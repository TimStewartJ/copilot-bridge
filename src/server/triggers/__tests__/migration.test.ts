import { describe, expect, it } from "vitest";
import { makeTestDir, setupTestDb } from "../../__tests__/helpers.js";
import { openDatabase } from "../../db.js";
import { createDeferredPromptStore } from "../../deferred-prompt-store.js";
import { migrateHelmWatchersToTriggersOnce, migrateToTriggersOnce } from "../migration.js";
import { createTriggerStore } from "../store.js";

const NOW = new Date("2026-11-16T12:00:00.000Z");
const at = "2026-11-10T00:00:00.000Z";

function seedLegacyRows(db = setupTestDb()) {
  // openDatabase already ran the migration on the empty database; this one starts over.
  db.prepare("DELETE FROM settings WHERE key = 'migration:triggers'").run();
  db.prepare(`INSERT INTO defer_loops (id, sessionId, name, prompt, intervalSeconds, nextRunAt, status, runCount, maxRuns,
    expiresAt, attempts, createdAt, updatedAt, checkpoint, checkSpec, checkFingerprint, checkOutput, lastCheckAt, lastCheckOutcome)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    "loop-1", "chat-1", "PR watch", "Watch the PR", 600, "2026-11-16T12:05:00.000Z", "active", 4, null,
    "2026-11-20T00:00:00.000Z", 0, at, at, JSON.stringify({ seen: 3 }),
    JSON.stringify({ command: ["gh", "pr", "view"], timeoutSeconds: 60, wakeOnFirstRun: true }), "fp-1",
    JSON.stringify({ exitCode: 0, stdout: "open", stderr: "" }), at, "unchanged",
  );
  db.prepare(`INSERT INTO defer_loops (id, sessionId, prompt, intervalSeconds, nextRunAt, status, runCount, attempts, createdAt, updatedAt)
    VALUES ('loop-done', 'chat-1', 'Old', 600, ?, 'completed', 9, 0, ?, ?)`).run(at, at, at);
  const prompt = db.prepare(`INSERT INTO deferred_prompts (id, sessionId, prompt, purpose, runAt, status, attempts, createdAt, updatedAt)
    VALUES (?, 'chat-2', ?, ?, ?, ?, 0, ?, ?)`);
  prompt.run("once-1", "Check the deploy", "defer", "2026-11-16T13:00:00.000Z", "pending", at, at);
  prompt.run("restart-1", "<bridge_notice>\nThe Bridge restarted\n</bridge_notice>", "defer", at, "pending", at, at);
  prompt.run("delivery-1", "<deferred-work-result>…", "delivery", at, "pending", at, at);
  db.prepare("INSERT INTO tasks (id, title, kind, status, notes, priority, \"order\", createdAt, updatedAt) VALUES ('task-1', 'Ops', 'task', 'active', '', 0, 0, ?, ?)").run(at, at);
  const schedule = db.prepare(`INSERT INTO schedules (id, taskId, name, prompt, type, cron, runAt, timezone, enabled, lastSessionId,
    createdAt, updatedAt, lastRunAt, nextRunAt, runCount, maxRuns, expiresAt, autoArchiveKeep, modelTier, playbook)
    VALUES (?, 'task-1', ?, ?, ?, ?, ?, 'America/Los_Angeles', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`);
  schedule.run("sched-cron", "Morning sweep", "Sweep", "cron", "0 8 * * 1-5", null, 1, "chat-9", at, at, at, "2026-11-17T16:00:00.000Z", 12, 5, "preset2", "sweep");
  schedule.run("sched-paused", "Paused", "Later", "cron", "0 9 * * *", null, 0, null, at, at, null, null, 0, null, null, null);
  schedule.run("sched-once-ran", "Once", "One time", "once", null, "2026-11-12T00:00:00.000Z", 0, "chat-8", at, at, at, null, 1, null, null, null);
  db.prepare("INSERT INTO schedule_runs (scheduleId, sessionId, recordedAt) VALUES ('sched-cron', 'chat-9', ?)").run(at);
  return db;
}

describe("migrateToTriggersOnce", () => {
  it("retires closed Helm and archived chat work before lease recovery, on every boot", () => {
    const dir = makeTestDir("legacy-helm");
    const db = seedLegacyRows(openDatabase(dir));
    // Seed the old state without repairing it until the next open.
    db.exec("DROP TRIGGER helm_chat_inserted_retired; DROP TRIGGER helm_chat_archive_insert");
    const outbox = createDeferredPromptStore(db);
    for (const sourceId of ["once_missing", "interval_missing", "trigger:missing"]) {
      outbox.enqueueDelivery({ id: sourceId, sessionId: "chat-1", sourceId, prompt: "Result" }, at);
    }
    db.exec(`
      UPDATE deferred_prompts SET status = 'running', claimToken = 'old', leaseExpiresAt = runAt WHERE id = 'once_missing';
      INSERT INTO interrupted_run_markers (sessionId, attentionMode, acceptedAt) VALUES ('chat-1', 'normal', '${at}');
      INSERT INTO bridge_session_state (sessionId, archived, createdAt, updatedAt)
        VALUES ('chat-2', 1, '${at}', '${at}'), ('ordinary', 1, '${at}', '${at}');
      INSERT INTO helm_conversations (sessionId, isOpen, createdAt, lastActiveAt)
        VALUES ('chat-1', 0, '${at}', '${at}'), ('chat-2', 1, '${at}', '${at}');
    `);
    outbox.enqueueDelivery({ sessionId: "ordinary", id: "old-result", sourceId: "trigger:gone", prompt: "Ready" }, at);
    db.close();
    for (let boot = 0; boot < 2; boot++) {
      const reopened = openDatabase(dir);
      try {
        const triggers = createTriggerStore(reopened);
        expect(triggers.get("loop-1")).toMatchObject({ status: "cancelled", runCount: 4, checkpoint: { seen: 3 } });
        expect(triggers.get("once-1")?.status).toBe("cancelled");
        expect(triggers.get("sched-cron")?.status).toBe("active");
        const messages = createDeferredPromptStore(reopened);
        expect(messages.reclaimExpiredRunning()).toEqual([]);
        expect(messages.listDue("2099-01-01")).toEqual([]);
        expect(messages.get("old-result")).toMatchObject({ status: "cancelled", retirementReason: "archived", prompt: "Ready" });
        expect(messages.get("once_missing")?.retirementReason).toBe("closed");
        expect(messages.reactivate("interval_missing")).toBe(false);
        expect(reopened.prepare("SELECT sessionId FROM interrupted_run_markers").all()).toEqual([]);
      } finally { reopened.close(); }
    }
  });

  it("moves live defers, every schedule and its runs to triggers with their ids, and retires the old rows", () => {
    const db = seedLegacyRows();
    expect(migrateToTriggersOnce(db, NOW)).toEqual({ loops: 1, oneShots: 1, schedules: 3, runs: 1 });
    const store = createTriggerStore(db);

    expect(store.get("loop-1")).toMatchObject({
      name: "PR watch", sessionId: "chat-1", status: "active", runCount: 4,
      when: { kind: "every", seconds: 600 }, action: { kind: "chat", via: "worker" },
      check: { command: ["gh", "pr", "view"], fireOn: "change", fireOnFirstRun: true },
      lastCheck: { outcome: "unchanged", fingerprint: "fp-1", output: { stdout: "open" } },
      checkpoint: { seen: 3 }, expiresAt: "2026-11-20T00:00:00.000Z",
    });
    expect(store.get("loop-done")).toBeUndefined();
    expect(store.get("once-1")).toMatchObject({ sessionId: "chat-2", when: { kind: "at", at: "2026-11-16T13:00:00.000Z" }, status: "active" });
    expect(store.get("restart-1")).toBeUndefined();
    expect(store.get("sched-cron")).toMatchObject({
      taskId: "task-1", status: "active", runCount: 12, fireCount: 12, lastSessionId: "chat-9",
      when: { kind: "cron", cron: "0 8 * * 1-5", timezone: "America/Los_Angeles" },
      action: { kind: "new_chat", modelTier: "preset2", playbook: "sweep", keepChats: 5 },
    });
    expect(store.get("sched-paused")).toMatchObject({ status: "paused" });
    expect(store.get("sched-once-ran")).toMatchObject({ status: "completed", when: { kind: "at" } });
    expect(store.listRuns("sched-cron").runs).toMatchObject([{ sessionId: "chat-9" }]);

    // An older release opening this database finds nothing left to run.
    expect(db.prepare("SELECT status FROM defer_loops WHERE id = 'loop-1'").get()).toEqual({ status: "cancelled" });
    expect(db.prepare("SELECT status FROM deferred_prompts WHERE id = 'once-1'").get()).toEqual({ status: "cancelled" });
    expect(db.prepare("SELECT status FROM deferred_prompts WHERE id IN ('restart-1', 'delivery-1')").all()).toEqual([{ status: "pending" }, { status: "pending" }]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM schedules WHERE enabled = 1").get()).toEqual({ n: 0 });

    expect(migrateToTriggersOnce(db, NOW)).toBeUndefined();
  });

  it("moves legacy helm_kv watchers into helm-lane triggers with decide off, preserving fingerprints and cleaning old keys", () => {
    const db = setupTestDb();
    db.prepare("DELETE FROM settings WHERE key = 'migration:helm-watchers-to-triggers'").run();
    db.prepare("INSERT INTO helm_kv (key, value) VALUES ('settings', ?)").run(JSON.stringify({
      enabled: true,
      times: ["08:00", "18:00"],
      watchers: [
        { id: "mail-watch", name: "Mail", enabled: true, command: ["check-mail"], intervalMinutes: 20, fireOn: "change", prompt: "Check mail" },
        { id: "health", name: "Health", enabled: false, command: ["check-health"], intervalMinutes: 60, fireOn: "exit_code" },
      ],
    }));
    db.prepare("INSERT INTO helm_kv (key, value) VALUES ('watcherState', ?)").run(JSON.stringify({
      "mail-watch": { fingerprint: "abc123", lastCheckedAt: "2026-11-16T11:50:00.000Z", lastOutcome: "unchanged" },
    }));

    expect(migrateHelmWatchersToTriggersOnce(db, NOW)).toBe(2);
    const store = createTriggerStore(db);
    const mail = store.get("mail-watch")!;
    expect(mail).toMatchObject({
      name: "Mail", prompt: "Check mail", status: "active",
      when: { kind: "every", seconds: 1200 },
      action: { kind: "helm" },
      lastCheck: { fingerprint: "abc123", outcome: "unchanged" },
    });
    expect(mail.action.kind === "helm" && mail.action.decision).toBeUndefined();
    const health = store.get("health")!;
    expect(health).toMatchObject({ status: "paused", when: { kind: "every", seconds: 3600 }, action: { kind: "helm" } });
    expect(health.prompt.length).toBeGreaterThan(10);

    const cleanedSettings = JSON.parse((db.prepare("SELECT value FROM helm_kv WHERE key = 'settings'").get() as { value: string }).value);
    expect(cleanedSettings.watchers).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM helm_kv WHERE key = 'watcherState'").get()).toBeUndefined();
    expect(migrateHelmWatchersToTriggersOnce(db, NOW)).toBe(0);
  });
});
