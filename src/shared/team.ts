export const TEAM_ROLE_GUIDANCE = {
  coordinator: "You coordinate this task's team. Plans and questions start nothing. When the user asks you to run the team, "
    + "task_outcomes start with their full goal, then assign briefs. Bridge sends each open brief to its owner once that chat "
    + "is free and returns to you as work comes back. Accept only proof you checked; answer a blocked brief by assigning it "
    + "again. Conclude when the goal is met and report here.",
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
}

export interface TeamRun {
  id: string;
  taskId: string;
  coordinatorId: string;
  goal: string;
  startedAt: number;
  /** Chats this run created; archived when it ends. */
  recruited?: string[];
  /** Chat the run waits for: asking a question, archived, or a coordinator that yielded twice. */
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
