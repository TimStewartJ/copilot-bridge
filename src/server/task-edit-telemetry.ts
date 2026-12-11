import type { IncomingHttpHeaders } from "node:http";
import type { AppContext } from "./app-context.js";
import type { BridgeToolInvocation } from "./agent-tools-mcp/adapter.js";
import { WEB_CLIENT_HEADER, WEB_CLIENT_HEADER_VALUE } from "../shared/web-client.js";
import type { Task, TaskChangeActor } from "./task-store.js";

type EditContext = Pick<AppContext, "telemetryStore" | "helmStore" | "helmThinkerStore">;
export type TaskEditActor = TaskChangeActor & { agentId?: string; unmarkedApi?: boolean };

type TaskEdit =
  | { operation: "task.update"; taskId: string; fields: (keyof Task | "tags")[] }
  | { operation: "action.add" | "action.remove"; taskId: string | null; itemId: string }
  | { operation: "action.update"; taskId: string | null; itemId: string; fields: ("text" | "done" | "deadline")[] }
  | { operation: "action.reorder" | "starters.replace"; taskId: string }
  | { operation: "starter.used" | "starter.dismissed"; taskId: string; itemId: string };

export type RecordTaskEdit = (actor: TaskEditActor, edit: TaskEdit) => void;

export function requestEditActor(headers: IncomingHttpHeaders): TaskEditActor {
  const client = headers[WEB_CLIENT_HEADER.toLowerCase()];
  const web = client === WEB_CLIENT_HEADER_VALUE || (client === undefined && headers["sec-fetch-site"] === "same-origin");
  return { source: "user", unmarkedApi: !web };
}

export function toolEditActor(invocation: BridgeToolInvocation): TaskEditActor {
  return { source: "agent", sessionId: invocation.sessionId, agentId: invocation.agentId };
}

function editor(ctx: EditContext, actor: TaskEditActor) {
  if (actor.source === "user") return actor.unmarkedApi ? "unknown" : "human";
  if (actor.source === "system") return "system";
  // Delegated agents share their parent's session ID.
  if (!actor.agentId && actor.sessionId && (
    ctx.helmStore?.isHelmSession(actor.sessionId) || ctx.helmThinkerStore?.isRunSession(actor.sessionId)
  )) return "helm";
  return "agent";
}

/** Call only after commit: telemetry opens its own transaction and must not fail the edit. */
export function recordTaskEdit(ctx: EditContext, actor: TaskEditActor, edit: TaskEdit): void {
  try {
    ctx.telemetryStore?.recordSpan({
      name: "task.edit", source: "server", duration: 0, sessionId: actor.sessionId,
      metadata: {
        actor: editor(ctx, actor), operation: edit.operation, taskId: edit.taskId,
        ...("itemId" in edit ? { itemId: edit.itemId } : {}),
        ...("fields" in edit ? { fields: edit.fields } : {}),
      },
    });
  } catch {
    console.warn("[task.edit] Could not record edit telemetry.");
  }
}
