import type { DatabaseSync } from "../db.js";
import { runImmediateTransaction } from "../db-transaction.js";

/** Chat lists and runtime profiles consult the same committed Helm ownership. */
export function createHelmSessionOwnership(
  db: DatabaseSync,
  selectIds: string,
  releaseRow: (sessionId: string, archived: boolean) => number | bigint,
) {
  let ids: Set<string> | undefined;
  function ownedIds(): Set<string> {
    if (!ids) {
      const rows = db.prepare(selectIds).all() as Array<{ sessionId: string }>;
      ids = new Set(rows.map((row) => row.sessionId));
    }
    return ids;
  }

  function releaseSession(sessionId: string, archive?: () => void): boolean {
    const released = runImmediateTransaction(db, () => {
      // Prime a cold cache after rejecting nested transactions but before changing ownership.
      ownedIds();
      if (!releaseRow(sessionId, !!archive)) return false;
      archive?.();
      return true;
    });
    if (released) ids?.delete(sessionId);
    return released;
  }

  return {
    has: (id: string | null | undefined) => typeof id === "string" && ownedIds().has(id),
    added: (id: string) => { ids?.add(id); },
    removed: (id: string) => { ids?.delete(id); },
    releaseSession,
  };
}
