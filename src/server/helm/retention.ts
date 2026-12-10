import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import { isRecord } from "../../shared/is-record.js";
import type { AppContext } from "../app-context.js";
import { sessionArchiveBlocker } from "../session-archive-policy.js";
import { readSessionEventsTail, resolveSessionEventsPath } from "../session-disk-reader.js";

interface HelmSessionOwner {
  /** Commit the archive write and ownership change together, then drop the cached profile ID. */
  releaseSession(sessionId: string, archive?: () => void): boolean;
}

export function helmRetentionBlocked(ctx: AppContext, sessionId: string): boolean {
  return ctx.sessionManager.isSessionCreatingOrDeleting(sessionId) || !!sessionArchiveBlocker(ctx, sessionId)
    || ctx.voiceJobManager.hasOpenJobForSession(sessionId);
}

const DRAFT_EVENTS = new Set(["session.start", "session.resume", "session.model_change", "session.idle", "session.shutdown"]);

/** Only a complete log of lifecycle events proves a draft; preserve all other events. */
async function sessionHistory(ctx: AppContext, sessionId: string): Promise<"saved" | "empty" | "unavailable"> {
  const path = resolveSessionEventsPath(ctx.copilotHome, sessionId);
  try {
    const log = await readSessionEventsTail(path, { maxBytes: 64 * 1024 });
    if (!log.complete || log.malformedLineCount > 0) return "saved";
    if (log.bytesRead !== log.fileSize) return "unavailable";
    return log.events.every((event) => isRecord(event) && typeof event.type === "string" && DRAFT_EVENTS.has(event.type))
      ? "empty" : "saved";
  } catch (error) {
    if (!isRecord(error) || error.code !== "ENOENT") throw error;
  }
  // A missing log in an existing session isn't proof that the session was never created.
  try {
    await stat(dirname(path));
    return "unavailable";
  } catch (error) {
    if (!isRecord(error) || error.code !== "ENOENT") throw error;
  }
  return (await ctx.cliSessionCatalog?.listSessions({ ids: [sessionId] }))?.length ? "unavailable" : "empty";
}

export async function expireHelmSession(ctx: AppContext, owner: HelmSessionOwner, session: {
  sessionId: string;
  activityAt: string;
  expectsHistory: boolean;
  draftOnly?: boolean;
  stillEligible(): boolean;
}): Promise<boolean> {
  const { sessionId } = session;
  if (helmRetentionBlocked(ctx, sessionId)) return false;
  const activity = ctx.sessionMetaStore.getMeta(sessionId)?.lastVisibleActivityAt;
  const history = await sessionHistory(ctx, sessionId);
  if (history === "unavailable") return false;
  const saved = history === "saved";
  if (saved) {
    if (session.draftOnly) return false;
    // An orphan log with neither a workspace nor a catalog row can't be listed or restored.
    const rows = await ctx.sessionManager.readSessionsFromDisk([sessionId], { failOnReadError: true });
    if (!rows.length && !(await ctx.cliSessionCatalog?.listSessions({ ids: [sessionId] }))?.length) return false;
  }
  if (!session.stillEligible() || helmRetentionBlocked(ctx, sessionId)
    || ctx.sessionMetaStore.getMeta(sessionId)?.lastVisibleActivityAt !== activity) return false;
  if (!saved && (session.expectsHistory || activity || ctx.sessionManager.isSessionWarm(sessionId))) return false;
  const archive = () => {
    // Without an activity signal an unnamed chat could vanish from the list on restore.
    if (!activity) ctx.sessionMetaStore.setLastVisibleActivityAt(sessionId, session.activityAt);
    ctx.sessionMetaStore.setArchived(sessionId, true);
  };
  if (!owner.releaseSession(sessionId, saved ? archive : undefined)) return false;
  ctx.sessionManager.invalidateSessionConfig(sessionId, "Helm retention");
  if (saved) ctx.globalBus.emit({ type: "session:archived", sessionId, archived: true });
  return true;
}
