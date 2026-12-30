import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { isAutopilot } from "../../../shared/send-mode.js";
import { isSessionActive, type Session, type SessionModelState, type SessionPlaybookView } from "../../api";
import type { VoiceSessionActivity } from "../useBackgroundVoiceJobs";
import type { StatusEvent } from "../../useStatusStream";
import { queryKeys } from "../../queryClient";
import { helmStateQueryKey } from "../../helm/helm-api";
import { archivedEventSessionIds } from "../../../shared/session-archive-event.js";
import { TASK_OVERVIEW_KEY } from "./useTaskOverview";
import { addOptimisticSessionToCache, patchSessionQueryData } from "./useSessions";

function getVoiceSessionIntent(status: VoiceSessionActivity["status"]): string {
  if (status === "uploading") return "Uploading voice input";
  if (status === "sending") return "Sending voice message";
  return "Processing voice input";
}

/** Returns whether to link a newly created chat. Voice activity alone never creates a row. */
export function projectVoiceSessionActivity(queryClient: QueryClient, activity: VoiceSessionActivity): boolean {
  const dictation = { intentText: getVoiceSessionIntent(activity.status), voiceIntent: true };
  const created = !!activity.createdSession && !queryClient.getQueryData<Session[]>(queryKeys.sessions({ includeArchived: true }))
    ?.some((row) => row.sessionId === activity.sessionId && row.archived);
  if (created) {
    addOptimisticSessionToCache(queryClient, activity.sessionId, {
      runState: "busy", ...dictation,
      ...(activity.taskId ? { linkedTaskIds: [activity.taskId] } : {}),
    });
  }
  patchSessionQueryData(queryClient, [activity.sessionId], (session: Session): Partial<Session> => {
    const existingIntent = session.intentText?.trim() ?? "";
    const preserveExistingIntent = isSessionActive(session) && existingIntent.length > 0 && !session.voiceIntent;
    return {
      runState: session.runState === "stalled" ? "stalled" : "busy",
      ...(preserveExistingIntent ? {} : dictation),
    };
  });
  return created;
}

/** The dictation ended without starting a run, so a chat marked as working on it is idle again. */
export function settleVoiceSessionActivity(queryClient: QueryClient, sessionId: string): void {
  patchSessionQueryData(queryClient, [sessionId], (session: Session): Partial<Session> =>
    session.voiceIntent ? { runState: "idle", intentText: null, voiceIntent: false } : {});
}

/** Puts a chat's new playbook into its cached model state; an empty view means none is active. */
export function projectSessionPlaybook(
  queryClient: Pick<QueryClient, "setQueryData">,
  sessionId: string,
  view: SessionPlaybookView | undefined,
): void {
  queryClient.setQueryData<SessionModelState>(queryKeys.sessionModel(sessionId), (current) => {
    if (!current) return current;
    const { playbook: _previous, ...rest } = current;
    return view?.playbook ? { ...rest, playbook: view } : rest;
  });
}

export interface SessionEventEffects {
  queries: Pick<QueryClient, "invalidateQueries">;
  isHelmSession(sessionId: string): boolean;
  onBusy(sessionId?: string): void;
  onArchived(sessionIds: readonly string[], archived: boolean): void;
  onHistoryTruncated(sessionId?: string): void;
}

