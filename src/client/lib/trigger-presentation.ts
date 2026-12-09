import type { DsStatusKind } from "../design/tokens";
import type { TriggerCheckOutcome, TriggerStatus, TriggerThen, TriggerView, TriggerWhen } from "../api";

const PROMPT_EXCERPT_CHARS = 60;
const COMMAND_LABEL_CHARS = 32;
const INTERPRETERS = new Set(["python", "python3", "node", "bash", "sh", "zsh", "pwsh", "powershell", "npx", "tsx", "deno", "bun"]);
const WEEKDAYS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];

/** A trigger's name, or the start of its prompt when it has none. */
export function triggerLabel(trigger: Pick<TriggerView, "name" | "prompt">): string {
  if (trigger.name?.trim()) return trigger.name.trim();
  const firstLine = trigger.prompt.trim().split(/\r?\n/)[0] ?? "";
  return firstLine.length > PROMPT_EXCERPT_CHARS ? `${firstLine.slice(0, PROMPT_EXCERPT_CHARS - 1)}…` : firstLine || "Trigger";
}

export const TRIGGER_THEN_LABEL: Record<TriggerThen, string> = {
  worker: "Runs a worker",
  message: "Sends the prompt",
  new_chat: "Start a chat in this task",
  new_task: "Create a task",
  helm: "Wakes Helm",
};

/** The last step of a trigger's flow, in two or three words. */
export const TRIGGER_THEN_STEP: Record<TriggerThen, string> = {
  worker: "Worker reports here",
  message: "Posts to this chat",
  new_chat: "Starts a chat",
  new_task: "Creates a task",
  helm: "Wakes Helm",
};

/** Paused, finished and failed triggers can no longer fire on their own. */
export function isTriggerLive(status: TriggerStatus): boolean {
  return status === "active" || status === "running" || status === "paused";
}

/** "active" → "Active"; also used for delivery statuses. */
export function triggerStatusLabel(status: string): string {
  if (status === "completed") return "Finished";
  return status.charAt(0).toUpperCase() + status.slice(1);
}

export function triggerStatusKind(status: TriggerStatus): DsStatusKind {
  switch (status) {
    case "active": return "on";
    case "running": return "working";
    case "paused": return "paused";
    case "completed": return "done";
    case "failed": return "danger";
    case "cancelled":
    case "expired": return "closed";
  }
}

function formatClock(hour: number, minute: number): string {
  const suffix = hour < 12 ? "AM" : "PM";
  const h = hour % 12 === 0 ? 12 : hour % 12;
  return `${h}:${String(minute).padStart(2, "0")} ${suffix}`;
}

function formatEvery(seconds: number): string {
  if (seconds % 86_400 === 0) return seconds === 86_400 ? "Every day" : `Every ${seconds / 86_400} days`;
  if (seconds % 3_600 === 0) return seconds === 3_600 ? "Every hour" : `Every ${seconds / 3_600} h`;
  if (seconds % 60 === 0) return seconds === 60 ? "Every minute" : `Every ${seconds / 60} min`;
  return `Every ${seconds} s`;
}

function plainNumber(field: string, max: number): number | null {
  if (!/^\d+$/.test(field)) return null;
  const value = Number(field);
  return value <= max ? value : null;
}

function describeWeekdays(field: string): string | null {
  if (field === "1-5") return "Weekdays";
  if (field === "0,6" || field === "6,0") return "Weekends";
  const days = field.split(",").map((part) => plainNumber(part, 7));
  if (days.some((day) => day === null)) return null;
  return days.map((day) => WEEKDAYS[day! % 7]).join(", ");
}

