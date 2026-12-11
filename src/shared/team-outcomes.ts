import type { CompletionEvidence } from "./completion-report.js";
import type { EvidenceKind } from "./workflow-vocabulary.js";

export const TEAM_ROLE_GUIDANCE = {
  coordinator: "Team lead for this task. Consider the coordination playbook if none is chosen. Plans, setup and questions start nothing. When the user asks you to run the team: task_outcomes list, then start with the full goal and owners or newChats (canRecruit if the user allows more workers). While it runs, dispatch, accept and conclude in any of your turns, including the one that started it. Bridge sends each dispatched job once its chat is free and brings you back to answer blocked briefs and review. The user's messages don't stop a run. Accept only proof you checked; report here.",
  owner: "Read your briefs with task_outcomes. Submit proof via verify_complete.outcome. Decide routine choices; for a real question, record a block. A finished turn is not acceptance.",
} as const;

export interface OutcomeTarget {
  taskId: string;
  key: string;
  revision: number;
  build: string;
  method: string;
}

export interface OutcomeBrief extends OutcomeTarget {
  ownerId: string;
  title: string;
  kind: EvidenceKind;
}

export interface OutcomeSubmission extends OutcomeTarget {
  performed: boolean;
  evidenceIndex: number;
}

interface Receipt {
  reportId: string;
  evidenceIndex: number;
}

export type OutcomeProgress =
  | { state: "open" | "revised"; next: string }
  | { state: "blocked"; blocker: string; alternatives: string; next: string }
  | { state: "submitted"; receipt: Receipt }
  | { state: "accepted"; receipt: Receipt; reviewerId: string }
  | { state: "withdrawn"; reason: string };

export type TeamOutcome = OutcomeBrief & OutcomeProgress;

export interface TeamConfig {
  coordinatorId: string | null;
  version: number;
}

export interface TeamView extends TeamConfig {
  run?: import("./team-run.js").TeamRun;
  availableIds: string[];
  outcomes: (TeamOutcome & { evidence?: CompletionEvidence })[];
}