/** Projects server lifecycle events into session queries; transcript streaming stays separate. */
export function projectSessionEvent(
  queryClient: QueryClient,
  event: StatusEvent,
  effects: SessionEventEffects,
): boolean {
  const sessionId = "sessionId" in event ? event.sessionId : undefined;
  const isHelmSession = !!sessionId && effects.isHelmSession(sessionId);
  const activeSessionsKey = queryKeys.sessions({ includeArchived: false });
  const patch = (changes: Partial<Session>) => {
    if (sessionId) patchSessionQueryData(queryClient, [sessionId], changes);
  };
  const refetch = (...keys: QueryKey[]) => {
    for (const queryKey of keys) void effects.queries.invalidateQueries({ queryKey });
  };

  switch (event.type) {
    case "session:busy":
      patch({ runState: "busy" });
      effects.onBusy(sessionId);
      if (isHelmSession) refetch(helmStateQueryKey);
      refetch(queryKeys.dashboard);
      break;
    case "session:stalled":
      patch({ runState: "stalled" });
      if (isHelmSession) refetch(helmStateQueryKey);
      refetch(queryKeys.dashboard);
      break;
    case "session:mode":
      patch({ agentMode: isAutopilot(event.agentMode) ? "autopilot" : null });
      break;
    case "session:idle":
      patch({ runState: "idle", intentText: null, voiceIntent: false });
      if (isHelmSession) refetch(helmStateQueryKey);
      refetch(activeSessionsKey, queryKeys.dashboard);
      break;
    case "session:hold":
      if (event.hold) {
        patch({ runState: "busy", intentText: event.intent ?? null, voiceIntent: false });
        if (event.hold === "context-compact" || event.hold === "context-handoff") {
          effects.onBusy(sessionId);
        }
        if (isHelmSession) refetch(helmStateQueryKey);
        refetch(queryKeys.dashboard);
      } else {
        const nextRunState = event.runState ?? "idle";
        patch({
          runState: nextRunState,
          intentText: null,
          voiceIntent: false,
        });
        if (isHelmSession) refetch(helmStateQueryKey);
        refetch(activeSessionsKey, queryKeys.dashboard);
      }
      break;
    case "session:intent":
      patch({ intentText: event.intent ?? null, voiceIntent: false });
      break;
    case "session:title":
      if (event.title) {
        patch({ summary: event.title });
        if (isHelmSession) refetch(helmStateQueryKey);
      }
      refetch(queryKeys.dashboard);
      break;
    case "session:playbook":
      if (sessionId) projectSessionPlaybook(queryClient, sessionId, event.playbook);
      break;
    case "session:archived": {
      const ids = archivedEventSessionIds(event);
      if (ids.length > 0 && typeof event.archived === "boolean") {
        if (ids.some((id) => effects.isHelmSession(id))) refetch(helmStateQueryKey);
        effects.onArchived(ids, event.archived);
        patchSessionQueryData(queryClient, ids, { archived: event.archived });
      }
      refetch(["sessions"], queryKeys.taskArchivedSessionsRoot, queryKeys.tasks, queryKeys.dashboard, queryKeys.triggersRoot);
      break;
    }
    case "session:agents":
      if (event.backgroundAgents) patch({ backgroundAgents: event.backgroundAgents });
      if (isHelmSession) refetch(helmStateQueryKey);
      refetch(TASK_OVERVIEW_KEY);
      break;
    case "session:continuation":
      refetch(TASK_OVERVIEW_KEY);
      break;
    case "sessions:changed":
      refetch(sessionId ? activeSessionsKey : ["sessions"], queryKeys.dashboard);
      break;
    case "session:user-input": {
      const pendingUserInputCount = event.pendingUserInputCount ?? 0;
      patch({ pendingUserInputCount, needsUserInput: event.needsUserInput ?? pendingUserInputCount > 0 });
      if (isHelmSession) refetch(helmStateQueryKey);
      refetch(queryKeys.dashboard);
      break;
    }
    case "session:trigger-summary":
      if (sessionId && event.triggerSummary) {
        patch({ triggerSummary: event.triggerSummary });
        if (isHelmSession) refetch(helmStateQueryKey);
        refetch(queryKeys.sessionTriggers(sessionId), TASK_OVERVIEW_KEY);
      }
      break;
    case "session:history-truncated":
      effects.onHistoryTruncated(sessionId);
      break;
    case "trigger:fired":
      refetch(activeSessionsKey, queryKeys.tasks, TASK_OVERVIEW_KEY);
      if (event.taskId) refetch(queryKeys.task(event.taskId), queryKeys.taskTriggers(event.taskId));
      if (event.triggerId) refetch(queryKeys.triggerChats(event.triggerId));
      effects.onBusy(sessionId);
      break;
    default:
      return false;
  }
  return true;
}
