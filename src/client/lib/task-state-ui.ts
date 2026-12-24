import type { TaskOverviewRow } from "../../shared/task-overview";
import type { TaskPatch } from "../api";

export type StateTone = "warning" | "info" | "neutral";

const DAY_MS = 86_400_000;

export function formatShortDate(value: string, now = new Date()): string {
  const date = new Date(value);
  const days = Math.round((date.getTime() - now.getTime()) / DAY_MS);
  if (days >= 0 && days < 7) return date.toLocaleDateString(undefined, { weekday: "short", day: "numeric" });
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
}

/** The single most useful status for a task row, or none when nothing needs saying. */
export function stateBadge(row: TaskOverviewRow, now = new Date()): { label: string; tone: StateTone } | null {
  // A muted task surfaces only for its revisit date, so its row never speaks for its conversations.
  if (!row.muted && row.inputCount > 0) return { label: "Answer needed", tone: "warning" };
  if (!row.muted && row.stalledCount > 0) return { label: "Stalled", tone: "warning" };
  if (row.reasons.includes("revisit") && row.nextTouchAt) return { label: `Revisit · ${formatShortDate(row.nextTouchAt, now)}`, tone: "warning" };
  if (row.busyCount > 0) return { label: "Agent working", tone: "info" };
  if (row.state === "set_aside") return { label: row.muted ? "Muted" : "Deferred", tone: "neutral" };
  if (row.nextTouchAt && Date.parse(row.nextTouchAt) > now.getTime()) return { label: `Revisit ${formatShortDate(row.nextTouchAt, now)}`, tone: "neutral" };
  if (row.state === "gone_quiet") return { label: "Quiet", tone: "neutral" };
  if (row.waitingOn) return { label: "Waiting", tone: "neutral" };
  if (row.automationCount > 0) return { label: "Automated", tone: "neutral" };
  return null;
}

/** The change that finishes a task, and the change that restores every field it clears. */
export function finishPatches(row: TaskOverviewRow): { apply: TaskPatch; undo: TaskPatch } {
  return {
    apply: { completionAction: "complete-and-archive" },
    undo: {
      status: "active", deferred: row.deferred,
      nextAction: row.nextAction ?? null, waitingOn: row.waitingOn ?? null, nextTouchAt: row.nextTouchAt ?? null,
    },
  };
}

/** Set-aside tasks that still need the user, by id, with the reason to show. */
export function setAsideAttention(rows: readonly TaskOverviewRow[] | undefined, setAsideIds: ReadonlySet<string>, now = new Date()): Map<string, string> {
  const result = new Map<string, string>();
  for (const row of rows ?? []) {
    if (row.state !== "needs_you" || !setAsideIds.has(row.id)) continue;
    result.set(row.id, stateBadge(row, now)?.label ?? "Needs you");
  }
  return result;
}

/** "1 needs you" / "2 need you", for a collapsed section header. */
export function needsYouCount(count: number): string {
  return `${count} need${count === 1 ? "s" : ""} you`;
}
