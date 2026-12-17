// Helm chat and looks are ordinary sessions plus Helm's tools; a look also gets Helm's own prompt.
import type { BridgeToolDefinition } from "../agent-tools-mcp/server.js";
import { createNativeBridgeTools } from "../bridge-native-tools.js";

export interface HelmCustomAgentConfig {
  name: string;
  description: string;
  prompt: string;
  /** Tool names it may use; leave out for every tool. */
  tools?: readonly string[];
}

export interface HelmSessionProfileOptions {
  tools: readonly BridgeToolDefinition[];
  workingDirectory: string;
  systemPrompt: string;
  excluded?: ReadonlySet<string>;
  /** Custom subagents the look may delegate to via `task`. */
  customAgents?: readonly HelmCustomAgentConfig[];
  /** Skills hidden from the look, such as playbooks it never follows. */
  disabledSkills?: readonly string[];
}

export const HELM_CLIENT_NAME = "Copilot Bridge Helm";

/** Nobody answers a look, and its browser stays signed out (Helm's own browser_fetch is public). */
export const HELM_LOOK_EXCLUDED_TOOLS = [
  "ask_user",
  "browser_exec",
  "browser_session_start",
  "browser_session_exec",
  "browser_session_get_state",
  "browser_session_close",
  "browser_session_handoff",
  "browser_sign_in",
  "task_create", "task_history_add", "task_page_publish", "task_link_pr", "task_unlink_pr", "task_link_work_item", "task_unlink_work_item",
  "task_group_create", "task_group_update", "task_group_delete", "tag_create", "tag_update", "tag_delete",
  "checklist_add", "checklist_update", "checklist_remove", "action_remove",
  "helm_pins", "session_set_context", "session_fork_to_task", "session_open_task_chat", "session_reset_context",
  "trigger_create", "trigger_update", "trigger_cancel", "trigger_delete", "trigger_run",
] as const;

/** A look: an ordinary session with Helm's prompt and tools; the prompt does the steering. */
export function applyHelmSessionProfile<T extends Record<string, unknown>>(base: T, options: HelmSessionProfileOptions): T {
  const own = createNativeBridgeTools(options.tools);
  const ownNames = new Set(own.map((tool) => tool.name));
  const excluded = options.excluded ?? new Set<string>(HELM_LOOK_EXCLUDED_TOOLS);
  const baseTools = Array.isArray(base.tools)
    ? (base.tools as Array<{ name: string }>).filter((tool) => !ownNames.has(tool.name) && !excluded.has(tool.name))
    : [];
  const baseExcluded = Array.isArray(base.excludedTools) ? (base.excludedTools as string[]) : [];
  const { onShellAuthenticationRequest: _nobodyToAnswer, customAgents: _baseCustomAgents, ...rest } = base;
  return {
    ...rest,
    clientName: HELM_CLIENT_NAME,
    tools: [...baseTools, ...own],
    excludedTools: [...new Set([...baseExcluded, ...excluded])],
    pendingInteractionEvents: false,
    ...(options.customAgents?.length ? { customAgents: options.customAgents.map((agent) => ({ ...agent, tools: agent.tools ? [...agent.tools] : null })) } : {}),
    ...(options.disabledSkills?.length ? { disabledSkills: [...options.disabledSkills] } : {}),
    workingDirectory: options.workingDirectory,
    systemMessage: { mode: "replace", content: options.systemPrompt },
  } as unknown as T;
}

/** ask_user forms can't work hands-free. */
export const HELM_CHAT_EXCLUDED_TOOLS = ["ask_user"] as const;

/** Adds Helm's tools to a chat. */
export function applyHelmChatProfile<T extends Record<string, unknown>>(
  base: T,
  options: { tools: readonly BridgeToolDefinition[] },
): T {
  const own = createNativeBridgeTools(options.tools);
  const ownNames = new Set(own.map((tool) => tool.name));
  const baseTools = Array.isArray(base.tools) ? (base.tools as Array<{ name: string }>).filter((tool) => !ownNames.has(tool.name)) : [];
  const excluded = Array.isArray(base.excludedTools) ? (base.excludedTools as string[]) : [];
  return {
    ...base,
    clientName: HELM_CLIENT_NAME,
    tools: [...baseTools, ...own],
    excludedTools: [...new Set([...excluded, ...HELM_CHAT_EXCLUDED_TOOLS])],
  } as unknown as T;
}
