// Task tidy-up chat: proposes moves out of instructions/notes, applies only what the user picks.
import type { AppContext } from "./app-context.js";
import { startTaskChat, type TaskChatLaunch } from "./task-chat-start.js";
import type { Task } from "./task-store.js";
import { CURRENT_NOTES_GUIDANCE, TASK_NOTES_MAX_LENGTH } from "./task-note-pages.js";

const MONTH = "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)(?![a-z])\\.?";
const DATED_REFERENCE = new RegExp(
  `\\b${MONTH}\\s?\\d{1,2}(?:st|nd|rd|th)?\\b|\\b\\d{1,2}\\s?${MONTH}|\\b\\d{4}-\\d{2}-\\d{2}\\b`,
  "gi",
);
const ID = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;
/** A rule may cite when it was verified; this many dated mentions usually means stories. */
const DATED_REFERENCES_FLAGGED = 3;
const LONG_INSTRUCTIONS = 6_000;

/** Plain-word signs that a task's instructions or notes need tidying; empty when fine. */
export function taskTidyHints(task: Pick<Task, "instructions" | "notes">): string[] {
  const hints: string[] = [];
  const instructions = task.instructions ?? "";
  const dates = (instructions.match(DATED_REFERENCE) ?? []).length;
  if (dates >= DATED_REFERENCES_FLAGGED) hints.push(`instructions mention specific dates ${dates} times`);
  const ids = new Set(instructions.match(ID) ?? []).size;
  if (ids > 0) hints.push(`instructions hold ${ids} ${ids === 1 ? "id" : "ids"} of specific items`);
  if (instructions.length > LONG_INSTRUCTIONS) hints.push(`instructions are ${instructions.length.toLocaleString("en-US")} characters`);
  if (task.notes.length >= TASK_NOTES_MAX_LENGTH) hints.push(`notes are ${task.notes.length.toLocaleString("en-US")} characters`);
  return hints;
}

export function buildTaskTidyPrompt(task: Pick<Task, "id" | "title" | "kind" | "doneWhen">): string {
  return [
    `Tidy the standing instructions and notes of the task "${task.title}" (taskId: ${task.id}). Read them first with task_get_info.`,
    "",
    "Where each kind of information belongs:",
    "- Instructions: lasting rules for every session, written as general principles that make sense to someone who was not there. Not stories of what went wrong, one-off exceptions, dated events or the ids of past items.",
    `- Notes: ${CURRENT_NOTES_GUIDANCE} Use momentum for the next step or outside dependency.`,
    "- Check task_history_list and the source before proposing to preserve anything. For changing facts keep a pointer to the source rather than yesterday's value.",
    "- Default to no Docs write. Only propose a requested document or a reference that answers a specific reusable question. Name the question and include only what answers it, never a copy of the old notes.",
    ...(task.kind !== "ongoing" && !task.doneWhen?.trim()
      ? ["- This task has no \"done when\". Suggest one: what must be true, checkable by someone else, for it to be finished."]
      : []),
    "",
    "How to do it:",
    "1. Propose before changing anything: show the new instructions and notes, what you would remove without a copy and why, and any missing decision worth recording.",
    "2. Preserve accepted requirements, open decisions and user-written rules that may still apply. When unsure, keep the passage and ask.",
    "3. Ask the user with ask_user which changes to apply.",
    "4. Before applying, read the task again. If its instructions or notes changed since your proposal, propose again from the new text.",
    "5. Apply only the selected changes. Save any approved reference or missing history entry before removing its source; on retry, check what already succeeded. Remove approved obsolete material without making a copy.",
    "6. Report what changed, including what was dropped.",
  ].join("\n");
}

/** Starts a chat on the task that tidies it, and waits until its first message is accepted. */
export function startTaskTidyChat(
  ctx: Pick<AppContext, "settingsStore" | "sessionManager" | "taskStore">,
  taskId: string,
  onCreated?: () => void,
): Promise<TaskChatLaunch> {
  return startTaskChat(ctx, taskId, buildTaskTidyPrompt, onCreated);
}
