export const TEAM_ROLE_GUIDANCE = {
  coordinator: "You coordinate this task's team. Plans and questions start nothing. When the user asks you to run the team, "
    + "task_outcomes start with their full goal and a pass/fail done condition, then assign short, self-contained briefs: "
    + "the result and how to check it in a few sentences. Cut detail rather than moving it into files. Add no scope beyond the goal. "
    + "Bridge sends briefs to free owners and brings back questions and results. "
    + "Workers grade their own work, so don't take a report at its word. Before accepting anything that matters, assign a "
    + "check with verifies: Bridge runs it in a fresh chat that knows nothing of the work. Tell it what must hold and how to "
    + "observe it, never how it was built or what was claimed. If the checker disagrees, it wins until you resolve it. "
    + "Reassign with answers or corrections. Conclude when the done condition holds and report here.",
  owner: "You own team briefs on this task. Do only your brief. Prove it with verify_complete and outcome {taskId, key}. "
    + "For a decision you cannot make, task_outcomes block with your question.",
} as const;

export type BriefState = "open" | "working" | "returned" | "submitted" | "blocked" | "accepted" | "dropped";

export interface Brief {
  key: string;
  ownerId: string;
  title: string;
  next: string;
  state: BriefState;
  question?: string;
  reportId?: string;
  note?: string;
  /** Summary of the submitted report. */
  claim?: string;
  /** The brief this one re-checks from a fresh chat. */
  verifies?: string;
}

export interface TeamRun {
  id: string;
  taskId: string;
  coordinatorId: string;
  goal: string;
  /** Pass/fail condition the coordinator concludes against. */
  done?: string;
  startedAt: number;
  /** Chats this run created; archived when it ends. */
  recruited?: string[];
  /** A busy or asking chat, or a coordinator that is unavailable or yielded twice. */
  waiting?: string;
  nudged?: boolean;
  resumedAt?: number;
  report?: { at: number; status: string; summary: string };
}

export interface TeamView {
  coordinatorId: string | null;
  availableIds: string[];
  briefs: Brief[];
  run?: TeamRun;
}
