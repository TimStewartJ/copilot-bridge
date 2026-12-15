import { randomInt } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { formatBridgeLink } from "../../shared/bridge-links.js";
import type { CopilotContextTier } from "../../shared/copilot-context.js";
import { isRecord } from "../../shared/is-record.js";
import { normalizeSessionTitle } from "../../shared/session-title-utils.js";
import { drawReviewers, resolveReviewPool, reviewTaskArgs, reviewVendor } from "../../shared/subagent-settings.js";
import { toolFailure } from "../tool-results.js";
import type { AppContext } from "../app-context.js";
import { isCustomContinuationMessage } from "../custom-autopilot.js";
import { isAutopilotContinuationEvent, turnInputKind } from "../event-transform.js";
import { readJsonlLines } from "../jsonl-lines.js";
import { mapWithConcurrency } from "../map-with-concurrency.js";
import { isCanonicalSessionId } from "../outbound-attachments.js";
import { isSdkUserAuthoredMessage } from "../sdk-event-identity.js";
import { SESSION_ARCHIVE_MAX_SESSIONS, sessionArchiveBlocker } from "../session-archive-policy.js";
import { setSessionsArchived } from "../session-archive.js";
import { resolveSessionCreationOptions } from "../session-creation-options.js";
import { parseSlashCommandPrompt } from "../slash-command.js";
import {
  defineSessionBridgeTool,
  registerBridgeToolDefinitions,
  type SessionBridgeToolInvocation,
} from "../agent-tools-mcp/adapter.js";
import type {
  BridgeToolDefinition,
  BridgeToolHandlerResult,
  BridgeToolsMcpServer,
} from "../agent-tools-mcp/server.js";
import { createHelmPinsTool, createReadSessionTool, topicWords } from "../helm/helm-tools.js";

export interface RegisterSessionToolsOptions {
  hiddenTools?: ReadonlySet<string>;
}

export { SESSION_ARCHIVE_MAX_SESSIONS };

interface SessionSetContextArgs {
  taskId: string | null;
  cwd?: string;
}

interface SessionForkToTaskArgs {
  taskId: string | null;
  pinInMultiview?: boolean;
}

interface SessionResetContextArgs {
  nextPrompt: string;
  carryForward?: string;
}

interface SessionOpenTaskChatArgs {
  taskId?: string;
  noTask?: boolean;
  reason?: string;
  note?: string;
  prompt?: string;
  model?: string;
  reasoningEffort?: string;
  contextTier?: CopilotContextTier;
  pinInMultiview?: boolean;
}

interface OpenTaskChatRecord {
  taskId?: string;
  requestText: string;
  sessionId: string;
  taskLinked: boolean;
  status: "prompt_accepted" | "prompt_acceptance_unconfirmed" | "not_sent";
}

interface InFlightOpenTaskChatCall {
  taskId?: string;
  explicitPrompt: string;
  note: string;
  promise: Promise<BridgeToolHandlerResult>;
}

type SessionRenameArgs = { sessionId?: string; title: string };
type SessionSetWorkspaceArgs = { sessionId?: string; cwd?: string; taskId?: string; reset?: boolean };
type SessionArchiveArgs = { sessionIds: string[]; archived?: boolean };

const HANDOFF_EVENT_TAIL_BYTES = 256 * 1024;
const MAX_HANDOFF_USER_MESSAGE_CHARS = 8_000;
const OPEN_TASK_CHAT_TOPIC_WORDS = 12;
const OPEN_TASK_CHAT_CALL_CACHE_LIMIT = 500;

// Only trim: the title normalizer would corrupt an opaque id.
function targetSessionId(args: { sessionId?: string }, invocation: SessionBridgeToolInvocation): string {
  const explicit = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
  return explicit || invocation.sessionId;
}

function extractVerifiedUserMessageText(event: unknown): string | undefined {
  if (
    !isSdkUserAuthoredMessage(event)
    || isCustomContinuationMessage(event)
    || isAutopilotContinuationEvent(event)
  ) {
    return undefined;
  }
  if (!isRecord(event) || !isRecord(event.data)) return undefined;
  const raw = typeof event.data.content === "string"
    ? event.data.content
    : typeof event.data.prompt === "string"
      ? event.data.prompt
      : "";
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_HANDOFF_USER_MESSAGE_CHARS
    ? `${trimmed.slice(0, MAX_HANDOFF_USER_MESSAGE_CHARS)}… (truncated)`
    : trimmed;
}

