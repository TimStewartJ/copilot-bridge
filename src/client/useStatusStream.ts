import { useEffect, useRef } from "react";
import { API_BASE } from "./api";
import type { BackgroundAgentsSummary, SessionRunState, TriggerSummary } from "./api";
import type { AgentBackendStatus } from "../shared/agent-backend-status.js";
import type { SendMode } from "../shared/send-mode.js";
import type { ManagementJobStatus, ManagementJobType } from "./management-job-api";
import type { SessionPlaybookView } from "../shared/workflow-vocabulary.js";
import type { SessionResetJobSummary } from "../shared/session-reset.js";
import type { SessionHoldReason } from "../server/session-holds.js";

export type StatusEvent =
  | { type: "session:busy" | "session:stalled" | "session:idle"; sessionId?: string }
  | { type: "session:hold"; sessionId?: string; hold?: SessionHoldReason | null; intent?: string; runState?: SessionRunState }
  | { type: "session:reset"; sessionId?: string; resetJob?: SessionResetJobSummary }
  | { type: "session:mode"; sessionId?: string; agentMode?: SendMode }
  | { type: "session:title"; sessionId?: string; title?: string }
  | { type: "session:playbook"; sessionId?: string; playbook?: SessionPlaybookView }
  | { type: "skills:changed" }
  | { type: "session:intent"; sessionId?: string; intent?: string }
  | { type: "session:archived"; sessionId?: string; sessionIds?: string[]; archived?: boolean }
  | { type: "session:agents"; sessionId?: string; backgroundAgents?: BackgroundAgentsSummary }
  | { type: "session:continuation"; sessionId?: string }
  | { type: "sessions:changed"; sessionId?: string }
  | {
      type: "session:user-input";
      sessionId?: string;
      pendingUserInputCount?: number;
      needsUserInput?: boolean;
    }
  | { type: "session:trigger-summary"; sessionId: string; triggerSummary: TriggerSummary }
  | { type: "session:history-truncated"; sessionId?: string }
  | { type: "server:restart-changed" }
  | { type: "backend:status"; agentBackend: AgentBackendStatus }
  | { type: "status:connected" }
  | { type: "trigger:fired"; sessionId?: string; triggerId?: string; triggerName?: string; taskId?: string }
  | { type: "trigger:changed"; triggerId?: string; taskId?: string; sessionId?: string }
  /** reason "starters": only the task's suggested chats changed. */
  | { type: "task:changed"; taskId?: string; reason?: string }
  | { type: "management-job:changed"; jobId?: string; jobType?: ManagementJobType; status?: ManagementJobStatus }
  | { type: "docs:changed"; docPath?: string }
  | { type: "helm:changed"; reason?: string }
  | { type: "calendar:changed" }
  | { type: "readstate:changed"; readState?: Record<string, string> };

type StatusHandler = (event: StatusEvent) => void;

/** Fires a synthetic status:connected on each (re)connect so consumers can clear stale state. */
export function useStatusStream(onEvent: StatusHandler): void {
  const handlerRef = useRef(onEvent);
  handlerRef.current = onEvent;

  useEffect(() => {
    const es = new EventSource(`${API_BASE}/api/status-stream`);

    es.onopen = () => {
      handlerRef.current({ type: "status:connected" });
    };

    es.onmessage = (e) => {
      try {
        const event: StatusEvent = JSON.parse(e.data);
        handlerRef.current(event);
      } catch { /* skip malformed */ }
    };

    es.onerror = () => {
      // EventSource auto-reconnects — nothing to do
    };

    return () => { es.close(); };
  }, []);
}
