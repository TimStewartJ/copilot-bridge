export const SESSION_RESET_MODES = ["compact", "fresh"] as const;

export type SessionResetMode = typeof SESSION_RESET_MODES[number];

export const SESSION_RESET_JOB_STATUSES = ["queued", "running", "succeeded", "failed"] as const;

export type SessionResetJobStatus = typeof SESSION_RESET_JOB_STATUSES[number];

/** Lean metadata broadcast over status-stream and list endpoints; never carries summary prose. */
export interface SessionResetJobSummary {
  id: string;
  sourceSessionId: string;
  mode: SessionResetMode;
  carryForward: boolean;
  status: SessionResetJobStatus;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  /** Result chat id on success: sourceSessionId for compact, successor chat id for fresh. */
  sessionId?: string;
  taskId?: string | null;
  tokensRemoved?: number;
  messagesRemoved?: number;
  hasHandoffSummary?: boolean;
  triggersRemainOnPrevious?: boolean;
  error?: string;
}

/** Full job detail returned by single-job lookup, including generated summary text when present. */
export interface SessionResetJob extends SessionResetJobSummary {
  summary?: string;
  handoffSummary?: string;
}

export interface StartSessionResetResponse {
  job: SessionResetJobSummary;
  reused: boolean;
}

export interface ListSessionResetsResponse {
  jobs: SessionResetJobSummary[];
}

export function isSessionResetJobTerminal(status: SessionResetJobStatus): boolean {
  return status === "succeeded" || status === "failed";
}

export function toSessionResetJobSummary(job: SessionResetJob): SessionResetJobSummary {
  const { summary: _summary, handoffSummary: _handoffSummary, ...summary } = job;
  return { ...summary };
}