function isNonHumanAutomationMessage(event: unknown): boolean {
  if (!isRecord(event) || event.type !== "user.message" || !isRecord(event.data)) return false;
  const source = event.data.source;
  return typeof source === "string"
    && source.startsWith("automation-")
    && source !== "automation-recovery"
    && !isCustomContinuationMessage(event);
}

function observeTurnUserEvent(
  event: unknown,
  state: { sawTurnInput: boolean; latestHumanMessage?: string },
): void {
  const verified = extractVerifiedUserMessageText(event);
  if (verified) {
    state.sawTurnInput = true;
    state.latestHumanMessage = verified;
    return;
  }
  if (turnInputKind(event) === "coordination" || isNonHumanAutomationMessage(event)) {
    state.sawTurnInput = true;
    state.latestHumanMessage = undefined;
  }
}

async function readLatestVerifiedUserMessage(
  ctx: AppContext,
  sessionId: string,
): Promise<string | undefined> {
  if (!sessionId || sessionId === "." || sessionId === ".." || sessionId.includes("/") || sessionId.includes("\\")) {
    return undefined;
  }
  const copilotHome = ctx.copilotHome ?? join(homedir(), ".copilot");
  const eventsPath = join(copilotHome, "session-state", sessionId, "events.jsonl");

  let start = 0;
  let tailText = "";
  try {
    const file = await open(eventsPath, "r");
    try {
      const { size } = await file.stat();
      if (size <= 0) return undefined;
      start = Math.max(0, size - HANDOFF_EVENT_TAIL_BYTES);
      const length = size - start;
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await file.read(buffer, 0, length, start);
      tailText = buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }

  const tailLines = tailText.split(/\r?\n/);
  if (start > 0) tailLines.shift();
  const tailState: { sawTurnInput: boolean; latestHumanMessage?: string } = { sawTurnInput: false };
  for (const line of tailLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      observeTurnUserEvent(JSON.parse(trimmed), tailState);
    } catch { /* ignore malformed line */ }
  }
  if (tailState.sawTurnInput || start === 0) return tailState.latestHumanMessage;

  const fullState: { sawTurnInput: boolean; latestHumanMessage?: string } = { sawTurnInput: false };
  try {
    for await (const line of readJsonlLines(eventsPath)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        observeTurnUserEvent(JSON.parse(trimmed), fullState);
      } catch { /* ignore malformed line */ }
    }
  } catch {
    return undefined;
  }
  return fullState.latestHumanMessage;
}

async function suggestTasksForRequest(ctx: AppContext, queryText: string) {
  const query = topicWords(queryText).slice(0, OPEN_TASK_CHAT_TOPIC_WORDS).join(" ");
  if (!ctx.searchIndex || !query) return [];
  const result = await ctx.searchIndex.search({
    q: query,
    scope: "global",
    kind: "task",
    limit: 8,
    offset: 0,
    refreshOnly: true,
    anyWord: true,
  });
  return result.tasks.items
    .map((item) => ctx.taskStore.getTask(item.taskId))
    .filter((task): task is NonNullable<typeof task> => task !== undefined && task.status !== "archived")
    .slice(0, 5);
}

