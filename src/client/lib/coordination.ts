import type { ChatCoordinationEntry, ChatToolEntry, ToolCall } from "../api";
import { parseBridgeLink } from "../../shared/bridge-links.js";
import { PEER_KINDS, type CoordinationKind } from "../../shared/coordination.js";
import { isRecord } from "../../shared/is-record.js";
import { getToolCallStatus } from "./tool-call-status";

export type CoordinationEntry = ChatCoordinationEntry | ChatToolEntry;

export function coordinationKey(entry: CoordinationEntry): string {
  return entry.type === "tool" ? `call:${entry.toolCall.toolCallId}` : `event:${entry.sourceEventId ?? entry.id}`;
}

const TYPED_LABELS: Record<CoordinationKind, string> = {
  request: "Request", update: "Update", result: "Result", question: "Question",
};

export interface CoordinationRow {
  label: string;
  direction: "from" | "to" | "watch" | "self";
  name?: string;
  sessionId?: string;
  content: string;
  question: boolean;
  status?: string;
  failed?: boolean;
}

const NATIVE_CALLS = new Set([
  "session_send", "session_start", "session_watch", "read_session", "send_to_session", "start_session",
  "session_open_task_chat", "session_set_context", "session_fork_to_task", "session_reset_context",
  "write_agent", "read_agent",
]);

function toolName(call: ToolCall): string {
  // agent-text-audit: format (MCP server prefix on Bridge tool names)
  return call.name.trim().toLowerCase().replace(/^bridge-tools-(?:session-)?/, "");
}

