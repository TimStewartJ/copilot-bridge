import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { formatBridgeLink } from "../../shared/bridge-links.js";
import type { CopilotContextTier } from "../../shared/copilot-context.js";
import { normalizeSessionTitle } from "../../shared/session-title-utils.js";
import { toolFailure } from "../tool-results.js";
import type { AppContext } from "../app-context.js";
import { PeerRejectedError } from "../agent-backend/types.js";
import { mapWithConcurrency } from "../map-with-concurrency.js";
import { isCanonicalSessionId } from "../outbound-attachments.js";
import { SESSION_ARCHIVE_MAX_SESSIONS, sessionArchiveBlocker } from "../session-archive-policy.js";
import { setSessionsArchived } from "../session-archive.js";
import { resolveSessionCreationOptions } from "../session-creation-options.js";
import { sendChatMessage } from "../chat-message-delivery.js";
import { directPeerId, encodePeerMessage, peerCallId, peerDelivery } from "../peer-message.js";
import { parseSlashCommandPrompt } from "../slash-command.js";
import {
  defineSessionBridgeTool,
  registerBridgeToolDefinitions,
  type SessionBridgeToolInvocation,
} from "../agent-tools-mcp/adapter.js";
import type { BridgeToolDefinition, BridgeToolsMcpServer } from "../agent-tools-mcp/server.js";
import { createReadSessionTool } from "../helm/helm-tools.js";
import type { ArmResult } from "../session-watch-service.js";

export interface RegisterSessionToolsOptions {
  hiddenTools?: ReadonlySet<string>;
}

export { SESSION_ARCHIVE_MAX_SESSIONS };

interface SessionStartArgs {
  prompt: string;
  worker?: string;
  watch?: boolean;
  taskId?: string;
  model?: string;
  reasoningEffort?: string;
  contextTier?: CopilotContextTier;
}

type SessionSendArgs = { sessionId: string; message: string; kind?: "request" | "update" | "result"; watch?: boolean };
type SessionWatchArgs = { sessionId: string; stop?: boolean };

/** What a dispatch tells the agent about the watch it opened, or why it could not. */
function watchFields(arm: ArmResult | undefined): Record<string, unknown> {
  if (!arm) return { watching: false };
  if (!arm.ok) return { watching: false, watchRefused: arm.message };
  return { watching: true, watchId: arm.watch.id };
}

type SessionRenameArgs = { sessionId?: string; title: string };
type SessionSetWorkspaceArgs = { sessionId?: string; cwd?: string; taskId?: string; reset?: boolean };
type SessionArchiveArgs = { sessionIds: string[]; archived?: boolean };

/** A chat's title as the user sees it, or undefined when it cannot be read. */
export async function chatTitle(ctx: AppContext, sessionId: string): Promise<string | undefined> {
  const override = ctx.sessionTitles?.getTitle(sessionId);
  if (override) return override;
  try {
    const [session] = await ctx.sessionManager.readSessionsFromDisk([sessionId], { includeArchived: true });
    return typeof session?.summary === "string" && session.summary.trim() ? session.summary.trim() : undefined;
  } catch {
    return undefined;
  }
}
// Only trim: the title normalizer would corrupt an opaque id.
function targetSessionId(args: { sessionId?: string }, invocation: SessionBridgeToolInvocation): string {
  const explicit = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
  return explicit || invocation.sessionId;
}