function recordOpenTaskChatCall(
  cache: Map<string, OpenTaskChatRecord>,
  key: string,
  entry: OpenTaskChatRecord,
): void {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > OPEN_TASK_CHAT_CALL_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function sessionContextTools(ctx: AppContext): BridgeToolDefinition[] {
  return [
  defineSessionBridgeTool("session_set_context", {
    description: "Attach or switch this chat to a task (or detach to Overview with taskId: null). "
      + "Updates the task link, workspace, and system prompt. Moving an open Helm chat to a task keeps it pinned. "
      + "Check pinnedInMultiview in the result and use helm_pins to change it after the move.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        taskId: {
          type: ["string", "null"],
          description: "Exact task ID to attach or switch to, or null to detach to Overview.",
        },
        cwd: {
          type: "string",
          description: "Optional explicit workspace directory.",
        },
      },
      required: ["taskId"],
    },
    handler: async (args: SessionSetContextArgs, invocation) => {
      if (invocation.agentId) {
        return toolFailure("Sub-agents cannot change the parent chat's context.");
      }
      const taskId = args.taskId === null ? null : args.taskId.trim();
      if (taskId !== null && !taskId) {
        return toolFailure("taskId must be a valid task ID or null.");
      }
      const cwd = typeof args.cwd === "string" ? args.cwd.trim() : undefined;
      if (args.cwd !== undefined && !cwd) {
        return toolFailure("cwd must be a non-empty directory path.");
      }
      try {
        const result = await ctx.sessionManager.setSessionContext(invocation.sessionId, {
          taskId,
          ...(cwd ? { cwd } : {}),
        });
        return {
          success: true,
          ...result,
          pinnedInMultiview: ctx.helmStore?.listPins().includes(result.sessionId) ?? null,
          openHelm: ctx.helmStore?.get(result.sessionId)?.isOpen === true,
          ...(result.taskId ? { taskLink: formatBridgeLink({ kind: "task", taskId: result.taskId }) } : {}),
          message: result.taskId
            ? `Switched this chat to task "${result.taskTitle ?? result.taskId}".`
            : "Detached this chat from task context.",
        };
      } catch (error) {
        return toolFailure(error instanceof Error ? error.message : String(error));
      }
    },
  }),
  defineSessionBridgeTool("session_fork_to_task", {
    description: "Schedule a fork of this conversation into a task (or an unlinked chat with taskId: null) "
      + "as soon as the current turn settles, keeping this chat separate.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        taskId: {
          type: ["string", "null"],
          description: "Exact task ID for the forked chat, or null for an unlinked chat.",
        },
        pinInMultiview: {
          type: "boolean",
          description: "Pin the forked chat in Multiview. Defaults to true.",
        },
      },
      required: ["taskId"],
    },
    handler: async (args: SessionForkToTaskArgs, invocation) => {
      if (invocation.agentId) {
        return toolFailure("Sub-agents cannot fork the parent chat.");
      }
      const targetTaskId = args.taskId === null ? null : args.taskId.trim();
      if (targetTaskId !== null) {
        if (!targetTaskId) return toolFailure("taskId must be a valid task ID or null.");
        if (!ctx.taskStore.getTask(targetTaskId)) {
          return toolFailure(`Task ${targetTaskId} was not found. Use task_list to find the right task ID.`);
        }
      }
      const pinInMultiview = args.pinInMultiview !== false;
      try {
        ctx.sessionManager.schedulePostTurnFork(invocation.sessionId, {
          targetTaskId,
          pinInMultiview,
        });
        return {
          success: true,
          scheduled: true,
          targetTaskId,
          pinInMultiview,
          ...(targetTaskId ? { taskLink: formatBridgeLink({ kind: "task", taskId: targetTaskId }) } : {}),
          message: "Fork scheduled as soon as this turn finishes.",
        };
      } catch (error) {
        return toolFailure(error instanceof Error ? error.message : String(error));
      }
    },
  }),
  defineSessionBridgeTool("session_reset_context", {
    description: "Clear this chat's active model context window in-place while keeping chat scrollback, "
      + "seeding the fresh window with nextPrompt and optional carryForward reference data.",
    isTerminal: true,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        nextPrompt: {
          type: "string",
          description: "Concise task or instruction for the fresh context window.",
        },
        carryForward: {
          type: "string",
          description: "Optional distilled decisions or state to carry forward into the fresh window.",
        },
      },
      required: ["nextPrompt"],
    },
    handler: async (args: SessionResetContextArgs, invocation) => {
      if (invocation.agentId) {
        return toolFailure("Sub-agents cannot reset the parent chat's context.");
      }
      const nextPrompt = args.nextPrompt.trim();
      if (!nextPrompt) return toolFailure("nextPrompt is required.");
      const carryForward = typeof args.carryForward === "string" && args.carryForward.trim()
        ? args.carryForward.trim()
        : undefined;
      try {
        const result = await ctx.sessionManager.clearActiveSessionContext(invocation.sessionId, {
          nextPrompt,
          ...(carryForward ? { carryForward } : {}),
        });
        return {
          success: true,
          messagesCleared: result.messagesCleared,
        };
      } catch (error) {
        return toolFailure(error instanceof Error ? error.message : String(error));
      }
    },
  }),
  ];
}

