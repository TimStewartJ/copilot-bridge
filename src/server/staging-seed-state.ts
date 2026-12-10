import type { DatabaseSync } from "node:sqlite";

/** Only for a fresh preview database copy, inside the seed transaction; never a boot hook. */
export function isolateStagingRuntimeState(db: DatabaseSync): Record<string, number> {
  if (!db.isTransaction) throw new Error("Staging runtime isolation requires the seed transaction");
  const hasTable = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const now = new Date().toISOString();
  const reason = "Isolated staging copy: production automatic work is not resumed.";
  const changed: Record<string, number> = {};
  changed.schedules = Number(db.prepare("UPDATE schedules SET enabled=0 WHERE enabled<>0").run().changes);
  // Without a triggers table, the preview's migration later moves the already-stopped schedules.
  if (hasTable("triggers")) {
    // Task triggers stay visible but paused; chat triggers would wake production chats' copies.
    changed.taskTriggers = Number(db.prepare(`UPDATE triggers SET status='paused',runNow=0,claimToken=NULL,leaseExpiresAt=NULL,updatedAt=?
      WHERE lane='task' AND status IN ('active','running')`).run(now).changes);
    changed.chatTriggers = Number(db.prepare(`UPDATE triggers SET status='cancelled',runNow=0,claimToken=NULL,leaseExpiresAt=NULL,lastError=?,updatedAt=?
      WHERE lane='chat' AND status IN ('active','running','paused')`).run(reason, now).changes);
  }
  // An older preview can open a legacy snapshot before the new schema migration runs.
  db.exec("DROP TABLE IF EXISTS push_subscriptions");
  for (const table of ["deferred_prompts", "defer_loops"]) {
    if (!hasTable(table)) continue;
    const pending = table === "defer_loops" ? "active" : "pending";
    changed[table] = Number(db.prepare(`UPDATE ${table} SET status='cancelled',claimToken=NULL,leaseExpiresAt=NULL,lastError=?,updatedAt=?
      WHERE status IN (?,'running')`).run(reason, now, pending).changes);
  }
  if (hasTable("model_comparisons")) {
    // Copied pairs name production chats and worktrees; a preview must not stop or delete them.
    changed.modelComparisons = Number(db.prepare(`UPDATE model_comparisons SET status='incomplete',failure=?,updatedAt=?
      WHERE status IN ('awaiting_prompt','starting','running','judging')`).run(reason, now).changes);
    db.prepare("UPDATE model_comparisons SET twinRepo=NULL,twinWorktree=NULL WHERE twinWorktree IS NOT NULL").run();
  }
  // Copied receipts name production chats; a preview must not report results to their copies.
  if (hasTable("session_watches")) changed.sessionWatches = Number(db.prepare(`UPDATE session_watches SET status='cancelled',outcome='cancelled',firedAt=?
    WHERE status='active'`).run(now).changes);
  if (hasTable("interrupted_run_markers")) changed.interruptedRuns = Number(db.prepare("DELETE FROM interrupted_run_markers").run().changes);
  if (hasTable("background_command_markers")) changed.backgroundCommands = Number(db.prepare("DELETE FROM background_command_markers").run().changes);
  if (hasTable("voice_jobs")) changed.voiceJobs = Number(db.prepare(`UPDATE voice_jobs SET status='error',error=?,updatedAt=?
    WHERE status IN ('accepted','transcribing','sending')`).run(reason, now).changes);
  return changed;
}
