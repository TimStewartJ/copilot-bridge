import type { AppContext } from "./app-context.js";
import type { DatabaseSync } from "./db.js";
import type { TeamRun } from "../shared/team-run.js";
import { TeamConflict } from "./team-outcome-store.js";
import { isNeutralWorkspaceCwd } from "./neutral-workspace.js";

export function assertAuthority(ctx: AppContext, run: TeamRun) {
  const id = run.coordinatorId;
  if (Date.now() >= run.expiresAt) throw new TeamConflict("Run expired.");
  const task = ctx.taskStore.getTask(run.taskId);
  const config = ctx.teamOutcomeStore?.config(run.taskId);
  if (task?.status !== "active" || task.deferred || task.cwd !== run.taskCwd || (task.instructions ?? "") !== run.instructions
    || config?.coordinatorId !== id || config.version !== run.version || !ctx.teamOutcomeStore?.available(run.taskId).includes(id)) {
    throw new TeamConflict("Task or coordinator changed. Review before launching again.");
  }
  if (run.mode === "project") assertParticipant(ctx, run, id);
}

export function assertParticipant(ctx: AppContext, run: TeamRun, id: string) {
  if (ctx.runtimePaths && isNeutralWorkspaceCwd(run.workspaces?.[id], ctx.runtimePaths)) {
    throw new TeamConflict("Choose a project workspace before launching.");
  }
  const links = ctx.taskStore.listTaskLinksBySession([id]).get(id);
  if (links?.length !== 1 || links[0].id !== run.taskId || !ctx.teamOutcomeStore?.available(run.taskId).includes(id)
    || !run.workspaces?.[id] || run.workspaces[id] !== ctx.sessionManager.getEffectiveSessionCwd(id)) {
    throw new TeamConflict("Chat must keep its workspace and belong only to this task.");
  }
}

export function assertReady(db: DatabaseSync, ctx: AppContext, run: TeamRun, id = run.coordinatorId, own: boolean | "request" = false) {
  assertAuthority(ctx, run);
  if (run.mode === "project") assertParticipant(ctx, run, id);
  const manager = ctx.sessionManager;
  const state = manager.getSessionContinuationState(id);
  const watches = ctx.sessionWatchStore;
  const pending = ctx.eventBusRegistry.getBus(id)?.getPendingInteractionIndex();
  if (pending?.pendingUserInputs.length || pending?.pendingElicitations.length || pending?.pendingShellAuths.length) {
    throw new TeamConflict("Chat has a pending question. Leave it for the user.");
  }
  if (!manager.getDeferDeliveryReadiness().ready || manager.getSessionRunState(id) !== (own ? "busy" : "idle") || (!own && manager.isSessionBusy(id))
    || manager.getPendingUserInputCount(id) !== 0 || state.held || state.runningAgentCount || state.runningCommandCount) {
    throw new TeamConflict("Chat unavailable. Check pending questions and active work.");
  }
  if (!watches || watches.hasQueuedWork(id) || watches.listActiveForTarget(id).length || watches.listActiveForWatcher(id).length
    || (own !== "request" && ctx.interruptedRunStore?.list().some(m => m.sessionId === id))
    || db.prepare("SELECT 1 FROM triggers WHERE sessionId=? AND status IN ('active','running') LIMIT 1").get(id)
    || [...ctx.managementJobStore?.listActive() ?? [], ...ctx.managementJobStore?.listDeploysAwaitingActivation() ?? []]
      .some(j => j.originSessionId === id)) {
    throw new TeamConflict("Chat has queued work, a watch or a job.");
  }
}

export async function checkRuntime(ctx: AppContext, id: string) {
  const manager = ctx.sessionManager;
  const [creation, external, wake] = await Promise.all([
    manager.getSessionCreationState(id), manager.getExternalSessionUse([id]), manager.getRuntimeWake(id),
  ]);
  if (creation !== "present" || external.status !== "available" || external.inUse.length || wake !== "idle") {
    throw new TeamConflict("Cannot confirm an idle runtime. Check the chat first.");
  }
}