export function createHelmOpenTaskChatTool(ctx: AppContext): BridgeToolDefinition {
  const openTaskChatCalls = new Map<string, OpenTaskChatRecord>();
  const inFlightOpenTaskChatCalls = new Map<string, InFlightOpenTaskChatCall>();
  const isInteractiveHelm = (id: string) => ctx.helmStore?.isHelmSession(id) && !ctx.helmThinkerStore?.isRunSession(id);
  const helmOnly = "Open detached chats from an interactive Helm conversation.";

  return defineSessionBridgeTool("session_open_task_chat", {
    description: "Open a separate, persistent Bridge chat pinned in Multiview with no relay loop back to this chat. "
      + "Pass taskId for the target task, or noTask with a reason when no task fits; omitting both returns suggested live tasks without starting a chat. "
      + "For single-task follow-through from this conversation, prefer session_set_context or session_fork_to_task. "
      + "For bounded delegation whose answer belongs in this chat, use the task sub-agent tool.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        taskId: {
          type: "string",
          description: "Exact task ID to open the chat in. Omit (without noTask) to see suggested live tasks first.",
        },
        noTask: {
          type: "boolean",
          description: "True to start outside any task when no existing task fits. Requires reason.",
        },
        reason: {
          type: "string",
          description: "With noTask: why no existing task fits, in a short sentence.",
        },
        note: {
          type: "string",
          description: "Optional concise leads or context from this chat, passed as non-authoritative JSON handoff data.",
        },
        prompt: {
          type: "string",
          description: "Optional explicit task request when launching distinct parallel work.",
        },
        model: {
          type: "string",
          description: "Model ID for the new chat. Omit to use the user's default model.",
        },
        reasoningEffort: {
          type: "string",
          description: "Optional reasoning effort supported by the selected model.",
        },
        contextTier: {
          type: "string",
          enum: ["default", "long_context"],
          description: "Optional context tier supported by the selected model.",
        },
        pinInMultiview: {
          type: "boolean",
          description: "Pin the new chat in Multiview. Defaults to true.",
        },
      },
    },
    handler: async (args: SessionOpenTaskChatArgs, invocation) => {
      if (invocation.agentId) {
        return toolFailure("Sub-agents cannot open detached chats.");
      }
      if (!isInteractiveHelm(invocation.sessionId)) return toolFailure(helmOnly);
      const rawTaskId = args.taskId;
      if (rawTaskId !== undefined && !rawTaskId.trim()) {
        return toolFailure("taskId must not be empty.");
      }
      const taskId = rawTaskId?.trim();
      const noTask = args.noTask === true;
      const reason = typeof args.reason === "string" ? args.reason.trim() : "";
      if (taskId && noTask) return toolFailure("Pass either taskId or noTask, not both.");
      if (noTask && !reason) return toolFailure("noTask needs a reason: say why no existing task fits.");

      const explicitPrompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      const note = typeof args.note === "string" ? args.note.trim() : "";
      if (explicitPrompt && parseSlashCommandPrompt(explicitPrompt)) {
        return toolFailure("session_open_task_chat sends requests, not slash commands.");
      }

      if (!taskId && !noTask) {
        const verifiedUserMessage = await readLatestVerifiedUserMessage(ctx, invocation.sessionId);
        const requestText = explicitPrompt || verifiedUserMessage || note;
        if (!requestText) {
          return toolFailure("Provide prompt or note when no verified user message is available.");
        }
        if (!explicitPrompt && parseSlashCommandPrompt(requestText)) {
          return toolFailure("session_open_task_chat sends requests, not slash commands.");
        }
        const candidates = await suggestTasksForRequest(ctx, requestText);
        return {
          started: false,
          message: candidates.length
            ? "No session was started. Pick the task this work belongs to and call session_open_task_chat again with its taskId, or with noTask and a reason if none fits."
            : "No session was started and no task matched the request. Check task_list or find, then call session_open_task_chat again with a taskId, or with noTask and a reason.",
          candidates: candidates.map((candidate) => ({
            taskId: candidate.id,
            title: candidate.title,
            link: formatBridgeLink({ kind: "task", taskId: candidate.id }),
            ...(candidate.deferred ? { setAside: true } : {}),
          })),
        };
      }

      const task = taskId ? ctx.taskStore.getTask(taskId) : undefined;
      if (taskId && !task) {
        return toolFailure(`Task ${taskId} was not found. Use task_list to find the right task ID.`);
      }

      const callKey = invocation.toolCallId ? `${invocation.sessionId}:${invocation.toolCallId}` : undefined;

      const lookupRecord = (key: string): OpenTaskChatRecord | undefined => (
        openTaskChatCalls.get(key) ?? ctx.sessionMetaStore?.getOpenTaskChatCall?.(key)
      );

      const persistRecord = (key: string, entry: OpenTaskChatRecord): void => {
        recordOpenTaskChatCall(openTaskChatCalls, key, entry);
        try {
          ctx.sessionMetaStore?.upsertOpenTaskChatCall?.(key, entry);
        } catch (error) {
          console.warn(
            "[session-tools] Failed to persist open_task_chat idempotency record:",
            error instanceof Error ? error.message : error,
          );
        }
      };

      const formatExistingRecord = (previous: OpenTaskChatRecord, requestText: string): BridgeToolHandlerResult => {
        const link = formatBridgeLink({ kind: "session", sessionId: previous.sessionId });
        if (
          previous.status === "prompt_accepted"
          && previous.taskId === taskId
          && previous.requestText === requestText
        ) {
          return {
            success: true,
            sessionId: previous.sessionId,
            ref: previous.sessionId.slice(0, 8),
            link,
            markdown: `[Open the new chat](${link})`,
            ...(task ? { taskId: task.id, task: task.title, taskLinked: previous.taskLinked } : { noTask: reason }),
            delivery: "accepted",
            status: "prompt_accepted",
            message: "This request already has a chat. Do not send it again.",
          };
        }
        return {
          ...toolFailure("Check the existing chat before sending more work.", {
            detail: `Chat created: ${previous.sessionId}\nLink: [Open the created chat](${link})`,
          }),
          sessionId: previous.sessionId,
          link,
          ...(taskId ? { taskId, taskLinked: previous.taskLinked } : {}),
          status: previous.status,
        };
      };

      // Reserve callKey synchronously before awaiting so concurrent identical calls share one chat.
      const existingInFlight = callKey ? inFlightOpenTaskChatCalls.get(callKey) : undefined;
      if (existingInFlight) {
        const settled = await existingInFlight.promise;
        const verifiedUserMessage = await readLatestVerifiedUserMessage(ctx, invocation.sessionId);
        const requestText = explicitPrompt || verifiedUserMessage || note;
        const persisted = callKey ? lookupRecord(callKey) : undefined;
        if (persisted) return formatExistingRecord(persisted, requestText);
        if (
          existingInFlight.taskId === taskId
          && existingInFlight.explicitPrompt === explicitPrompt
          && existingInFlight.note === note
        ) {
          return settled;
        }
      }

      const execute = async (): Promise<BridgeToolHandlerResult> => {
        const verifiedUserMessage = await readLatestVerifiedUserMessage(ctx, invocation.sessionId);
        const requestText = explicitPrompt || verifiedUserMessage || note;
        if (!requestText) {
          return toolFailure("Provide prompt or note when no verified user message is available.");
        }
        if (!explicitPrompt && parseSlashCommandPrompt(requestText)) {
          return toolFailure("session_open_task_chat sends requests, not slash commands.");
        }

        const previous = callKey ? lookupRecord(callKey) : undefined;
        if (previous) return formatExistingRecord(previous, requestText);

        let sessionId: string | undefined;
        let taskLinked = false;
        let sending = false;
        try {
          invocation.signal?.throwIfAborted();
          const creation = await resolveSessionCreationOptions(ctx, {
            model: args.model,
            reasoningEffort: args.reasoningEffort,
            contextTier: args.contextTier,
          });
          if (creation.error) return toolFailure(creation.error);
          invocation.signal?.throwIfAborted();

          const options = {
            ...creation.options,
            onCreateStarting: () => {
              // Attaching to a task can end Helm ownership while creation waits for capacity.
              if (!isInteractiveHelm(invocation.sessionId)) throw new Error(helmOnly);
            },
          };
          const result = task
            ? await ctx.sessionManager.createTaskSession(
              task.id, task.title, task.workItems, task.notes, task.cwd, undefined, options,
            )
            : await ctx.sessionManager.createSession(options);
          sessionId = result.sessionId;
          if (callKey) {
            persistRecord(callKey, {
              taskId,
              requestText,
              sessionId,
              taskLinked: false,
              status: "not_sent",
            });
          }

          if (task) {
            ctx.taskStore.linkSession(task.id, sessionId);
            taskLinked = true;
            if (callKey) {
              persistRecord(callKey, {
                taskId,
                requestText,
                sessionId,
                taskLinked: true,
                status: "not_sent",
              });
            }
          }

          const pinInMultiview = args.pinInMultiview !== false;
          if (pinInMultiview && ctx.helmStore) {
            if (ctx.helmStore.setPin(sessionId, "pinned") === "changed") {
              ctx.helm?.notifyPresentationChanged(sessionId);
            }
          }

          invocation.signal?.throwIfAborted();

          // Escape "<" inside JSON so handoff data cannot close the tag or forge prompt markup.
          const handoffData = JSON.stringify({
            sourceSessionId: invocation.sessionId,
            ...(verifiedUserMessage ? { userRequest: verifiedUserMessage } : {}),
            ...(note ? { note } : {}),
          }).replaceAll("<", "\\u003c");
          const sendPrompt = `${requestText}\n\n<handoff_note>\n${handoffData}\n</handoff_note>`;
          const displayPrompt = requestText;

          sending = true;
          await ctx.sessionManager.startWorkAndWaitForDelivery(
            sessionId,
            sendPrompt,
            undefined,
            { promptSource: "automation-handoff", displayPrompt },
          );

          if (ctx.helm?.isHelmSession(invocation.sessionId)) {
            ctx.helm.watchSession(invocation.sessionId, sessionId);
          }

          if (callKey) {
            persistRecord(callKey, {
              taskId,
              requestText,
              sessionId,
              taskLinked,
              status: "prompt_accepted",
            });
          }

          const link = formatBridgeLink({ kind: "session", sessionId });
          return {
            success: true,
            sessionId,
            ref: sessionId.slice(0, 8),
            link,
            markdown: `[Open the new chat](${link})`,
            ...(task ? { taskId: task.id, task: task.title, taskLinked } : { noTask: reason }),
            pinnedInMultiview: pinInMultiview,
            status: "prompt_accepted",
            message: "The first prompt was accepted. Work continues independently in the new chat.",
          };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!sessionId) return toolFailure(message);
          const status = sending ? "prompt_acceptance_unconfirmed" : "not_sent";
          if (callKey) {
            persistRecord(callKey, {
              taskId,
              requestText,
              sessionId,
              taskLinked,
              status,
            });
          }
          const link = formatBridgeLink({ kind: "session", sessionId });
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
      };

      if (!callKey) return execute();
      const promise = execute();
      const entry: InFlightOpenTaskChatCall = { taskId, explicitPrompt, note, promise };
      inFlightOpenTaskChatCalls.set(callKey, entry);
      try {
        return await promise;
      } finally {
        if (inFlightOpenTaskChatCalls.get(callKey) === entry) {
          inFlightOpenTaskChatCalls.delete(callKey);
        }
      }
    },
  });
}