export function createSessionToolDefinitions(ctx: AppContext): BridgeToolDefinition[] {
  return [
  defineSessionBridgeTool("session_start", {
    description: "Start a separate, persistent Bridge chat and send its first prompt. "
      + "Use when the user wants work in its own conversation that they can open and continue later. "
      + "For bounded delegation whose answer belongs in this conversation, use the task sub-agent tool instead. "
      + "The new chat does not copy this conversation's history; write a self-contained prompt. "
      + "Returns after the first prompt is accepted, not after the work finishes. "
      + "Bridge watches it: when its work is done (no agent, command, job or queued message left to wake it), its final reply arrives here as a new message, "
      + "like a background sub-agent's result, and a question it asks the user is reported too. Pass watch: false for a chat that should work on its own. "
      + "Include the returned Markdown link in your reply so the user can open the new chat.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        prompt: { type: "string", description: "First message for the new chat, including all context and instructions it needs." },
        watch: { type: "boolean", description: "Send its result back here when it finishes. Default true." },
        worker: { type: "string", description: "Only when asked to run remotely: Annex device name, ID or auto for any ready worker. Copilot and shell run on the worker. Task context follows, but not the parent folder. Watch notifies you to read_session." },
        taskId: { type: "string", description: "Exact task ID from task_list or task context. Links the new chat before its first prompt, with that task's instructions and workspace. Omit for an unlinked chat using the default workspace; the current task is not inherited." },
        model: { type: "string", description: "Model ID for the new chat. Omit to use the user's default model, not this chat's model." },
        reasoningEffort: { type: "string", description: "Optional reasoning effort supported by the selected model. Omit to use the configured default." },
        contextTier: { type: "string", enum: ["default", "long_context"], description: "Optional context tier supported by the selected model. Omit to use the configured default." },
      },
      required: ["prompt"],
    },
    handler: async (args: SessionStartArgs, invocation) => {
      const prompt = args.prompt.trim();
      if (!prompt) return toolFailure("prompt is required");
      if (parseSlashCommandPrompt(prompt)) return toolFailure("session_start sends requests, not slash commands");
      const taskId = args.taskId?.trim();
      if (args.taskId !== undefined && !taskId) return toolFailure("taskId must not be empty");
      if (taskId && !ctx.taskStore.getTask(taskId)) {
        return toolFailure(`Task ${taskId} was not found. Use task_list to find the right task ID.`);
      }

      let sessionId: string | undefined;
      let taskLinked = false;
      let sending = false;
      let arm: ArmResult | undefined;
      try {
        invocation.signal?.throwIfAborted();
        const peer = peerDelivery({ kind: "agent", sessionId: invocation.sessionId,
          agentId: invocation.agentId, name: await chatTitle(ctx, invocation.sessionId) }, "request",
          peerCallId(invocation.sessionId, "session_start", invocation.toolCallId));
        const previous = ctx.deferredPromptStore?.get(directPeerId(peer.deliveryId));
        if (previous) {
          sessionId = previous.sessionId;
          if (previous.prompt !== prompt || previous.status === "failed" || previous.status === "cancelled") {
            throw new Error("Check the existing chat before sending more work.");
          }
          const link = formatBridgeLink({ kind: "session", sessionId });
          return { success: true, sessionId, link, markdown: `[Open the new chat](${link})`,
            delivery: previous.status === "completed" ? "accepted" : "queued",
            watching: !!ctx.sessionWatches?.isWatching(invocation.sessionId, sessionId),
            message: "This request already has a chat. Do not send it again." };
        }
        encodePeerMessage(peer, prompt);
        const creation = await resolveSessionCreationOptions(ctx, args);
        if (creation.error) return toolFailure(creation.error);
        const task = taskId ? ctx.taskStore.getTask(taskId) : undefined;
        if (taskId && !task) return toolFailure(`Task ${taskId} was not found.`);
        invocation.signal?.throwIfAborted();
        const options = creation.options?.worker
          ? { ...creation.options, workerRequestId: peer.deliveryId } : creation.options;
        const result = task
          ? await ctx.sessionManager.createTaskSession(
            task.id, task.title, task.workItems, task.notes, task.cwd, undefined, options,
          )
          : await ctx.sessionManager.createSession(options);
        sessionId = result.sessionId;
        if (taskId) {
          ctx.taskStore.linkSession(taskId, sessionId);
          taskLinked = true;
        }
        invocation.signal?.throwIfAborted();
        if (args.watch !== false && ctx.sessionWatches) {
          arm = ctx.sessionWatches.arm(invocation.sessionId, sessionId, "session_start", { peerId: peer.deliveryId });
        }
        sending = true;
        await ctx.sessionManager.startWorkAndWaitForDelivery(sessionId, prompt, undefined, { peer });
        if (arm) ctx.sessionWatches?.finishPeer(arm, true);
        const link = formatBridgeLink({ kind: "session", sessionId });
        const watching = arm?.ok === true;
        return {
          success: true,
          sessionId,
          link,
          markdown: `[Open the new chat](${link})`,
          ...(taskId ? { taskId, taskLinked } : {}),
          status: "prompt_accepted",
          peerId: peer.deliveryId,
          ...watchFields(arm),
          message: watching
            ? "The first prompt was accepted. Its result will arrive here as a new message when it finishes; to wait for it now, call read_session with wait: true. Do not poll."
            : "The first prompt was accepted. Work continues in the new chat; results and questions stay there, with no completion report back to this chat.",
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (arm) ctx.sessionWatches?.finishPeer(arm, false);
        if (!sessionId) return toolFailure(message);
        const link = formatBridgeLink({ kind: "session", sessionId });
        const status = sending ? "prompt_acceptance_unconfirmed" : "not_sent";
        return {
          ...toolFailure(message, {
            detail: `Chat created: ${sessionId}\nLink: [Open the created chat](${link})\n`
              + (taskId ? `Task linked: ${taskLinked}.\n` : "")
              + (sending ? "First prompt acceptance was not confirmed." : "The first prompt was not sent.")
              + " Inspect this chat before retrying; do not create another chat for the same work.",
          }),
          sessionId,
          link,
          ...(taskId ? { taskId, taskLinked } : {}),
          status,
        };
      }
    },
  }),
  defineSessionBridgeTool("session_send", {
    description: "Send a message to an existing persistent Bridge chat, not a sub-agent. "
      + "Use write_agent for follow-ups to helper agents. Pass the exact target chat ID and a self-contained message; this chat's history is not copied. "
      + "A chat reserved for a team run refuses new messages; read_session without waiting to check progress. "
      + "The target keeps its own task, workspace and model. Sending restores an archived chat. "
      + "An idle chat starts a new turn; an active turn is steered. If Bridge cannot dispatch yet, the message may be saved for later and reported as queued, not delivered. "
      + "If the target is waiting on a question or form, the question is set aside unanswered and the target is told this chat sent the message, not the user; it asks again later if still needed. "
      + "With watch, Bridge sends the target's final reply here as a new message once that work is done, like a background sub-agent's result; "
      + "watch defaults to true when this chat sent that chat work before (session_start or an earlier watched send), otherwise false. "
      + "Returns delivery status, not the answer. Include the returned Markdown link in your reply.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        sessionId: { type: "string", description: "Exact ID of an existing Bridge chat, from session_start or a known chat link. Not a sub-agent ID or the current chat." },
        message: { type: "string", description: "Self-contained peer message (16 KiB including header). No slash commands. Never the user's answer or approval." },
        kind: { type: "string", enum: ["request", "update", "result"], description: "Request work (default), share progress, or return a result. Only requests inherit an earlier watch." },
        watch: { type: "boolean", description: "Send the target's result back here when this work is done. Defaults to true only for a chat this chat already sent work to." },
      },
      required: ["sessionId", "message"],
    },
    handler: async (args: SessionSendArgs, invocation) => {
      const sessionId = args.sessionId.trim();
      const message = args.message.trim();
      if (!isCanonicalSessionId(sessionId)) return toolFailure("sessionId must be an exact, canonical Bridge chat ID");
      if (sessionId === invocation.sessionId) return toolFailure("Use this conversation directly; session_send targets a different chat");
      if (!message) return toolFailure("message is required");
      if (parseSlashCommandPrompt(message)) return toolFailure("session_send sends normal messages, not slash commands");
      const link = formatBridgeLink({ kind: "session", sessionId });
      let attempting = false;
      let arm: ArmResult | undefined;
      try {
        invocation.signal?.throwIfAborted();
        if (await ctx.sessionManager.getSessionCreationState(sessionId) === "absent") {
          return toolFailure(`Chat ${sessionId} was not found`);
        }
        invocation.signal?.throwIfAborted();
        const waiting = ctx.sessionManager.getPendingUserInputCount(sessionId) > 0;
        const senderName = await chatTitle(ctx, invocation.sessionId);
        const peer = peerDelivery({ kind: "agent", sessionId: invocation.sessionId, agentId: invocation.agentId,
          name: senderName }, args.kind ?? "request",
          peerCallId(invocation.sessionId, "session_send", invocation.toolCallId));
        encodePeerMessage(peer, message);
        const watches = ctx.sessionWatches;
        const repeated = ctx.deferredPromptStore?.get(directPeerId(peer.deliveryId));
        if (!repeated && watches && (args.watch ?? (peer.kind === "request" && watches.hasDelegated(invocation.sessionId, sessionId)))) {
          arm = watches.arm(invocation.sessionId, sessionId, "session_send", { peerId: peer.deliveryId });
        }
        attempting = true;
        const result = await sendChatMessage(ctx, sessionId, message, {
          waitForDelivery: true,
          queue: "before_send",
          signal: invocation.signal,
          peer,
        });
        if (arm) ctx.sessionWatches?.finishPeer(arm, result.delivery !== "command" && result.delivery !== "stopped");
        const watching = repeated ? !!watches?.isWatching(invocation.sessionId, sessionId)
          : arm?.ok === true && result.delivery !== "command" && result.delivery !== "stopped";
        const stillWaiting = result.delivery === "steered" && ctx.sessionManager.getPendingUserInputCount(sessionId) > 0;
        return {
          success: true,
          sessionId,
          link,
          markdown: `[Open the target chat](${link})`,
          ...result,
          ...(stillWaiting ? { delivery: "queued_behind_question" } : {}),
          ...(waiting && !stillWaiting && result.delivery === "steered" ? { setAsideQuestion: true } : {}),
          ...(repeated ? { watching } : watchFields(watching || arm?.ok === false ? arm : undefined)),
          peerId: peer.deliveryId,
          message: [
            result.delivery === "queued"
              ? "The message is saved for later, not yet delivered. Do not resend it."
              : stillWaiting
                ? "The target is still waiting on a prompt only the user can answer, so it will see this message after that. Do not resend it."
                : "Accepted for delivery. Bridge keeps the message until the target records it. Do not resend it.",
            watching
              ? "Its result will arrive here as a new message when this work is done; to wait for it now, call read_session with wait: true. Do not poll."
              : "Results and questions stay in the target chat; no answer is forwarded here.",
          ].join(" "),
        };
      } catch (error) {
        if (arm) ctx.sessionWatches?.finishPeer(arm, false);
        return toolFailure(error instanceof Error ? error.message : String(error), {
          detail: `Target: [Open the target chat](${link}). `
            + (attempting && !(error instanceof PeerRejectedError) ? "Message acceptance was not confirmed. Inspect the target before retrying to avoid duplicate work."
              : "The message was not sent."),
        });
      }
    },
  }),
  defineSessionBridgeTool("session_watch", {
    description: "Watch another persistent Bridge chat without sending it anything: when its current or next run's work is done, "
      + "its final reply arrives here as a new message (a question it asks the user is reported too). "
      + "Use for a chat the user or another chat started. stop: true stops watching it. "
      + "session_start and watched session_send already watch; read_session with wait: true waits for the result in this turn.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        sessionId: { type: "string", description: "Exact ID of the Bridge chat to watch. Not this chat." },
        stop: { type: "boolean", description: "True to stop watching it; no result is sent." },
      },
      required: ["sessionId"],
    },
    handler: async (args: SessionWatchArgs, invocation) => {
      const sessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
      if (!isCanonicalSessionId(sessionId)) return toolFailure("sessionId must be an exact, canonical Bridge chat ID");
      const watches = ctx.sessionWatches;
      if (!watches) return toolFailure("Watching chats is not available until the Bridge has finished starting.");
      const link = formatBridgeLink({ kind: "session", sessionId });
      if (args.stop === true) {
        const stopped = watches.stop(invocation.sessionId, sessionId);
        return { success: true, sessionId, link, watching: false, message: stopped ? "Stopped watching it." : "This chat was not watching it." };
      }
      if (await ctx.sessionManager.getSessionCreationState(sessionId) === "absent") return toolFailure(`Chat ${sessionId} was not found`);
      const running = ctx.sessionManager.isSessionBusy(sessionId);
      const arm = watches.arm(invocation.sessionId, sessionId, "session_watch", { acceptedNow: running, passive: true });
      if (!arm.ok) return toolFailure(arm.message);
      return {
        success: true,
        sessionId,
        link,
        markdown: `[Open the watched chat](${link})`,
        ...watchFields(arm),
        running,
        message: running
          ? "Watching it. Its result will arrive here as a new message when its work is done. Do not poll."
          : "Watching it. It is idle now, so its result arrives here after its next run finishes.",
      };
    },
  }),
  defineSessionBridgeTool("session_rename", {
    description: "Rename a chat session. Use this to give a session a more descriptive title.",
    parameters: { type: "object", properties: { sessionId: { type: "string", description: "The session ID to rename. Defaults to the current session." }, title: { type: "string", description: "The new title (3-6 words recommended)" } }, required: ["title"] },
    handler: async (args: SessionRenameArgs, invocation) => {
      const sessionId = targetSessionId(args, invocation);
      const title = normalizeSessionTitle(args.title);

      if (!title) return toolFailure("Title is required");
      if (title.length > 80) return toolFailure("Title is too long");

      try {
        await ctx.sessionManager.setSessionName(sessionId, title);
      } catch (error) {
        return toolFailure(error instanceof Error ? error.message : String(error));
      }
      return { success: true, sessionId, message: `Session renamed to "${title}"` };
    },
  }),
  defineSessionBridgeTool("session_set_workspace", {
    description: "Switch the current session's workspace for future turns. Set an explicit cwd or reset back to the linked task's current default workspace snapshot.",
    parameters: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "The session ID to update. Defaults to the current session." },
        cwd: { type: "string", description: "Explicit working directory to use for future turns." },
        taskId: { type: "string", description: "When resetting, choose which linked task's current default workspace to copy into the session." },
        reset: { type: "boolean", description: "When true, copy the linked task's current default working directory into this session's pinned workspace." },
      },
    },
    handler: async (args: SessionSetWorkspaceArgs, invocation) => {
      const sessionId = targetSessionId(args, invocation);

      const hasCwd = typeof args.cwd === "string";
      const cwd = typeof args.cwd === "string" ? args.cwd.trim() : undefined;
      const hasTaskId = typeof args.taskId === "string";
      const taskId = typeof args.taskId === "string" ? args.taskId.trim() : undefined;
      const reset = args.reset === true;

      if (reset === hasCwd) {
        return toolFailure("Provide exactly one of: cwd, reset");
      }
      if (hasCwd && !cwd) {
        return toolFailure("cwd is required");
      }
      if (hasTaskId && !taskId) {
        return toolFailure("taskId is required");
      }
      if (taskId && !reset) {
        return toolFailure("taskId can only be used with reset");
      }

      try {
        const allowDuringActiveTurn = invocation.sessionId === sessionId;
        const result = reset
          ? ctx.sessionManager.resetSessionWorkspace(sessionId, { allowDuringActiveTurn, taskId })
          : ctx.sessionManager.setSessionWorkspace(sessionId, cwd!, { allowDuringActiveTurn });
        return {
          success: true,
          sessionId,
          cwd: result.cwd,
          source: result.source,
          message: result.message,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // agent-text-audit: error (the Bridge's own error message)
        if (message === "Cannot switch workspace for a busy session") {
          return {
            ...toolFailure(message, {
              detail: "Workspace changes only take effect when the session is idle.",
            }),
            blocked: true,
          };
        }
        return toolFailure(message);
      }
    },
  }),
  defineSessionBridgeTool("session_archive", {
    description: "Archive chat sessions to tidy the lists, or restore archived ones. Pass every session in one call. "
      + "A chat that is running, waiting on the user, or has deferred work or a result pending is left as it is and reported. "
      + "Archiving hides a chat and deletes nothing.",
    parameters: {
      type: "object",
      properties: {
        sessionIds: {
          type: "array",
          items: { type: "string" },
          description: `IDs of the sessions to archive or restore, at most ${SESSION_ARCHIVE_MAX_SESSIONS} per call.`,
        },
        archived: { type: "boolean", description: "True archives (default); false restores." },
      },
      required: ["sessionIds"],
    },
    handler: async (args: SessionArchiveArgs) => {
      if (!Array.isArray(args.sessionIds)) return toolFailure("sessionIds must be an array of session IDs");
      const archived = args.archived !== false;
      const sessionIds = [...new Set<string>(
        args.sessionIds
          .filter((sessionId: unknown): sessionId is string => typeof sessionId === "string")
          .map((sessionId: string) => sessionId.trim())
          .filter(Boolean),
      )];
      if (sessionIds.length === 0) return toolFailure("sessionIds is empty");
      if (sessionIds.length > SESSION_ARCHIVE_MAX_SESSIONS) {
        return toolFailure(`At most ${SESSION_ARCHIVE_MAX_SESSIONS} sessions per call`);
      }

      // Writing the flag for an unknown id would leave a row for a session that does not exist.
      const sessionStateDir = join(ctx.copilotHome ?? join(homedir(), ".copilot"), "session-state");
      const exists = await mapWithConcurrency(sessionIds, 32, async (sessionId) =>
        isCanonicalSessionId(sessionId)
        && await stat(join(sessionStateDir, sessionId)).then((stats) => stats.isDirectory(), () => false));

      // No await from here to the write, so no chat can start a run between check and change.
      const skipped: Array<{ sessionId: string; reason: string }> = [];
      const targets: string[] = [];
      let alreadyInState = 0;
      sessionIds.forEach((sessionId, index) => {
        if (!exists[index]) {
          skipped.push({ sessionId, reason: "not found" });
        } else if (ctx.sessionMetaStore.isArchived(sessionId) === archived) {
          alreadyInState += 1;
        } else {
          const reason = archived && sessionArchiveBlocker(ctx, sessionId);
          if (reason) skipped.push({ sessionId, reason });
          else targets.push(sessionId);
        }
      });
      const result = setSessionsArchived(ctx, targets, archived);
      for (const [sessionId, error] of Object.entries(result.errors)) skipped.push({ sessionId, reason: error });

      const verb = archived ? "Archived" : "Restored";
      return {
        success: true,
        archived,
        changed: result.sessionIds.length,
        alreadyInState,
        skipped,
        message: `${verb} ${result.sessionIds.length} of ${sessionIds.length} session(s)`
          + (alreadyInState > 0 ? `; ${alreadyInState} already ${archived ? "archived" : "active"}` : "")
          + (skipped.length > 0 ? `; ${skipped.length} skipped` : ""),
      };
    },
  }),
  createReadSessionTool(ctx, { getFacade: () => ctx.sessionFacade, defaultToCaller: true }),
  ];
}

export function registerSessionTools(
  server: BridgeToolsMcpServer,
  ctx: AppContext,
  options: RegisterSessionToolsOptions = {},
): void {
  const definitions = createSessionToolDefinitions(ctx)
    .filter((tool) => !options.hiddenTools?.has(tool.name));
  registerBridgeToolDefinitions(server, definitions);
}
