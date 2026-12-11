import type { DatabaseSync } from "../db.js";
import { runImmediateTransaction } from "../db-transaction.js";
import { LEGACY_DEFER_RESULT_PROMPT_PREFIX, TRIGGER_DELIVERY_PREFIXES } from "../triggers/messages.js";

const retiredIds = "SELECT sessionId FROM helm_chat_retirements WHERE retired = 1";
const now = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
const retire = `ON CONFLICT(sessionId) DO UPDATE SET retired = 1, generation = generation + 1
  WHERE retired = 0`;

// Results can outlive their trigger. Other outbox senders, including the user, keep their mail.
function automation(row: "" | "NEW."): string {
  const sources = TRIGGER_DELIVERY_PREFIXES.map(prefix => `${row}sourceId GLOB '${prefix}*'`);
  // The old outbox could store a Bridge result envelope without a source id.
  return `(${row}purpose = 'defer' OR ${sources.join(" OR ")}
    OR (${row}sourceId IS NULL AND ${row}prompt GLOB '${LEGACY_DEFER_RESULT_PROMPT_PREFIX}*'))`;
}

function cancelWork(owner: string): string {
  return `
    UPDATE triggers SET
      status = CASE WHEN status IN ('active','running','paused') THEN 'cancelled' ELSE status END,
      runNow = 0, nextRunAt = NULL, claimToken = NULL, leaseExpiresAt = NULL,
      checkPendingJson = NULL, updatedAt = ${now}
    WHERE sessionId ${owner} AND (status IN ('active','running','paused') OR runNow = 1
      OR claimToken IS NOT NULL OR checkPendingJson IS NOT NULL);
    UPDATE deferred_prompts SET status = 'cancelled', claimToken = NULL, leaseExpiresAt = NULL,
      updatedAt = ${now}
    WHERE sessionId ${owner} AND status IN ('pending','running','failed') AND ${automation("")};
    UPDATE defer_loops SET status = 'cancelled', claimToken = NULL, leaseExpiresAt = NULL,
      checkPending = NULL, updatedAt = ${now} WHERE sessionId ${owner} AND status IN ('active','running');
    DELETE FROM interrupted_run_markers WHERE sessionId ${owner};
  `;
}

/** Archive writes can be batched; retention deletes the owner inside its archive transaction. */
export function initializeHelmTriggerRetirement(db: DatabaseSync): void {
  runImmediateTransaction(db, () => {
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
        WHEN NEW.isOpen = 0 OR EXISTS (
          SELECT 1 FROM bridge_session_state WHERE sessionId = NEW.sessionId AND archived = 1
        ) BEGIN ${stop("NEW.sessionId")} END;
      CREATE TRIGGER IF NOT EXISTS helm_chat_removed AFTER DELETE ON helm_conversations
        BEGIN ${stop("OLD.sessionId")} END;
      CREATE TRIGGER IF NOT EXISTS helm_chat_closed AFTER UPDATE OF isOpen ON helm_conversations
        WHEN NEW.isOpen = 0 BEGIN ${stop("NEW.sessionId")} END;
      CREATE TRIGGER IF NOT EXISTS helm_chat_reopened AFTER UPDATE OF isOpen ON helm_conversations
        WHEN NEW.isOpen = 1 AND NOT EXISTS (
          SELECT 1 FROM bridge_session_state WHERE sessionId = NEW.sessionId AND archived = 1
        ) BEGIN ${reopen} END;
      CREATE TRIGGER IF NOT EXISTS helm_chat_restored AFTER UPDATE OF archived ON bridge_session_state
        WHEN OLD.archived = 1 AND NEW.archived = 0 AND NOT EXISTS (
          SELECT 1 FROM helm_conversations WHERE sessionId = NEW.sessionId AND isOpen = 0
        ) BEGIN ${reopen} END;
    `);
    for (const [name, event] of [["insert", "INSERT"], ["update", "UPDATE OF archived"]]) {
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS helm_chat_archive_${name} AFTER ${event} ON bridge_session_state
          WHEN NEW.archived = 1 AND EXISTS (SELECT 1 FROM helm_conversations WHERE sessionId = NEW.sessionId)
          BEGIN ${stop("NEW.sessionId")} END;
      `);
    }
    // Enforce admission even for outbox inserts and reactivations outside the trigger service.
    const retired = `EXISTS (${retiredIds} AND sessionId = NEW.sessionId)`;
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS helm_chat_trigger_insert BEFORE INSERT ON triggers
        WHEN ${retired} AND NEW.status IN ('active','running','paused')
        BEGIN SELECT RAISE(ABORT, 'Reopen the Helm chat before starting a trigger.'); END;
      CREATE TRIGGER IF NOT EXISTS helm_chat_trigger_arm BEFORE UPDATE OF status ON triggers
        WHEN NEW.status IN ('active','running') AND ${retired}
        BEGIN SELECT RAISE(IGNORE); END;
      CREATE TRIGGER IF NOT EXISTS helm_chat_outbox_insert AFTER INSERT ON deferred_prompts
        WHEN ${retired} AND ${automation("NEW.")} AND NEW.status IN ('pending','running')
        BEGIN
          UPDATE deferred_prompts SET status = 'cancelled', claimToken = NULL, leaseExpiresAt = NULL WHERE id = NEW.id;
        END;
      CREATE TRIGGER IF NOT EXISTS helm_chat_outbox_arm BEFORE UPDATE OF status ON deferred_prompts
        WHEN NEW.status IN ('pending','running') AND ${retired} AND ${automation("NEW.")}
        BEGIN SELECT RAISE(IGNORE); END;
    `);
    // Run after legacy defers migrate and before any runner can reclaim an expired lease.
    db.exec(`
      INSERT INTO helm_chat_retirements (sessionId)
      SELECT h.sessionId FROM helm_conversations h LEFT JOIN bridge_session_state s USING (sessionId)
      WHERE h.isOpen = 0 OR s.archived = 1 ${retire};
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
