import type { DatabaseSync } from "../db.js";
import { runImmediateTransaction } from "../db-transaction.js";
import { MANAGEMENT_JOB_DELIVERY_ID_PREFIX } from "../defer-ids.js";
import { LEGACY_DEFER_RESULT_PROMPT_PREFIX, TRIGGER_DELIVERY_PREFIXES } from "./messages.js";

// Keep the original SQLite names so existing generations and older connections stay valid.
const retiredIds = "SELECT sessionId FROM helm_chat_retirements WHERE retired = 1";
const now = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const retire = `ON CONFLICT(sessionId) DO UPDATE SET retired = 1, generation = generation + 1
  WHERE retired = 0`;
const cancelDelivery = `status = 'cancelled', claimToken = NULL, leaseExpiresAt = NULL, updatedAt = ${now},
  retirementReason = CASE WHEN EXISTS (
    SELECT 1 FROM bridge_session_state WHERE sessionId = deferred_prompts.sessionId AND archived = 1
  ) THEN 'archived' ELSE 'closed' END`;

// Results can outlive their trigger. Other outbox senders, including the user, keep their mail.
function automation(row: "" | "NEW."): string {
  const sources = TRIGGER_DELIVERY_PREFIXES.map(prefix => `${row}sourceId GLOB '${prefix}*'`);
  // The old outbox could store a Bridge result envelope without a source id.
  return `(${row}purpose = 'defer' OR ${sources.join(" OR ")}
    OR (${row}sourceId IS NULL AND ${row}prompt GLOB '${LEGACY_DEFER_RESULT_PROMPT_PREFIX}*'))`;
}

/** A final result can be queued even though its trigger has already completed. */
export function prepareChatTriggerActivity(db: DatabaseSync) {
  const query = db.prepare(`
    SELECT 1 FROM triggers WHERE sessionId = ? AND status IN ('active','running')
    UNION ALL
    SELECT 1 FROM deferred_prompts WHERE sessionId = ? AND status IN ('pending','running')
      AND purpose = 'delivery' AND ${automation("")}
    LIMIT 1
  `);
  return (sessionId: string): boolean => !!query.get(sessionId, sessionId);
}

function cancelWork(owner: string): string {
  return `
    UPDATE triggers SET
      status = CASE WHEN status IN ('active','running','paused') THEN 'cancelled' ELSE status END,
      runNow = 0, nextRunAt = NULL, claimToken = NULL, leaseExpiresAt = NULL,
      checkPendingJson = NULL, updatedAt = ${now}
    WHERE sessionId ${owner} AND (status IN ('active','running','paused') OR runNow = 1
      OR claimToken IS NOT NULL OR checkPendingJson IS NOT NULL);
    UPDATE deferred_prompts SET ${cancelDelivery}
    WHERE sessionId ${owner} AND status IN ('pending','running','failed') AND ${automation("")};
    UPDATE defer_loops SET status = 'cancelled', claimToken = NULL, leaseExpiresAt = NULL,
      checkPending = NULL, updatedAt = ${now} WHERE sessionId ${owner} AND status IN ('active','running');
    DELETE FROM interrupted_run_markers WHERE sessionId ${owner};
  `;
}

