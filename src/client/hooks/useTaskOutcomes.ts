import { useCallback, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { patchTask, type TaskPatch } from "../api";
import type { TaskOverviewRow } from "../../shared/task-overview";
import { finishPatches } from "../lib/task-state-ui";
import { claimTaskCompletionFeedback } from "../lib/task-completion-feedback";
import { haptic } from "../lib/haptics";

export interface OutcomeReceipt { message: string; undo: Array<{ id: string; patch: TaskPatch }> }

/** Finishes tasks through the task PATCH, keeping an exact undo. */
export function useTaskOutcomes() {
  const client = useQueryClient();
  const [pending, setPending] = useState(false);
  const [receipt, setReceipt] = useState<OutcomeReceipt | null>(null);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    await Promise.all([client.invalidateQueries({ queryKey: ["dashboard"] }), client.invalidateQueries({ queryKey: ["tasks"] }),
      client.invalidateQueries({ queryKey: ["task"] })]);
  }, [client]);

  /** Resolves true only when every task was changed. */
  const finishAll = useCallback(async (rows: TaskOverviewRow[]): Promise<boolean> => {
    if (!rows.length) return false;
    setPending(true); setError("");
    const undo: OutcomeReceipt["undo"] = [];
    try {
      for (const row of rows) {
        const patches = finishPatches(row);
        // Our receipt has a full undo; stop the global toast offering a partial one.
        claimTaskCompletionFeedback([row.id]);
        await patchTask(row.id, patches.apply);
        undo.push({ id: row.id, patch: patches.undo });
      }
      const subject = rows.length === 1 ? `“${rows[0].title}”` : `${rows.length} tasks`;
      haptic("success");
      setReceipt({ message: `Marked complete: ${subject}`, undo });
      return true;
    } catch (cause) {
      haptic("error");
      setError(`${cause instanceof Error ? cause.message : String(cause)}${undo.length ? ` (${undo.length} of ${rows.length} changed)` : ""}`);
      if (undo.length) setReceipt({ message: `Marked complete: ${undo.length} of ${rows.length} tasks`, undo });
      return false;
    } finally {
      setPending(false);
      await refresh();
    }
  }, [refresh]);

  const undoLast = useCallback(async () => {
    if (!receipt) return;
    setPending(true); setError("");
    try {
      for (const entry of receipt.undo) await patchTask(entry.id, entry.patch);
      setReceipt(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
      await refresh();
    }
  }, [receipt, refresh]);

  return { finishAll, undoLast, pending, receipt, error, dismiss: () => { setReceipt(null); setError(""); } };
}
