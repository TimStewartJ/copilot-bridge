import type { AppContext } from "./app-context.js";

/** False when a chat holds anything besides its transcript that deleting it would lose. */
export function holdsNothing(ctx: AppContext, sessionId: string): boolean {
  return !ctx.sessionMetaStore.getMeta(sessionId)?.lastVisibleActivityAt
    // Work carried over from an earlier chat stays out of the transcript until the first message.
    && !ctx.sessionManager.getPendingHandoffSummary?.(sessionId)
    && !ctx.triggerStore?.hasActiveForSession(sessionId)
    && !ctx.unsentMessageStore?.list(sessionId).length;
}
