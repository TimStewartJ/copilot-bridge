import { createHash } from "node:crypto";

export type TaskNotesSource = "task" | "group";
/** Notes up to this length go whole with a chat's messages; longer ones go as their start. */
export const TASK_NOTES_BRIEF_LENGTH = 8000;
/** Agents may not grow notes past this; it stays under the brief so every chat sees them whole. */
export const TASK_NOTES_MAX_LENGTH = 6000;
export const CURRENT_NOTES_GUIDANCE = "Change notes only when what the next person needs to know changes. Replace the stale fact in place; keep current constraints, decisions and open questions. Leave routine checks in the chat. Record a consequential event once in task history (task_history_add) if it is not already there. Drop superseded or duplicate details without archiving them in Docs.";
/** Keeps a page under the 20 KB at which the CLI moves a tool's result to a file. */
const PAGE_LENGTH = 16_000;

function notesHash(prefix: string, notes: string): string {
  return createHash("sha256").update(prefix).update(notes).digest("hex").slice(0, 16);
}

/** Identifies the full source, not just the part shown in a brief or page. */
export function taskNotesRevision(notes: string): string {
  return notesHash("", notes);
}

/** Given only to a reader of the whole notes, so a brief's revision can't stand in for it. */
export function notesWriteTokenField(notes: string): { notesWriteToken?: string } {
  return notes.length > TASK_NOTES_BRIEF_LENGTH ? { notesWriteToken: notesHash("write:", notes) } : {};
}

/** Why these notes can't be replaced yet: an agent has only the start of long notes until read. */
export function notesWriteRefusal(current: string, token: unknown): string | undefined {
  const { notesWriteToken } = notesWriteTokenField(current);
  if (!notesWriteToken || token === notesWriteToken) return undefined;
  return token === undefined
    ? "These notes are longer than the excerpt in your context. To change part of task notes use notesEdit; to replace them, read them to the end with task_get_info (task_group_list for group notes) and pass its notesWriteToken."
    : "These notes changed since you read them. Read them again and pass the new notesWriteToken.";
}

/** Why an agent may not save these notes; notes over the limit may still shrink step by step. */
export function notesLengthRefusal(current: string, next: string, source: TaskNotesSource = "task"): string | undefined {
  if (next.length <= TASK_NOTES_MAX_LENGTH || next.length <= current.length) return undefined;
  const limit = TASK_NOTES_MAX_LENGTH.toLocaleString("en-US");
  const size = next.length.toLocaleString("en-US");
  return source === "task"
    ? `Task notes not saved: ${size} characters, limit ${limit}. ${CURRENT_NOTES_GUIDANCE} Read the full notes before a rewrite; retry only if current state needs an edit.`
    : `Group notes not saved: ${size} characters, limit ${limit}. Retain only current constraints shared by the group. Drop stale and duplicate detail; do not copy it to Docs. If an unrecorded decision still matters to one task, use that task's history.`;
}

/** Notes length against the cap, so an agent knows its room before an edit is refused. */
export function notesLengthLabel(notes: string): string {
  return `${notes.length.toLocaleString("en-US")} of ${TASK_NOTES_MAX_LENGTH.toLocaleString("en-US")} characters`;
}

/** Changes one exact passage, so nothing else has to be read or sent back. */
export function applyNotesEdit(notes: string, oldStr: string, newStr: string): { notes: string } | { error: string } {
  if (!oldStr) return { error: "old_str must not be empty." };
  const first = notes.indexOf(oldStr);
  if (first < 0) return { error: "old_str is not in the notes. Copy it exactly from the notes." };
  if (notes.includes(oldStr, first + 1)) return { error: "old_str appears more than once. Include more text around it." };
  // An unchanged anchor plus a separate Markdown paragraph is an insertion, not a replacement.
  const added = newStr.length - oldStr.length;
  if (added > 0 && (
    (newStr.endsWith(oldStr) && /\r?\n[ \t]*\r?\n$/.test(newStr.slice(0, added))) ||
    (newStr.startsWith(oldStr) && /^\r?\n[ \t]*\r?\n/.test(newStr.slice(oldStr.length)))
  )) {
    return { error: "Nothing was replaced: this adds a paragraph beside an unchanged passage. Replace the stale fact, or leave notes alone for a routine update. If a separate current fact belongs alongside everything still there, read the full notes and use notes to save the current summary." };
  }
  return { notes: notes.slice(0, first) + newStr + notes.slice(first + oldStr.length) };
}

export function sliceTaskNotes(notes: string, offset: number, length: number): string {
  let end = Math.min(offset + length, notes.length);
  // Returned offsets are UTF-16 positions, but a page must not split a character in two.
  if (end < notes.length && (notes.codePointAt(end - 1) ?? 0) > 0xffff) end--;
  return notes.slice(offset, end);
}

/** A continued read names the revision it started on, so two versions can't be stitched. */
export function notesContinuationRefusal(notes: string, offset: number, revision: unknown): string | undefined {
  return offset === 0 || (revision === taskNotesRevision(notes) && offset <= notes.length)
    ? undefined
    : "These notes changed since that read. Read them again from the start, without offset.";
}

export function readTaskNotesPage(notes: string, offset: number) {
  const text = sliceTaskNotes(notes, offset, PAGE_LENGTH);
  const end = offset + text.length;
  return {
    text,
    revision: taskNotesRevision(notes),
    nextOffset: end < notes.length ? end : null,
    ...(end < notes.length ? {} : notesWriteTokenField(notes)),
  };
}
