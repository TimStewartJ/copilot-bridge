import type { CompletionEvidence } from "./completion-report.js";
import type { EvidenceKind } from "./workflow-vocabulary.js";

export const TEAM_ROLE_GUIDANCE = {
  coordinator: "For team work on this task, consider coordination via playbook_select if the user hasn't chosen a playbook. Use task_outcomes list. Selection, setup, questions and plans authorize no dispatch. On a direct user request to proceed with team work, choose eligible owners or request new chats with start, then yield. Never use generic sends for this. Clarify unclear scope; turns are metered, not a spending cap. In project turns follow the bounded plan and review instructions. Check current proof before accepting; report results and gaps here.",
  owner: "For this task, read your briefs with task_outcomes. Record progress or a blocker and next step before yielding. Submit matching proof via verify_complete.outcome. A completed turn is not acceptance or permission to act.",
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
