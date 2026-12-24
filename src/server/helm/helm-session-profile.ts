// Helm chat and looks are ordinary sessions plus Helm's tools; a look also gets Helm's own prompt.
import type { BridgeToolDefinition } from "../agent-tools-mcp/server.js";
import { createNativeBridgeTools } from "../bridge-native-tools.js";
import {
  HELM_LOOK_EXCLUDED_BRIDGE_TOOL_NAMES,
  isHelmLookAllowedBaseTool,
} from "../bridge-tool-catalog.js";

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

/** Nobody answers a look, and base Bridge tools fail closed unless allowlisted for looks. */
export const HELM_LOOK_EXCLUDED_TOOLS: readonly string[] = [
  "ask_user",
  ...HELM_LOOK_EXCLUDED_BRIDGE_TOOL_NAMES,
];

/** A look: allowlisted base Bridge tools plus the look's own tools, never excluded. */
export function applyHelmSessionProfile<T extends Record<string, unknown>>(base: T, options: HelmSessionProfileOptions): T {
  const own = createNativeBridgeTools(options.tools);
  const ownNames = new Set(own.map((tool) => tool.name));
  const explicitExcluded = options.excluded ?? new Set<string>(HELM_LOOK_EXCLUDED_TOOLS);
  const baseExcluded = Array.isArray(base.excludedTools) ? (base.excludedTools as string[]) : [];
  const baseExcludedSet = new Set(baseExcluded);
  const rawBaseTools = Array.isArray(base.tools) ? (base.tools as Array<{ name: string }>) : [];
  const baseTools: Array<{ name: string }> = [];
  const droppedBaseNames: string[] = [];
  for (const tool of rawBaseTools) {
    if (ownNames.has(tool.name)) continue;
    if (baseExcludedSet.has(tool.name) || explicitExcluded.has(tool.name) || !isHelmLookAllowedBaseTool(tool.name)) {
      droppedBaseNames.push(tool.name);
      continue;
    }
    baseTools.push(tool);
  }
  const excludedTools = [...new Set([...baseExcluded, ...explicitExcluded, ...droppedBaseNames])]
    .filter((name) => !ownNames.has(name));
  const { onShellAuthenticationRequest: _nobodyToAnswer, customAgents: _baseCustomAgents, ...rest } = base;
  return {
    ...rest,
    clientName: HELM_CLIENT_NAME,
    tools: [...baseTools, ...own],
    excludedTools,
    pendingInteractionEvents: false,
    ...(options.customAgents?.length ? { customAgents: options.customAgents.map((agent) => ({ ...agent, tools: agent.tools ? [...agent.tools] : null })) } : {}),
    ...(options.disabledSkills?.length ? { disabledSkills: [...options.disabledSkills] } : {}),
    workingDirectory: options.workingDirectory,
    systemMessage: { mode: "replace", content: options.systemPrompt },
  } as unknown as T;
}

/** Helm asks in its reply, as its guidance says, so it gets no form tool. */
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
