import { maxIsoTime } from "../shared/session-activity.js";
import type { AppContext } from "./app-context.js";
import { hasPendingChatAutomation } from "./triggers/retention.js";

export const SESSION_ARCHIVE_MAX_SESSIONS = 500;
const RECENT_UNREAD_MS = 7 * 86_400_000;

/** Check immediately before writing: archiving cancels the chat's triggers and deliveries. */
export function sessionArchiveBlocker(ctx: AppContext, sessionId: string): string | undefined {
  if (ctx.sessionManager.getPendingUserInputCount(sessionId) > 0) return "waiting on the user";
  if (ctx.sessionManager.isSessionBusy(sessionId)) return "running";
  const work = ctx.sessionManager.getSessionContinuationState?.(sessionId);
  if (work?.held || work?.runningAgentCount || work?.runningCommandCount) return "running";
  if (hasPendingChatAutomation(sessionId, ctx)) return "triggers pending";
  if (ctx.deferredPromptStore?.listDeliveriesForSession(sessionId)
    .some((delivery) => delivery.status === "pending" || delivery.status === "running")) {
    return "a result is waiting to be delivered";
  }
}

/** Decide before advancing read points so an unread reply survives closing its last task. */
export function settledTaskSessionIds(ctx: AppContext, taskId: string): string[] {
  const ids = ctx.taskStore.listOpenSessionIdsWithoutActiveTask(taskId);
  const meta = ctx.sessionMetaStore.listMetaFor(ids);
  const cutoff = Date.now() - RECENT_UNREAD_MS;
  return ids.filter((id) => {
    const activity = maxIsoTime(meta[id]?.lastVisibleActivityAt, meta[id]?.lastAttentionAt);
    if (activity && Date.parse(activity) > cutoff && ctx.readStateStore.isUnread(id, activity)) return false;
    return !sessionArchiveBlocker(ctx, id);
  });
}
