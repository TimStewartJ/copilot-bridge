import type { OutcomeBrief } from "./team-outcomes.js";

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
  canRecruit?: boolean;
  /** Chats this run created; archived when it ends. */
  recruited?: string[];
  // Present only on historical capped runs.
  workers?: number;
  turns?: number;
  minutes?: number;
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
  ownerId?: string;
  revision?: number;
  correction?: boolean;
  nextPass?: { next: string; newChats: number };
  released?: string[];
}

export function isCorrection(a: RunAttempt) {
  return a.role === "worker" && (a.correction ?? a.id.endsWith("-2"));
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
  expiresAt?: number;
  attempts: RunAttempt[];
  items: RunItem[];
  phase: "plan" | "work" | "review" | "recovery";
  /** Chat the run is waiting for: busy, asking a question or not ready yet. */
  waiting?: string;
  /** Next pass the lead requested with continue; sent with its next turn. */
  followUp?: string;
  /** Last time the run was resumed after a Bridge restart. */
  resumedAt?: number;
  report?: {
    at: number;
    status: "complete" | "attention" | "stopped" | "expired" | "interrupted";
    summary: string;
  };
}

export function teamUsage(run: TeamRun) {
  return { turns: run.attempts.length, workers: run.attempts.filter(a => a.role === "worker").length };
}
