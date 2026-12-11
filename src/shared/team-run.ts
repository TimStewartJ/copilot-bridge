import type { OutcomeBrief } from "./team-outcomes.js";

export const RUN_LIMITS = { workers: 8, turns: 12, minutes: 60 } as const;
export const MAX_TEAM_OWNERS = RUN_LIMITS.workers / 2;

// Older reports can contain a frozen source and line citations instead of project receipts.
interface RunContext {
  id: string;
  previousId: string | null;
  coordinatorId: string;
  version: number;
  mode: "scripted" | "model" | "project";
  participants?: string[];
  cost: "free" | "postpaid";
  goal: string;
  scope: string;
  material: string;
  workers: number;
  turns: number;
  minutes: number;
}

export type RunProof = {
  attemptId: string;
  answer: string;
  lines: number[];
};

export type RunItem = OutcomeBrief & {
  check: string;
  state: "open" | "working" | "retry" | "submitted" | "accepted" | "gap" | "blocked";
  reason?: string;
  proof?: RunProof;
  receipt?: { reportId: string; evidenceIndex: number; ref: string; claim: string };
};

export interface RunAttempt {
  id: string;
  role: "plan" | "worker" | "review";
  key?: string;
  status: "reserved" | "sent" | "returned" | "held" | "unknown";
  note?: string;
}

export interface TeamRun extends RunContext {
  taskId: string;
  taskCwd?: string;
  model: string;
  workspaces?: Record<string, string>;
  conclusion?: { summary: string; coverage: "complete" | "gap" };
  instructions: string;
  build: string;
  startedAt: number;
  expiresAt: number;
  attempts: RunAttempt[];
  items: RunItem[];
  phase: "plan" | "work" | "review" | "recovery";
  report?: {
    at: number;
    status: "complete" | "attention" | "stopped" | "expired" | "interrupted";
    summary: string;
  };
}

export function teamUsage(run: TeamRun) {
  return { turns: run.attempts.length, workers: run.attempts.filter(a => a.role === "worker").length };
}
