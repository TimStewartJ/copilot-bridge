// Pushes cross-session run-state, title and intent events to all connected SSE clients.

import type { TriggerSummary } from "./triggers/types.js";
import type { ManagementJobStatus, ManagementJobType } from "./management-job-store.js";
import type { BackgroundAgentsSummary } from "../shared/session-agents.js";
import type { AgentBackendStatus } from "../shared/agent-backend-status.js";
import type { SendMode } from "../shared/send-mode.js";
import type { SessionPlaybookView } from "../shared/workflow-vocabulary.js";
import type { SessionResetJobSummary } from "../shared/session-reset.js";
import type { SessionHoldReason } from "./session-holds.js";
import type { SessionRunState } from "./session-run-state-controller.js";

export interface StatusEvent {
  type: "session:busy" | "session:stalled" | "session:idle" | "session:hold" | "session:reset" | "session:mode" | "session:title" | "session:intent" | "session:archived" | "session:agents" | "session:continuation" | "sessions:changed" | "session:user-input" | "session:trigger-summary" | "session:history-truncated" | "server:restart-changed" | "trigger:fired" | "trigger:changed" | "task:changed" | "readstate:changed" | "management-job:changed" | "backend:status" | "docs:changed" | "helm:changed" | "calendar:changed" | "session:playbook" | "skills:changed" | "session:completion";
  sessionId?: string;
  /** `session:hold`: active hold reason, or null when the hold ends. */
  hold?: SessionHoldReason | null;
  /** `session:hold`: session run state after a hold ends (a continuation run may be active). */
  runState?: SessionRunState;
  /** `session:reset`: lean metadata for a queued, running, succeeded, or failed reset job. */
  resetJob?: SessionResetJobSummary;
  /** `session:archived` for several sessions at once; `sessionId` is then absent. */
  sessionIds?: string[];
  /** Page or collection path a `docs:changed` event is about; absent when many pages changed. */
  docPath?: string;
  reason?: string;
  jobId?: string;
  jobType?: ManagementJobType;
  status?: ManagementJobStatus;
  title?: string;
  intent?: string;
  archived?: boolean;
  pendingUserInputCount?: number;
  needsUserInput?: boolean;
  assistantPreview?: string;
  /** True when a non-quiet run persisted a compact UI reply preview (e.g. code/table-only). */
  hasReply?: boolean;
  /** A quiet run did not advance the chat's visible activity. */
  quiet?: boolean;
  triggerSummary?: TriggerSummary;
  backgroundAgents?: BackgroundAgentsSummary;
  /** `session:mode`: the CLI mode the session's runs use. */
  agentMode?: SendMode;
  triggerId?: string;
  triggerName?: string;
  taskId?: string;
  readState?: Record<string, string>;
  agentBackend?: AgentBackendStatus;
  /** `session:playbook`: the chat's playbook after the change. */
  playbook?: SessionPlaybookView;
}

type Listener = (event: StatusEvent) => void;

// ── Factory ───────────────────────────────────────────────────────

export function createGlobalBus() {
  const listeners = new Set<Listener>();

  function emit(event: StatusEvent): void {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch { /* don't let one listener break others */ }
    }
  }

  function subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  return { emit, subscribe };
}

export type GlobalBus = ReturnType<typeof createGlobalBus>;