export function isCoordinationCall(call: ToolCall): boolean {
  return !call.isSubAgent && NATIVE_CALLS.has(toolName(call));
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value === "string" && value.trimStart().startsWith("{")) {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return isRecord(value) ? value : {};
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function readQuestions(result: Record<string, unknown>): string {
  const questions = asList(result.waitingForAnswer).map((item) => {
    if (!isRecord(item)) return undefined;
    const choices = asList(item.choices).map(text).filter(Boolean).join(" · ");
    return [text(item.question), choices].filter(Boolean).join("\n");
  });
  return [...questions, ...asList(result.waitingForForm).map(text)].filter(Boolean).join("\n\n");
}

function linkSession(value: unknown): string | undefined {
  const target = parseBridgeLink(text(value));
  return target?.kind === "session" ? target.sessionId : undefined;
}

function delivery(call: ToolCall, result: Record<string, unknown>, runActive: boolean) {
  if (result.status === "prompt_acceptance_unconfirmed" || result.waited === "delivery_unconfirmed") {
    return { status: "Delivery unconfirmed", failed: true };
  }
  if (result.started === false) return { status: "Not started", failed: true };
  const status = getToolCallStatus(call);
  if (status === "failed" || result.success === false || result.status === "not_sent") return { status: "Failed", failed: true };
  if (status === "running") return { status: runActive ? "In progress" : "Unfinished" };
  if (result.delivery === "queued_behind_question") return { status: "Queued behind question" };
  if (result.delivery === "queued") return { status: "Queued" };
  if (result.setAsideQuestion === true) return { status: "Question set aside" };
  if (result.waited === "still_running") return { status: "Still working" };
  if (result.watchRefused) return { status: "Watch declined" };
  if (result.watching === true) return { status: "Watch requested" };
  if (result.scheduled === true) return { status: "Scheduled" };
  if (result.delivery === "accepted" || result.delivery === "steered" || result.status === "prompt_accepted") {
    return { status: "Accepted" };
  }
  return {};
}

/** A tool's delivery receipt isn't the recipient's reply. Keep both distinct. */
export function describeCoordination(
  entry: CoordinationEntry,
  agentName: (id: string) => string | undefined,
  runActive: boolean,
): CoordinationRow {
  if (entry.type === "coordination") {
    const { kind, sender } = entry.coordination;
    const name = sender.name?.trim() || (!sender.sessionId && sender.agentId ? agentName(sender.agentId) ?? sender.agentId : undefined);
    return {
      label: TYPED_LABELS[kind], direction: "from", sessionId: sender.sessionId,
      name: sender.kind === "automation" ? (name ? `Automation · ${name}` : "Automation")
        : name || (sender.kind === "helm" ? "Helm" : undefined),
      content: entry.content, question: kind === "question",
    };
  }
  const call = entry.toolCall;
  const tool = toolName(call);
  const args = record(call.args);
  if (tool === "write_agent" || tool === "read_agent") {
    const ids = [args.agent_id, ...asList(args.agent_ids)].filter((id): id is string => typeof id === "string");
    const name = ids.map((id) => agentName(id) ?? id).join(", ") || text(args.scope) || "Subagent";
    return tool === "write_agent"
      ? { label: "Message", direction: "to", name, content: text(args.message) ?? "", question: false, ...delivery(call, {}, runActive) }
      : { label: "Read", direction: "from", name, content: call.result ?? call.progressText ?? "", question: false, ...delivery(call, {}, runActive) };
  }
  const result = record(call.result);
  const sessionId = text(result.sessionId) ?? linkSession(result.link) ?? text(args.sessionId) ?? linkSession(args.session);
  const name = text(result.title) ?? text(result.session) ?? text(args.title)
    ?? (!sessionId ? text(args.session) ?? text(args.task) : undefined);
  const peer = { name, sessionId, ...delivery(call, result, runActive) };
  if (tool === "read_session") {
    if (result.waited === "delivery_unconfirmed" || result.waited === "finished" || result.waited === "deleted") {
      return { ...peer, label: "Result", direction: "from", question: false,
        content: text(result.finalReply) ?? (result.waited === "finished" ? "No reply to this request." : text(result.waitNote) ?? "") };
    }
    const questions = readQuestions(result);
    const question = Boolean(questions) || result.waited === "waiting_for_answer";
    const reply = text(result.finalReply);
    return {
      ...peer, label: question ? "Question" : reply ? "Result" : "Read", direction: "from", question,
      content: question ? questions || "Waiting for an answer" : reply ?? text(result.liveProgress)
        ?? text(result.latestReply) ?? text(result.waitNote) ?? call.result ?? "",
    };
  }
  if (tool === "session_watch") {
    return {
      ...peer, label: args.stop === true ? "Stop watching" : "Watch", direction: "watch", question: false,
      content: text(result.message) ?? "",
    };
  }
  if (tool === "session_set_context") {
    return {
      ...peer,
      name: text(result.taskTitle) ?? (result.taskId === null || args.taskId === null ? "Overview" : text(args.taskId)),
      label: "Switch context", direction: "to", question: false,
      content: text(result.message) ?? "",
    };
  }
  if (tool === "session_fork_to_task") {
    return {
      ...peer,
      name: text(result.targetTaskId) ?? (args.taskId === null ? "Unlinked chat" : text(args.taskId)),
      label: "Fork to task", direction: "to", question: false,
      content: text(result.message) ?? "",
    };
  }
  if (tool === "session_reset_context") {
    return {
      ...peer,
      name: undefined,
      label: "Reset context", direction: "self", question: false,
      content: text(args.nextPrompt) ?? "",
    };
  }
  if (tool === "session_open_task_chat") {
    return {
      ...peer,
      name: text(result.task) ?? name ?? (!sessionId ? "New chat" : undefined),
      label: "Open task chat", direction: "to", question: false,
      content: text(args.prompt) ?? text(args.note) ?? text(result.message) ?? "",
    };
  }
  const kind = PEER_KINDS.find((value) => value === args.kind) ?? "request";
  const start = tool === "session_start" || tool === "start_session";
  return {
    ...peer, name: name ?? (!sessionId && start ? "New chat" : undefined),
    label: TYPED_LABELS[kind], direction: "to", question: kind === "question",
    content: text(start ? args.prompt : args.message) ?? "",
  };
}
