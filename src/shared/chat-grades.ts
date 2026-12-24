/** Which chats a view or grading run covers. Classifier, label and value names are open strings. */
export interface ChatGradesFilters {
  /** First and last local day (YYYY-MM-DD) a chat was active; open when absent. */
  from?: string;
  to?: string;
  /** Model ids (the model that did most of a chat's work); empty or absent means every model. */
  models?: string[];
  /** Include chats a trigger or schedule started. Off by default. */
  includeScheduled?: boolean;
  /** Only these chats, of those the other filters match. */
  sessionIds?: string[];
}

/** Why a chat has no grade: no log, log too big, log the runtime rejected, or a failed call. */
export type ChatGradeSkipReason = "missing" | "too-large" | "invalid" | "error";

/** GET /api/chat-grades/runs. Kept in memory: a restart ends a run, saved grades stay. */
export interface ChatGradesRunStatus {
  running: boolean;
  /** Chats the current or last run set out to grade, and how many it has finished. */
  total: number;
  done: number;
  /** Input and output tokens the judges used so far. */
  judgeTokens: number;
  finishedAt?: string;
}

/** A graded chat with the Bridge context needed to read its units. */
export interface ChatGradesUnitChat {
  sessionId: string;
  title: string;
  model: string;
  /** The last local day (YYYY-MM-DD) in the range the chat was active, or "" when unknown. */
  date: string;
  scheduled: boolean;
  playbook?: string;
  taskId?: string;
  taskTitle?: string;
  /** For an A/B test's second chat, the user's chat it was paired with. */
  twinOf?: string;
  /** Set when excerpts were asked for but this chat's log could not give them. */
  excerpts?: "too-large" | "unreadable";
}

/** The message that opened a unit and the agent's last reply before the next, cut short. */
export interface ChatGradesExcerpt {
  user: string;
  agent: string;
}

/** One classifier unit as the runtime gave it. Labels are model output: count, never act on one. */
export interface ChatGradesUnit {
  sessionId: string;
  classifier: string;
  classifierVersion: number;
  /** prompt, turn, task or session. */
  scope: string;
  unitId: string;
  ordinal: number;
  anchorEventId?: string;
  /** success, declined, abandoned or failed; only success carries labels. */
  status: string;
  labels: Record<string, string>;
  metrics: Record<string, number>;
  textTruncated: boolean;
  unresolvedBoundaries: number;
  judgeModel?: string;
  excerpt?: ChatGradesExcerpt;
}

/** GET /api/chat-grades/units */
export interface ChatGradesUnits {
  chats: ChatGradesUnitChat[];
  units: ChatGradesUnit[];
}
