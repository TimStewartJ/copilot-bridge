import type { CopilotContextTier } from "./copilot-context.js";

export interface SessionModelUsageOptions {
  includeArchived?: boolean;
  refresh?: boolean;
}

export interface SessionModelUsageEntry {
  model: string;
  sessionCount: number;
  /** Chats with a turn or another operation in flight when they were counted; a move skips them. */
  busyCount: number;
}

export interface SessionModelUsage {
  scannedAt: string;
  /** Listed chats in the requested scope. */
  sessionCount: number;
  /** Chats whose model could not be read from the runtime or the event log. */
  unknownCount: number;
  /** Most used first. */
  models: SessionModelUsageEntry[];
}

export type SessionModelMoveRequest = (
  | { fromModel: string; fromModels?: never }
  | { fromModels: string[]; fromModel?: never }
) & {
  toModel: string;
  /** Omitted or false skips archived chats and archived-task chats, even in sessionIds. */
  includeArchived?: boolean;
  /** Omitted: each chat keeps its effort, or the nearest one the new model supports. */
  reasoningEffort?: string;
  /** Omitted: a chat keeps as large a window as it has, if the new model offers one. */
  contextTier?: CopilotContextTier;
  /** Compact a chat too big for the new model, then move it; off leaves such a chat alone. */
  compact?: boolean;
  /** Limits the move to these chats, for example to put back the chats an earlier move changed. */
  sessionIds?: string[];
  /** Report what would move without changing anything. */
  dryRun?: boolean;
};

export interface SessionModelMoveRetry {
  retryJobId: string;
  /** True retries only oversized chats; false retries busy, failed and untried chats. */
  compact: boolean;
}

/** Same-model moves are useful only when applying a specific effort or context. */
export function canMoveFrom(model: string, toModel: string, effort?: string, tier?: CopilotContextTier): boolean {
  return model !== toModel || Boolean(effort || tier);
}

interface MoveSources {
  /** First effective source, for single-model callers. */
  fromModel: string;
  fromModels: string[];
}

export interface SessionModelMoveCandidate {
  sessionId: string;
  model: string;
  title?: string;
  busy: boolean;
  reasoningEffort?: string;
  contextTier?: CopilotContextTier;
}

/** The answer to a dry run. */
export interface SessionModelMovePlan extends MoveSources {
  dryRun: true;
  toModel: string;
  sessions: SessionModelMoveCandidate[];
}

export const SESSION_MODEL_MOVE_OUTCOMES = ["moved", "busy", "needs-compaction", "changed", "failed"] as const;

/** changed: the chat left the source model or was archived outside the requested scope. */
export type SessionModelMoveOutcome = typeof SESSION_MODEL_MOVE_OUTCOMES[number];

export interface SessionModelMoveResult {
  sessionId: string;
  title?: string;
  outcome: SessionModelMoveOutcome;
  detail?: string;
  /** The source counted for this chat, even if it subsequently changed. */
  previousModel: string;
  previousReasoningEffort?: string;
  previousContextTier?: CopilotContextTier;
}

/** cancelled: on request; stopped: after repeated failures; both leave the rest untouched. */
export type SessionModelMoveStatus = "running" | "completed" | "cancelled" | "stopped";

export interface SessionModelMoveJob extends MoveSources {
  id: string;
  status: SessionModelMoveStatus;
  toModel: string;
  includeArchived: boolean;
  reasoningEffort?: string;
  contextTier?: CopilotContextTier;
  compact: boolean;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  /** Original candidates, including during a retry. */
  total: number;
  /** Chats that have had their turn. */
  processed: number;
  counts: Record<SessionModelMoveOutcome, number>;
  currentSessionId?: string;
  cancelRequested: boolean;
  /** Why a `stopped` move gave up. */
  stopReason?: string;
  results: SessionModelMoveResult[];
}

export interface SessionModelMoveState {
  /** The running move, or the last one since the server started. */
  job: SessionModelMoveJob | null;
}