/** Archive writes can be batched; retention deletes the owner inside its archive transaction. */
export function initializeChatTriggerRetirement(db: DatabaseSync): void {
  runImmediateTransaction(db, () => {
    // Replace the installed Helm-only rules in the same transaction as the history upgrade.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('deferred_prompts') WHERE name = 'retirementReason'").get()) {
      db.exec(`ALTER TABLE deferred_prompts ADD COLUMN retirementReason TEXT
        CHECK (retirementReason IN ('archived','closed'))`);
      for (const name of ["inserted_retired", "removed", "closed", "archive_insert", "archive_update",
        "trigger_insert", "outbox_insert", "outbox_arm"]) {
        db.exec(`DROP TRIGGER IF EXISTS helm_chat_${name}`);
      }
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('helm_conversations') WHERE name = 'superseded'").get()) {
      db.exec("ALTER TABLE helm_conversations ADD COLUMN superseded INTEGER NOT NULL DEFAULT 0");
      for (const name of ["inserted_retired", "closed", "restored"]) {
        db.exec(`DROP TRIGGER IF EXISTS helm_chat_${name}`);
      }
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS helm_chat_retirements (
        sessionId TEXT PRIMARY KEY, retired INTEGER NOT NULL DEFAULT 1, generation INTEGER NOT NULL DEFAULT 1
      );
    `);
    const stop = (id: "OLD.sessionId" | "NEW.sessionId") => `
      INSERT INTO helm_chat_retirements (sessionId) VALUES (${id}) ${retire};
      ${cancelWork(`= ${id}`)}
    `;
    const reopen = "UPDATE helm_chat_retirements SET retired = 0 WHERE sessionId = NEW.sessionId AND retired = 1;";
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS helm_chat_inserted_retired AFTER INSERT ON helm_conversations
        WHEN (NEW.isOpen = 0 AND NEW.superseded = 0) OR EXISTS (
          SELECT 1 FROM bridge_session_state WHERE sessionId = NEW.sessionId AND archived = 1
        ) BEGIN ${stop("NEW.sessionId")} END;
      CREATE TRIGGER IF NOT EXISTS helm_chat_removed AFTER DELETE ON helm_conversations
        BEGIN ${stop("OLD.sessionId")} END;
      CREATE TRIGGER IF NOT EXISTS helm_chat_closed AFTER UPDATE OF isOpen ON helm_conversations
        WHEN NEW.isOpen = 0 AND NEW.superseded = 0 BEGIN ${stop("NEW.sessionId")} END;
      CREATE TRIGGER IF NOT EXISTS helm_chat_reopened AFTER UPDATE OF isOpen ON helm_conversations
        WHEN NEW.isOpen = 1 AND NOT EXISTS (
          SELECT 1 FROM bridge_session_state WHERE sessionId = NEW.sessionId AND archived = 1
        ) BEGIN ${reopen} END;
      CREATE TRIGGER IF NOT EXISTS helm_chat_restored AFTER UPDATE OF archived ON bridge_session_state
        WHEN OLD.archived = 1 AND NEW.archived = 0 AND NOT EXISTS (
          SELECT 1 FROM helm_conversations WHERE sessionId = NEW.sessionId AND isOpen = 0 AND superseded = 0
        ) BEGIN ${reopen} END;
    `);
    for (const [name, event] of [["insert", "INSERT"], ["update", "UPDATE OF archived"]]) {
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS helm_chat_archive_${name} AFTER ${event} ON bridge_session_state
          WHEN NEW.archived = 1 BEGIN
            ${stop("NEW.sessionId")}
            UPDATE deferred_prompts SET status = 'cancelled', updatedAt = ${now}
              WHERE sessionId = NEW.sessionId AND status = 'pending' AND purpose = 'delivery'
                AND id GLOB '${MANAGEMENT_JOB_DELIVERY_ID_PREFIX}*';
          END;
      `);
    }
    // Enforce admission even for outbox inserts and reactivations outside the trigger service.
    const retired = `EXISTS (${retiredIds} AND sessionId = NEW.sessionId)`;
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS helm_chat_trigger_insert BEFORE INSERT ON triggers
        WHEN ${retired} AND NEW.status IN ('active','running','paused')
        BEGIN SELECT RAISE(ABORT, 'Restore or reopen the chat before starting a trigger.'); END;
      CREATE TRIGGER IF NOT EXISTS helm_chat_trigger_arm BEFORE UPDATE OF status ON triggers
        WHEN NEW.status IN ('active','running') AND ${retired}
        BEGIN SELECT RAISE(IGNORE); END;
      CREATE TRIGGER IF NOT EXISTS helm_chat_outbox_insert AFTER INSERT ON deferred_prompts
        WHEN ${retired} AND ${automation("NEW.")} AND NEW.status IN ('pending','running')
        BEGIN UPDATE deferred_prompts SET ${cancelDelivery} WHERE id = NEW.id; END;
      CREATE TRIGGER IF NOT EXISTS helm_chat_outbox_arm BEFORE UPDATE OF status ON deferred_prompts
        WHEN NEW.status IN ('pending','running')
          AND (OLD.retirementReason IS NOT NULL OR (${retired} AND ${automation("NEW.")}))
        BEGIN SELECT RAISE(IGNORE); END;
    `);
    // Run after legacy defers migrate and before any runner can reclaim an expired lease.
    db.exec(`
      INSERT INTO helm_chat_retirements (sessionId)
      SELECT sessionId FROM helm_conversations WHERE isOpen = 0 AND superseded = 0
      UNION ALL SELECT sessionId FROM bridge_session_state WHERE archived = 1 ${retire};
      ${cancelWork(`IN (${retiredIds})`)}
    `);
  });
}

/** Null while retired; an old turn never regains permission just because its chat reopened. */
export function prepareChatTriggerGeneration(db: DatabaseSync) {
  type Retirement = { retired: number; generation: number };
  const query = db.prepare("SELECT retired, generation FROM helm_chat_retirements WHERE sessionId = ?");
  return (sessionId: string): number | null => {
    const row = query.get(sessionId) as Retirement | undefined;
    return row?.retired ? null : row?.generation ?? 0;
  };
}