/** Common five-field cron shapes in words; null when the expression needs to be read as is. */
export function describeCron(cron: string): string | null {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
  if (month !== "*") return null;
  const everyMinutes = /^\*\/(\d+)$/.exec(minute);
  // A step restarts each hour or day, so it is an even interval only when it divides 60 or 24.
  if (everyMinutes && hour === "*" && dom === "*" && dow === "*") {
    const step = Number(everyMinutes[1]);
    return step > 0 && 60 % step === 0 ? formatEvery(step * 60) : null;
  }
  const m = plainNumber(minute, 59);
  if (m === null) return null;
  const everyHours = /^\*\/(\d+)$/.exec(hour);
  if (dom === "*" && dow === "*" && hour === "*") return m === 0 ? "Every hour" : `Every hour at :${String(m).padStart(2, "0")}`;
  if (dom === "*" && dow === "*" && everyHours) {
    const step = Number(everyHours[1]);
    return m === 0 && step > 0 && 24 % step === 0 ? formatEvery(step * 3_600) : null;
  }
  const hours = hour.split(",").map((part) => plainNumber(part, 23));
  if (hours.length > 1 && dom === "*" && dow === "*" && hours.every((value) => value !== null)) {
    if (hours.length === 2) return `Daily at ${formatClock(hours[0]!, m)} and ${formatClock(hours[1]!, m)}`;
    return `${hours.length} times a day at :${String(m).padStart(2, "0")}`;
  }
  const h = plainNumber(hour, 23);
  if (h === null) return null;
  const at = formatClock(h, m);
  if (dom === "*" && dow === "*") return `Daily at ${at}`;
  if (dom === "*") {
    const days = describeWeekdays(dow);
    return days ? `${days} at ${at}` : null;
  }
  const day = plainNumber(dom, 31);
  if (day !== null && dow === "*") return `Monthly on day ${day} at ${at}`;
  return null;
}

/** When it runs, short enough for a row: "Every 15 min", "Mondays at 8:00 AM". */
export function formatTriggerWhen(when: TriggerWhen): string {
  switch (when.kind) {
    case "at":
      return `Once, ${new Date(when.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`;
    case "every":
      return formatEvery(when.seconds);
    case "cron":
      return describeCron(when.cron) ?? `Cron ${when.cron}`;
  }
}

/** The cron's own time zone when it differs from this device's, else undefined. */
export function triggerForeignTimezone(when: TriggerWhen): string | undefined {
  if (when.kind !== "cron") return undefined;
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return when.timezone && when.timezone !== local ? when.timezone : undefined;
}

/** How far an interval trigger is through its wait, 0–1; null when it has no fixed cycle. */
export function triggerCycleProgress(trigger: Pick<TriggerView, "when" | "status" | "nextRunAt" | "runNow">, now: number): number | null {
  if (trigger.when.kind !== "every" || trigger.status !== "active" || trigger.runNow || !trigger.nextRunAt) return null;
  const cycleMs = trigger.when.seconds * 1_000;
  const remaining = new Date(trigger.nextRunAt).getTime() - now;
  if (!Number.isFinite(remaining) || cycleMs <= 0) return null;
  return Math.min(1, Math.max(0, 1 - remaining / cycleMs));
}

/** Where a trigger stands, in a few words: "Next in 12m", "Running now", "Paused". */
export function triggerStateLine(trigger: Pick<TriggerView, "status" | "nextRunAt" | "runNow">, timeUntil: (iso: string) => string): string {
  if (trigger.status === "running") return "Running now";
  if (trigger.status === "active") {
    if (trigger.runNow) return "Runs now";
    if (trigger.nextRunAt) return `Next ${timeUntil(trigger.nextRunAt)}`;
    return "Waiting";
  }
  return triggerStatusLabel(trigger.status);
}

function baseName(part: string): string {
  const segments = part.split(/[\\/]/);
  return segments[segments.length - 1] || part;
}

/** A check command as a person would say it: the script's name and its first arguments. */
export function checkCommandLabel(command: readonly string[]): string {
  if (command.length === 0) return "";
  let parts = [...command];
  if (INTERPRETERS.has(baseName(parts[0]!).toLowerCase().replace(/\.exe$/, "")) && parts.length > 1 && !parts[1]!.startsWith("-")) {
    parts = parts.slice(1);
  }
  parts[0] = baseName(parts[0]!);
  let label = "";
  for (const part of parts) {
    if (part.startsWith("--") && label) break;
    const next = label ? `${label} ${part}` : part;
    if (next.length > COMMAND_LABEL_CHARS) return label ? `${label} …` : `${next.slice(0, COMMAND_LABEL_CHARS - 1)}…`;
    label = next;
  }
  return label;
}

export const TRIGGER_CHECK_OUTCOME_LABEL: Record<TriggerCheckOutcome, string> = {
  baseline: "Baseline",
  unchanged: "Unchanged",
  changed: "Changed",
  quiet: "Nothing to do",
  fired: "Fired",
};

export function pluralize(count: number, noun: string): string {
  return `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;
}
