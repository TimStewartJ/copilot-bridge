import { isCorrection, type TeamRun } from "../../../shared/team-run";
import type { Session } from "../../api";

// Display only: match this run's exact Bridge-generated prompts, never a title prefix.
export function teamChatLabel(run: TeamRun | undefined, chat: Session | undefined, inList = false) {
  if (run?.mode !== "project" || !chat?.summary) return;
  const flat = (s: string) => s.replace(/\s+/g, " ").trim();
  const matches = (stage: string, text: string) => flat(chat.summary!) === flat(`Team run · ${stage} ${text}`);
  if (chat.sessionId === run.coordinatorId && (flat(chat.summary) === flat(run.goal) || matches("Plan", run.goal) || matches("Review", run.goal))) {
    return "Coordinator";
  }
  const attempts = run.attempts.filter(a => a.key && (!a.ownerId || a.ownerId === chat.sessionId));
  const job = run.items.find(i => attempts.some(a => a.key === i.key && (a.ownerId ?? i.ownerId) === chat.sessionId
    && a.note && matches(isCorrection(a) ? "Correction" : "Work", `${i.title}: ${a.note}`)));
  if (!job) return;
  const roster = Object.keys(run.workspaces ?? {}).filter(id => id !== run.coordinatorId).indexOf(chat.sessionId);
  const role = `Worker ${(roster < 0 ? run.items.indexOf(job) : roster) + 1}`;
  return inList ? `${role} · ${job.title}` : role;
}
