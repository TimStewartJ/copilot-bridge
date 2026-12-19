// The second chat of a model comparison: its id prefix and the actions it is not allowed to take.
import { randomUUID } from "node:crypto";
import { isRecord } from "../shared/is-record.js";
import {
  BROWSER_CONTEXT_BRIDGE_TOOL_NAMES,
  OUTWARD_BRIDGE_TOOL_NAMES,
  USER_WAIT_BRIDGE_TOOL_NAMES,
} from "./bridge-tool-catalog.js";

/** Reserved first block of a comparison twin's id; unlisted, but never swept like scratch chats. */
export const COMPARISON_TWIN_SESSION_ID_PREFIX = "c4ec2b1d";

export function createComparisonTwinSessionId(): string {
  const uuid = randomUUID();
  return `${COMPARISON_TWIN_SESSION_ID_PREFIX}${uuid.slice(COMPARISON_TWIN_SESSION_ID_PREFIX.length)}`;
}

export function isComparisonTwinSessionId(sessionId: string): boolean {
  return sessionId.startsWith(`${COMPARISON_TWIN_SESSION_ID_PREFIX}-`);
}

/** Non-Bridge built-in and external MCP tools that act outside the twin's own chat. */
const EXTERNAL_OUTWARD_TOOLS = [
  "extensions_manage", "extensions_reload",
  "phone_create_reminder", "phone_update_reminder", "phone_delete_reminder",
  "phone_create_calendar_event", "phone_schedule_notification",
] as const;

/** Tools that act outside the twin's own chat, so they would happen twice. */
export const COMPARISON_TWIN_OUTWARD_TOOLS: ReadonlySet<string> = new Set([
  ...OUTWARD_BRIDGE_TOOL_NAMES,
  ...EXTERNAL_OUTWARD_TOOLS,
]);

/** Tools that wait on the user, who never sees this chat. */
export const COMPARISON_TWIN_USER_WAIT_TOOLS: ReadonlySet<string> = new Set([
  "ask_user",
  ...USER_WAIT_BRIDGE_TOOL_NAMES,
]);

const BROWSER_CONTEXT_TOOLS: ReadonlySet<string> = new Set(BROWSER_CONTEXT_BRIDGE_TOOL_NAMES);

/** MCP tools arrive as `<server>-<tool>`; Bridge tool names never contain a hyphen. */
function baseToolName(toolName: string): string {
  return toolName.slice(toolName.lastIndexOf("-") + 1);
}

export interface TwinToolDecision {
  permissionDecision: "deny";
  permissionDecisionReason: string;
}

/** Why the twin may not run this tool, or undefined when it may. */
export function decideComparisonTwinTool(toolName: string, toolArgs?: unknown): TwinToolDecision | undefined {
  const name = baseToolName(toolName);
  if (COMPARISON_TWIN_USER_WAIT_TOOLS.has(name)) {
    // A waiting question would hold restarts in a chat nobody is watching.
    return {
      permissionDecision: "deny",
      permissionDecisionReason: "Nobody answers questions in this chat. If you need an answer, end your turn with the question as your reply.",
    };
  }
  // The signed-in browser acts as the user on real sites.
  const signedIn = BROWSER_CONTEXT_TOOLS.has(name) && isRecord(toolArgs) && toolArgs.context === "authenticated";
  if (!COMPARISON_TWIN_OUTWARD_TOOLS.has(name) && !signedIn) return undefined;
  return {
    permissionDecision: "deny",
    permissionDecisionReason: "This action is turned off in this chat. Don't retry it: finish the rest, and say what you would have done.",
  };
}
