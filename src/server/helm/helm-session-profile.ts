// Helm chat = ordinary chat + Helm tools; brief looks get only Helm's prompt and read-only tools.
import { isRecord } from "../../shared/is-record.js";
import type { BridgeToolDefinition } from "../agent-tools-mcp/server.js";
import { createNativeBridgeTools } from "../bridge-native-tools.js";
import { BUILT_IN_GITHUB_MCP_SERVER } from "../built-in-mcp-servers.js";

export interface HelmCustomAgentConfig {
  name: string;
  description: string;
  prompt: string;
  tools: readonly string[];
}

export interface HelmSessionProfileOptions {
  tools: readonly BridgeToolDefinition[];
  workingDirectory: string;
  systemPrompt: string;
  /** Built-in CLI/MCP tools allowed in addition to `tools` (for example task, web_fetch). */
  extraAvailableTools?: readonly string[];
  /** Keep only the built-in read-only github-mcp-server (`web_search`) from base config. */
  keepGithubSearch?: boolean;
  /** Read-only custom subagents the look may delegate to via `task`. */
  customAgents?: readonly HelmCustomAgentConfig[];
}

export const HELM_CLIENT_NAME = "Copilot Bridge Helm";

/** Allowlist on purpose: new session config fields (plugins, MCP) must not reach looks unasked. */
const KEPT_FROM_BASE_CONFIG = [
  "sessionId",
  "model",
  "reasoningEffort",
  "contextTier",
  "modelCapabilities",
  "streaming",
  "includeSubAgentStreamingEvents",
  "pendingInteractionEvents",
  "enableExperimentalMode",
  "memory",
  "coauthorEnabled",
  "onPermissionRequest",
  "subagents",
  "fusionContextTokens",
] as const;

/** A look's locked config: keeps identity, model and lifecycle; everything else is Helm's. */
export function applyHelmSessionProfile<T extends Record<string, unknown>>(base: T, options: HelmSessionProfileOptions): T {
  const tools = createNativeBridgeTools(options.tools);
  const kept = Object.fromEntries(
    KEPT_FROM_BASE_CONFIG.filter((key) => base[key] !== undefined).map((key) => [key, base[key]]),
  );
  const availableTools = [...new Set([...tools.map((tool) => tool.name), ...(options.extraAvailableTools ?? [])])];
  const baseMcp = isRecord(base.mcpServers) ? base.mcpServers : undefined;
  const githubSearchServer = options.keepGithubSearch && baseMcp && BUILT_IN_GITHUB_MCP_SERVER in baseMcp
    ? { [BUILT_IN_GITHUB_MCP_SERVER]: baseMcp[BUILT_IN_GITHUB_MCP_SERVER] }
    : {};
  const keepGithubMcp = options.keepGithubSearch === true && (BUILT_IN_GITHUB_MCP_SERVER in githubSearchServer || base.githubMcpToolConfig !== undefined);
  return {
    ...kept,
    clientName: HELM_CLIENT_NAME,
    tools,
    availableTools,
    excludedTools: [],
    mcpServers: githubSearchServer,
    ...(keepGithubMcp && base.githubMcpToolConfig !== undefined ? { githubMcpToolConfig: base.githubMcpToolConfig } : {}),
    // Disable GitHub's built-in MCP unless the look explicitly opts in to read-only web_search.
    disabledMcpServers: keepGithubMcp ? [] : [BUILT_IN_GITHUB_MCP_SERVER],
    ...(options.customAgents?.length ? { customAgents: options.customAgents.map((agent) => ({ ...agent, tools: [...agent.tools] })) } : {}),
    skillDirectories: [],
    instructionDirectories: [],
    enableConfigDiscovery: false,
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