export function createSessionToolDefinitions(ctx: AppContext): BridgeToolDefinition[] {
  return [
  ...sessionContextTools(ctx),
  createHelmPinsTool(ctx),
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
  defineSessionBridgeTool("draw_reviewers", {
    description: "Draw Best models at random for a panel or a second opinion on another author's work. "
      + "Call once per review; pass each reviewer's task fields exactly to a fresh task. "
      + "For one opinion on your own work use rubber-duck without overrides if offered. "
      + "Vendor is the catalog's label or null if unknown, not proof of independence.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["count"],
      properties: {
        count: { type: "integer", minimum: 1, maximum: 4 },
        authorModels: {
          type: "array", minItems: 1, items: { type: "string", minLength: 1 },
          description: "All actual authors' observed model IDs, replacing the caller's model. Omit only for your own work; never guess.",
        },
      },
    },
    handler: async ({ count, authorModels }: { count: number; authorModels?: string[] }, { sessionId, agentId }) => {
      const unavailable = (note: string) => ({ reviewers: [], shortfall: count, note });
      const comparison = ctx.modelComparisons?.view(sessionId);
      if (comparison && !comparison.revealed) return unavailable("Comparison models are hidden.");
      if (!authorModels) {
        const author = agentId
          ? (await ctx.sessionManager.readMessagesFromDisk(sessionId, { limit: 1 })).agents.find((a) => a.agentId === agentId)?.model
          : (await ctx.sessionManager.getSessionModelState(sessionId)).model;
        if (!author) return unavailable("The caller's model is unknown.");
        authorModels = [author];
      }
      const authors = [...new Set(authorModels.map((id) => id.trim()))];
      const models = await ctx.sessionManager.listModels();
      if (!models.length) return unavailable("The model catalog is empty.");
      const pool = resolveReviewPool(models, ctx.settingsStore.getSettings().bestModels);
      const picks = drawReviewers(pool, authors, count, randomInt);
      if (!picks.length) return unavailable("No eligible reviewers, or an author model is unknown or dynamically routed.");
      return {
        authors: authors.map((model) => ({ model, vendor: reviewVendor(pool, model) ?? null })),
        reviewers: picks.map((pick) => ({ task: reviewTaskArgs(pick), vendor: pick.vendor ?? null })),
        shortfall: count - picks.length,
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
