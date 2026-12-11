import type { TeamRun } from "../../../shared/team-run";
import type { Session } from "../../api";

// Display only: match this run's exact Bridge-generated prompts, never a title prefix.
export function teamChatLabel(run: TeamRun | undefined, chat: Session | undefined, inList = false) {
  if (run?.mode !== "project" || !chat?.summary) return;
  const flat = (s: string) => s.replace(/\s+/g, " ").trim();
  const matches = (stage: string, text: string) => flat(chat.summary!) === flat(`Team run · ${stage} ${text}`);
  if (chat.sessionId === run.coordinatorId && (flat(chat.summary) === flat(run.goal) || matches("Plan", run.goal) || matches("Review", run.goal))) {
    return "Coordinator";
  }
  const i = run.items.findIndex(job => job.ownerId === chat.sessionId);
  const job = run.items[i];
  if (!job || !run.attempts.some(a => a.key === job.key && a.note &&
    matches(a.id.endsWith("-2") ? "Correction" : "Work", `${job.title}: ${a.note}`))) return;
  const role = `Worker ${i + 1}`;
  return inList ? `${role} · ${job.title}` : role;
}
