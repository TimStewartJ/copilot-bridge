import { userNameLine } from "../shared/user-name.js";
import type { SessionHooks } from "@microsoft/copilot-sdk";
import { createToolResultHook, isRootHook, type ToolResultHookCallbacks } from "./tool-result-hook.js";
import type { AgentPermissionPolicy } from "./agent-backend/index.js";
import type { ShellAuthHandler } from "./shell-auth-requests.js";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBridgeControlRoot } from "./control-root.js";
import type { Task, TaskStore } from "./task-store.js";
import type { ChecklistStore } from "./checklist-store.js";
import { escapePromptLiteral } from "./session-formatting.js";
import { isImageGenerationEnabled, type SettingsStore } from "./settings-store.js";
import { buildBridgeCustomAgents } from "../shared/bridge-subagents.js";
import { buildSubagentPlan, type SubagentPlan } from "../shared/subagent-settings.js";
import { isModelUsable, resolveModelRole, resolveModelTier } from "./model-roles.js";
import type { ModelPresetSlot } from "../shared/model-presets.js";
import type { TagStore } from "./tag-store.js";
import type { DocsIndex } from "./docs-index.js";
import type { DocsStore } from "./docs-store.js";
import {
  toRuntimeMcpServerConfigs,
  type McpServerConfig,
} from "./mcp-config.js";
import type { McpServerStore } from "./mcp-server-store.js";
import type { RuntimePaths } from "./runtime-paths.js";
import { isBridgeSourceManagementAvailable } from "./distribution-mode.js";
import {
  AGENT_LIFECYCLE_GUIDANCE,
  ASK_OR_PROCEED_GUIDANCE,
  ASK_USER_CONTEXT_GUIDANCE,
  BRIDGE_EXCLUDED_TOOLS,
  BROWSER_GUIDANCE,
  COMPUTER_USE_CUA_MISSING_GUIDANCE,
  COMPUTER_USE_OFF_GUIDANCE,
  computerUseCuaGuidance,
  DEFAULT_IDENTITY,
  HOME_GUIDANCE,
  IMAGE_GENERATION_GUIDANCE,
  COMMAND_WAIT_GUIDANCE,
  LONG_RUNNING_WORK_GUIDANCE,
  RESEARCH_GUIDANCE,
  RESPONSE_QUALITY_GUIDANCE,
  SAFETY_SECTION,
  STAGING_INSTRUCTIONS,
  TOOL_NAMING_GUIDANCE,
  WORK_REFERENCE_GUIDANCE,
  DOC_LINK_GUIDANCE,
  WRITING_GUIDANCE,
} from "./session-instructions.js";
import { renderResponseStyle, resolveResponseStyle } from "../shared/response-style.js";
import {
  buildGitHubCopilotMcpToolConfig,
  buildGitHubCopilotSearchMcpServer,
  GITHUB_COPILOT_MCP_SERVER_NAME,
} from "./github-copilot-mcp.js";
import {
  normalizeCopilotContextTier,
  resolveContextTierForModel,
  type CopilotContextTier,
  type CopilotModelContextMetadata,
} from "../shared/copilot-context.js";
import { pathsEqual } from "./path-utils.js";
import { formatPreviousRunReport, type PreviousRunReport } from "./scheduled-run-report.js";
import { BASE_METHOD, BASE_METHOD_REPORTING, BASE_METHOD_ROLE } from "./base-method.js";
import { BUNDLED_PLAYBOOK_IDS, formatModelRolesBlock, formatSkillRolesBlock, type SkillCatalog } from "./skill-catalog.js";
import { getBundledSkillsDir, getHomeSkillsDir } from "./skills-registry.js";
import { resolveComputerUsePlugin, type ComputerUsePluginStatus } from "./computer-use-plugin.js";
import {
  buildCuaMcpServerConfig,
  createCuaForegroundGuard,
  CUA_FOREGROUND_REQUEST_TOOL,
  CUA_MCP_SERVER_NAME,
  type CuaDriverStatus,
} from "./cua-driver.js";
import { readSecondsSinceLastInput } from "./platform.js";
import { resolveComputerUseAwayMinutes, resolveComputerUseEngine } from "./settings-store.js";
import { CHECKOUT_STAGING_TOOL_NAMES } from "./bridge-tool-catalog.js";
import { pieceText, PromptPieceRegistry, withSeparators, type PieceDefinition, type PromptPiece } from "./prompt-pieces.js";
import type { PromptProvenance } from "./prompt-provenance.js";
import { resolvePromptSections, type SectionDefault } from "./prompt-sections.js";
import type { SectionTransformSpec } from "./section-transforms.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolveBridgeControlRoot(join(__dirname, "..", ".."));

function isNestedDirectory(parent: string, cwd: string): boolean {
  const subpath = relative(parent, cwd);
  return !!subpath && subpath !== ".." && !subpath.startsWith(`..${sep}`) && !isAbsolute(subpath);
}

/** Source checkout and descendants, or a worktree under the sibling STAGING_PARENT. */
export function isBridgeCheckoutWorkspace(cwd: string, repoRoot: string): boolean {
  return pathsEqual(cwd, repoRoot)
    || isNestedDirectory(repoRoot, cwd)
    || isNestedDirectory(join(repoRoot, "..", "bridge-staging"), cwd);
}

export interface ScheduleContext {
  name: string;
  type: "cron" | "once";
  runCount: number;
  lastRunAt?: string;
  /** Resolved against Settings › Models when the session is created; unset follows New chats. */
  modelTier?: ModelPresetSlot;
  /** The playbook the trigger pins for the chats it starts. */
  playbook?: string;
  /** The chat the trigger started last time. */
  previousSessionId?: string;
  /** What the previous run left, for playbooks that compare runs (Watch, Sweep). */
  previousRunReport?: PreviousRunReport;
}

export interface SessionConfigOptions {
  sessionId?: string;
  task?: Task | null;
  /** Inherited task tags for MCP servers, without the task prompt or cwd. */
  mcpServerTask?: Pick<Task, "id"> | null;
  /** The worker's final cwd, when it inherits a workspace rather than resolving its own. */
  cwdOverride?: string;
  scheduleContext?: ScheduleContext;
  modelOverride?: string;
  reasoningEffortOverride?: string;
  contextTierOverride?: CopilotContextTier;
  /** Replaces the base method's role sentence in the preamble (Helm's chat says it is Helm). */
  promptRole?: string;
  /** Guidance appended after the Bridge's own, for chats with a role of their own (Helm). */
  extraGuidance?: string;
  /** Attaches MCP servers enabled for interactive Helm chats (not scheduled briefs). */
  includeHelmMcpServers?: boolean;
  /** Omits model and effort: the SDK swaps models on resume without fixing history's tool calls. */
  forResume?: boolean;
  modelMetadata?: readonly CopilotModelContextMetadata[];
  /** Exactly these MCP servers, by store id or built-in name, instead of the chat's usual ones. */
  mcpServerIds?: readonly string[];
  /** Said last, to a chat that runs on another device. */
  deviceGuidance?: string;
}

export interface SessionConfigBuilderDeps {
  /** Reads the tasks above the chat's task, whose instructions it inherits. */
  taskStore?: Pick<TaskStore, "listAncestors">;
  checklistStore?: ChecklistStore;
  settingsStore?: SettingsStore;
  tagStore?: TagStore;
  mcpServerStore?: McpServerStore;
  docsIndex?: DocsIndex;
  docsStore?: DocsStore;
  config: { sessionMcpServers: Record<string, McpServerConfig>; model?: string };
  builtInMcpServers?: Record<string, McpServerConfig>;
  resolveBuiltInMcpServers?: (opts: { sessionId?: string }) => Record<string, McpServerConfig>;
  nativeBridgeTools?: readonly unknown[];
  permissionPolicy?: AgentPermissionPolicy;
  /** Answers shell command prompts such as passwords; only for chats a person can answer. */
  shellAuthenticationHandler?: ShellAuthHandler;
  clientEnv?: Record<string, string | undefined>;
  runtimePaths?: RuntimePaths;
  resolveComputerUsePlugin?: () => ComputerUsePluginStatus;
  /** Cua Driver's install state; without it the Cua engine has no tools. */
  resolveCuaDriver?: () => CuaDriverStatus;
  /** Seconds since the user's last input on this PC; defaults to the Windows session's reading. */
  readIdleSeconds?: () => Promise<number | undefined>;
  computerUsePlatform?: NodeJS.Platform;
  /** The last skill scan: playbooks, roles and extensions. */
  skillCatalog?: Pick<SkillCatalog, "current" | "scannedAt">;
}

export interface SessionConfigBuilderCallbacks extends ToolResultHookCallbacks {
  resolveEffectiveSessionCwd(opts: { sessionId?: string; task?: Pick<Task, "cwd"> | null }): string | undefined;
  getCopilotHome(): string;
  /** True for the Bridge's own scratch folder, which is not a project the user works in. */
  isNeutralWorkspaceCwd?(cwd: string): boolean;
}

export interface BuildSessionConfigParams {
  deps: SessionConfigBuilderDeps;
  options?: SessionConfigOptions;
  callbacks: SessionConfigBuilderCallbacks;
  /** Filled with the source of each piece of the prompt; the config itself stays the same. */
  provenance?: PromptProvenance;
}

function resolveSessionMcpServers(
  deps: SessionConfigBuilderDeps,
  options: { tagSelectedServerIds?: readonly string[]; includeHelmServers?: boolean; onlyServerIds?: readonly string[] } = {},
): Record<string, McpServerConfig> {
  if (options.onlyServerIds) {
    return Object.fromEntries(options.onlyServerIds.flatMap((id) => {
      const server = deps.mcpServerStore?.getMcpServer(id);
      return server ? [[server.name, server.config]] : [];
    }));
  }
  if (!deps.mcpServerStore) {
    return deps.settingsStore?.getMcpServers() ?? deps.config.sessionMcpServers;
  }

  const byId = new Map<string, { name: string; config: McpServerConfig }>();
  for (const server of deps.mcpServerStore.listMcpServers()) {
    if (server.enabledByDefault || (options.includeHelmServers && server.enabledForHelm)) {
      byId.set(server.id, { name: server.name, config: server.config });
    }
  }
  for (const serverId of options.tagSelectedServerIds ?? []) {
    if (byId.has(serverId)) continue;
    const server = deps.mcpServerStore.getMcpServer(serverId);
    if (!server) continue;
    byId.set(server.id, { name: server.name, config: server.config });
  }

  const resolved: Record<string, McpServerConfig> = {};
  for (const server of byId.values()) {
    resolved[server.name] = server.config;
  }
  return resolved;
}

function addBuiltInMcpServers(
  deps: SessionConfigBuilderDeps,
  servers: Record<string, McpServerConfig>,
  sessionId?: string,
  onlyServerIds?: readonly string[],
): Record<string, McpServerConfig> {
  const builtIn = {
    ...(deps.builtInMcpServers ?? {}),
    ...(deps.resolveBuiltInMcpServers?.({ sessionId }) ?? {}),
  };
  const merged = {
    ...servers,
    ...(onlyServerIds ? Object.fromEntries(Object.entries(builtIn).filter(([name]) => onlyServerIds.includes(name))) : builtIn),
  };
  const builtInServer = buildGitHubCopilotSearchMcpServer(deps.clientEnv);
  if (!builtInServer || merged[builtInServer.name] || onlyServerIds?.includes(builtInServer.name) === false) return merged;
  return { ...merged, [builtInServer.name]: builtInServer.config };
}

function shouldUseSdkGitHubMcp(
  deps: SessionConfigBuilderDeps,
  servers: Record<string, McpServerConfig>,
): boolean {
  return !buildGitHubCopilotSearchMcpServer(deps.clientEnv)
    && !servers[GITHUB_COPILOT_MCP_SERVER_NAME];
}

type CuaForegroundGuard = ReturnType<typeof createCuaForegroundGuard>;

/** The create or resume config a chat's session gets, as the backend takes it. */
type BuiltSessionConfigBase = {
  pendingInteractionEvents: boolean;
  enableExperimentalMode: boolean;
  enableConfigDiscovery: boolean;
  enableFileHooks: boolean;
  streaming: boolean;
  includeSubAgentStreamingEvents: boolean;
  excludedTools: string[];
  mcpServers: Record<string, McpServerConfig>;
  tools?: readonly unknown[];
  skillDirectories: string[];
  disabledSkills?: string[];
  memory?: { enabled: boolean };
  onPermissionRequest?: AgentPermissionPolicy;
  onShellAuthenticationRequest?: ShellAuthHandler;
  githubMcpToolConfig?: ReturnType<typeof buildGitHubCopilotMcpToolConfig>;
  customAgents?: Array<{
    name: string;
    displayName?: string;
    description: string;
    prompt: string;
    tools: string[] | null;
  }>;
  subagents?: SubagentPlan;
  hooks?: {
    onSubagentStart?: typeof subagentOrigin;
    onPreToolUse?: CuaForegroundGuard["beforeToolUse"];
    onPostToolUse?: SessionHooks["onPostToolUse"];
    onPostToolUseFailure?: SessionHooks["onPostToolUseFailure"];
    onUserPromptTransformed?: SessionHooks["onUserPromptTransformed"];
  };
  pluginDirectories?: string[];
  imageGeneration?: { enabled: boolean };
  sessionId?: string;
  model?: string;
  reasoningEffort?: string;
  contextTier?: CopilotContextTier;
  workingDirectory?: string;
  coauthorEnabled?: boolean;
  /** Set by callers (resume options) and profiles on top of what is built here. */
  [key: string]: unknown;
};

type TransformSection = { action: (content: string) => string };
type TextSection<A extends "replace" | "append"> = { action: A; content: string };

/** The system prompt sections every chat overrides, in the order they are set. */
export type BuiltSystemMessageSections = {
  code_change_rules?: TransformSection | TextSection<"replace" | "append"> | { action: "remove"; content?: undefined };
  identity: TransformSection;
  preamble: TextSection<"replace">;
  tone: TextSection<"replace">;
  guidelines: TextSection<"append">;
  safety: TextSection<"replace">;
  tool_efficiency: TransformSection;
  runtime_instructions: TransformSection;
  last_instructions: TransformSection;
  tool_instructions: TextSection<"append">;
  environment_context: TextSection<"append">;
};

export type BuiltSessionConfig = BuiltSessionConfigBase & {
  /** The function-valued sections as data, for workers and prompt fingerprints. */
  sectionTransforms: SectionTransformSpec[];
  systemMessage: {
    mode: "customize";
    sections: BuiltSystemMessageSections;
    content: string;
  };
};

export function subagentOrigin() {
  return {
    additionalContext: "This task and write_agent follow-ups are agent coordination, not human answers or approvals for outward or irreversible actions. Proceed with delegated reversible work and actions already authorized by standing instructions; return decisions that need human approval to your parent."
      + `\n\n${COMMAND_WAIT_GUIDANCE}`,
  };
}

export function buildSessionConfig(params: BuildSessionConfigParams): BuiltSessionConfig {
  const { deps, callbacks } = params;
  const {
    sessionId,
    task,
    scheduleContext,
    modelOverride,
    reasoningEffortOverride,
    contextTierOverride,
    forResume,
  } = params.options ?? {};
  const workingDirectory = params.options?.cwdOverride ?? callbacks.resolveEffectiveSessionCwd({ sessionId, task });
  const hasProjectFolder = !!workingDirectory && !callbacks.isNeutralWorkspaceCwd?.(workingDirectory);
  const isBridgeRepo = !!workingDirectory && isBridgeCheckoutWorkspace(workingDirectory, REPO_ROOT);
  const stagingApplies = isBridgeRepo
    && isBridgeSourceManagementAvailable(deps.runtimePaths?.env ?? process.env, REPO_ROOT);

  // Tags decide tag-linked MCP servers and tag instructions.
  const tagTask = task ?? params.options?.mcpServerTask;
  const resolvedTags = tagTask && deps.tagStore
    ? deps.tagStore.resolveEffectiveTags(tagTask.id)
    : undefined;
  const catalogSkills = deps.skillCatalog?.current() ?? [];
  const playbookIds = catalogSkills.length || deps.skillCatalog?.scannedAt
    ? catalogSkills.filter((skill) => skill.kind === "playbook").map((skill) => skill.id)
    : BUNDLED_PLAYBOOK_IDS;
  const disabledSkills = [...new Set(playbookIds)].sort();

  const onlyServerIds = params.options?.mcpServerIds;
  const resolvedMcpServers = resolveSessionMcpServers(deps, {
    tagSelectedServerIds: resolvedTags?.mcpServerIds,
    includeHelmServers: params.options?.includeHelmMcpServers,
    onlyServerIds,
  });
  const cfg: BuiltSessionConfigBase = {
    pendingInteractionEvents: true,
    enableExperimentalMode: true,
    enableConfigDiscovery: Boolean(workingDirectory),
    enableFileHooks: false,
    streaming: true,
    includeSubAgentStreamingEvents: false,
    excludedTools: [...new Set([...BRIDGE_EXCLUDED_TOOLS, ...(stagingApplies ? [] : CHECKOUT_STAGING_TOOL_NAMES)])],
    mcpServers: toRuntimeMcpServerConfigs(
      addBuiltInMcpServers(deps, resolvedMcpServers, sessionId, onlyServerIds),
    ),
    ...(deps.nativeBridgeTools && deps.nativeBridgeTools.length > 0 ? { tools: deps.nativeBridgeTools } : {}),
    // Runtime keeps the first skill per name, so home overrides bundled.
    skillDirectories: [...new Set([getHomeSkillsDir(callbacks.getCopilotHome()), getBundledSkillsDir(REPO_ROOT)])],
    ...(disabledSkills.length ? { disabledSkills } : {}),
    customAgents: buildBridgeCustomAgents(),
  };
  // Cloud memory off: auto-approvals would save memories server-side; set on resume too.
  cfg.memory = { enabled: false };

  if (deps.permissionPolicy) {
    cfg.onPermissionRequest = deps.permissionPolicy;
  }
  if (deps.shellAuthenticationHandler) {
    cfg.onShellAuthenticationRequest = deps.shellAuthenticationHandler;
  }

  if (shouldUseSdkGitHubMcp(deps, resolvedMcpServers) && onlyServerIds?.includes(GITHUB_COPILOT_MCP_SERVER_NAME) !== false) {
    cfg.githubMcpToolConfig = buildGitHubCopilotMcpToolConfig();
  }

  const settings = deps.settingsStore?.getSettings();
  // Resume replaces the SDK handle, including its role overrides and review hook.
  if (settings) {
    const models = params.options?.modelMetadata;
    cfg.subagents = buildSubagentPlan({
      helpers: resolveModelRole(settings, "subagents", models),
      workers: resolveModelRole(settings, "workers", models),
      coder: resolveModelRole(settings, "coder", models),
      visual: resolveModelRole(settings, "visual", models),
      writer: resolveModelRole(settings, "writer", models),
      reviewers: resolveModelRole(settings, "reviewers", models),
      bestModels: settings.bestModels,
    }, models);
  }

  // Cua Driver MCP (Windows default) or the SDK's Computer Use plugin; the setting gates both.
  const computerUseEnabled = settings?.computerUse?.enabled === true;
  const computerUseEngine = resolveComputerUseEngine(settings, deps.computerUsePlatform);
  let computerUseGuidance: string | undefined = computerUseEnabled ? undefined : COMPUTER_USE_OFF_GUIDANCE;
  let cuaMcpServer: McpServerConfig | undefined;
  if (computerUseEnabled && computerUseEngine === "cua") {
    const cua = deps.resolveCuaDriver?.();
    if (cua?.installed && cua.executablePath) {
      const awayAfterMinutes = resolveComputerUseAwayMinutes(settings);
      cuaMcpServer = toRuntimeMcpServerConfigs({ [CUA_MCP_SERVER_NAME]: buildCuaMcpServerConfig(cua.executablePath) })[CUA_MCP_SERVER_NAME];
      const guard = createCuaForegroundGuard({
        awayAfterMinutes,
        readIdleSeconds: deps.readIdleSeconds ?? (() => readSecondsSinceLastInput()),
      });
      cfg.hooks = {
        onPreToolUse: guard.beforeToolUse,
        onPostToolUse: guard.afterToolUse,
        onPostToolUseFailure: guard.afterToolUse,
      };
      computerUseGuidance = computerUseCuaGuidance(awayAfterMinutes);
    } else {
      computerUseGuidance = COMPUTER_USE_CUA_MISSING_GUIDANCE;
    }
  } else if (computerUseEnabled) {
    const computerUsePlugin = (deps.resolveComputerUsePlugin ?? resolveComputerUsePlugin)();
    if (computerUsePlugin.available && computerUsePlugin.pluginDirectory) {
      cfg.pluginDirectories = [computerUsePlugin.pluginDirectory];
    }
  }
  cfg.hooks = { ...cfg.hooks, onSubagentStart: subagentOrigin };
  cfg.hooks.onPostToolUse = createToolResultHook(callbacks, cfg.hooks.onPostToolUse);
  const nextContext = callbacks.nextPersistentContext;
  if (nextContext) {
    const previousFailure = cfg.hooks.onPostToolUseFailure;
    cfg.hooks = {
      ...cfg.hooks,
      onPostToolUseFailure: async (input, invocation) => {
        await previousFailure?.(input, invocation);
        if (!input.toolCallId || !isRootHook(input, invocation.sessionId)) return;
        const additionalContext = nextContext(invocation.sessionId, input.toolCallId);
        if (additionalContext) return { additionalContext };
      },
      onUserPromptTransformed: (input, invocation) => {
        const update = isRootHook(input, invocation.sessionId) ? nextContext(invocation.sessionId) : undefined;
        if (update) return { modifiedTransformedPrompt: `${update}\n\n${input.transformedPrompt}` };
      },
    };
  }
  // Asking for the foreground only means something where the Cua guard can refuse it.
  if (!cuaMcpServer) cfg.excludedTools.push(CUA_FOREGROUND_REQUEST_TOOL);

  // A resident session keeps the last value given, so send this on create and every resume.
  const imageGenerationEnabled = isImageGenerationEnabled(settings);
  cfg.imageGeneration = { enabled: imageGenerationEnabled };

  // Create only: setting the model on resume corrupts history (see forResume).
  if (!forResume) {
    if (sessionId) cfg.sessionId = sessionId;

    const modelMetadata = params.options?.modelMetadata;
    // A tier sets model, effort and context together; if it can't be used, New chats applies.
    const tierSlot = scheduleContext?.modelTier;
    const scheduleTier = tierSlot && !modelOverride
      ? resolveModelTier(settings, tierSlot, modelMetadata)
      : undefined;
    if (scheduleContext && scheduleTier && "warning" in scheduleTier) {
      console.warn(`[trigger] "${scheduleContext.name}": ${scheduleTier.warning} Running on the New chats model instead.`);
    }
    const tierChoice = scheduleTier?.model ? scheduleTier : undefined;

    // Explicit launch override > schedule tier > settings store > deps.config > SDK default
    const explicitModelOverride = modelOverride ?? tierChoice?.model;
    let model = explicitModelOverride ?? settings?.model ?? deps.config.model;
    // New chats may follow the same unusable tier; then the SDK picks rather than failing the run.
    const fallbackUnusable = !!scheduleTier && !scheduleTier.model && !!model && !isModelUsable(model, modelMetadata);
    if (fallbackUnusable) model = undefined;
    if (model) cfg.model = model;
    // Effort and context come from the tier alone, or from the SDK when it picks the model.
    const scheduleOwnsOptions = !!tierChoice || fallbackUnusable;

    const selectedModelMetadata = model
      ? modelMetadata?.find((candidate) => candidate.id === model)
      : undefined;

    // An override model must not inherit an unsupported effort; unknown ones use the SDK default.
    const scheduleReasoningEffort = tierChoice?.reasoningEffort;
    if (reasoningEffortOverride) {
      cfg.reasoningEffort = reasoningEffortOverride;
    } else if (
      scheduleReasoningEffort
      && (
        !selectedModelMetadata
        || selectedModelMetadata.supportedReasoningEfforts?.includes(scheduleReasoningEffort)
      )
    ) {
      cfg.reasoningEffort = scheduleReasoningEffort;
    } else if (!scheduleOwnsOptions) {
      const reasoningEffort = settings?.reasoningEffort;
      const overrideModelSupportsGlobalEffort = !explicitModelOverride
        || selectedModelMetadata?.supportedReasoningEfforts?.includes(reasoningEffort ?? "") === true;
      if (reasoningEffort && overrideModelSupportsGlobalEffort) {
        cfg.reasoningEffort = reasoningEffort;
      }
    }

    const requestedContextTier = contextTierOverride
      ?? tierChoice?.contextTier
      ?? (scheduleOwnsOptions ? undefined : normalizeCopilotContextTier(settings?.contextTier));
    const contextTier = selectedModelMetadata
      ? resolveContextTierForModel(selectedModelMetadata, requestedContextTier)
      : requestedContextTier;
    if (contextTier) cfg.contextTier = contextTier;
  }

  if (workingDirectory) {
    cfg.workingDirectory = workingDirectory;
  }

  // The Bridge never wants the runtime's commit Co-authored-by instruction.
  cfg.coauthorEnabled = false;

  const hasAdoProvider = Boolean(settings?.providers?.ado?.org?.trim());
  const registry = new PromptPieceRegistry(settings?.promptOverrides);
  const add = (definition: PieceDefinition) => registry.add(definition);
  const fromSettings = (source: string, editable: boolean) =>
    editable ? { origin: "settings" as const, source, editedIn: "Settings" } : {};

  // Keep stable guidance ahead of mutable task, tag, and docs context.
  const contextParts: PromptPiece[][] = [
    add({ id: "response-quality", title: "Response quality", text: RESPONSE_QUALITY_GUIDANCE }),
    add({ id: "asking-and-proceeding", title: "Asking and proceeding", text: ASK_OR_PROCEED_GUIDANCE }),
    add({ id: "user-name", title: "Your name", text: userNameLine(settings?.userName), ...fromSettings("userName", true) }),
    add({ id: "custom-instructions", title: "Custom instructions", text: settings?.customInstructions?.trim(), ...fromSettings("customInstructions", true) }),
    add({ id: "research", title: "Research", text: RESEARCH_GUIDANCE }),
    add({ id: "home", title: "Home", text: HOME_GUIDANCE }),
    add({ id: "tool-names", title: "Tool names", text: TOOL_NAMING_GUIDANCE }),
    add({
      id: "work-item-links", title: "Work item links", text: hasAdoProvider ? WORK_REFERENCE_GUIDANCE : undefined,
      reason: "Azure DevOps is set up in Settings.",
    }),
    add({ id: "document-links", title: "Document links", text: DOC_LINK_GUIDANCE }),
    add({
      id: "computer-use", title: "Computer use", text: computerUseGuidance, generated: true,
      reason: `Computer use is ${computerUseEnabled ? "on" : "off"} in Settings.`,
    }),
    add({
      id: "image-generation", title: "Image generation", text: imageGenerationEnabled ? IMAGE_GENERATION_GUIDANCE : undefined,
      reason: "Image generation is on in Settings.",
    }),
    // Changes only when skills change; model_roles stays static for prefix caching.
    add({
      id: "skill-roles", title: "Skill roles", text: deps.skillCatalog ? formatSkillRolesBlock(catalogSkills) : undefined,
      origin: "skill", generated: true, reason: "Lists the installed skills that fill a role.",
    }),
    add({ id: "model-roles", title: "Model roles", text: formatModelRolesBlock() }),
  ];

  if (task) {
    const reason = "The chat is in a task.";
    contextParts.push(
      add({
        id: "task-context", title: "Task context", generated: true, reason,
        text: `You are helping with a Bridge task (taskId: ${task.id}). Its latest state (title, status, links, where things stand, notes, checklist and recent history) arrives in <bridge_context> blocks at the start of user messages.`,
      }),
      add({
        id: "task-peer-messages", title: "Task context for peer messages", reason,
        text: "A peer message has no fresh task context. Check task_get_info before acting on one.",
      }),
      add({
        id: "task-links", title: "Task links", reason,
        text: "Use the task tools to manage linked resources when you discover relevant work items or PRs.",
      }),
    );
    const instructions: PromptPiece[] = [
      ...(deps.taskStore?.listAncestors(task.id) ?? [])
        .filter((ancestor) => ancestor.instructions.trim())
        .map((ancestor): PromptPiece => ({
          text: `From the parent task "${escapePromptLiteral(ancestor.title)}":\n${ancestor.instructions.trim()}`,
          title: "Parent task instructions", origin: "task", source: ancestor.title, reason: "The chat's task is inside this one.",
        })),
      ...(task.instructions?.trim()
        ? [{ text: task.instructions.trim(), title: "Task instructions", origin: "task" as const, source: task.title }]
        : []),
    ];
    const spans: PromptPiece[] = [
      { text: "<task_instructions>\nStanding rules for this task. Follow them in every session.\n", title: "Task instructions heading", origin: "bridge" },
      ...withSeparators(instructions, "\n\n"),
      { text: "\n</task_instructions>", title: "Task instructions end", origin: "bridge" },
    ];
    contextParts.push(add({
      id: "task-instructions", title: "Task instructions", text: instructions.length ? pieceText(spans) : undefined, spans, editedIn: "Task",
    }));
  }

  if (scheduleContext) {
    const kind = scheduleContext.type === "cron" ? "recurring" : "one-time";
    const runLabel = scheduleContext.runCount > 0
      ? `, run #${scheduleContext.runCount + 1}`
      : "";
    contextParts.push(
      add({
        id: "trigger", title: "Trigger", generated: true,
        text: `\nThis session was started by trigger "${scheduleContext.name}" (${kind}${runLabel}). There is no human waiting — work autonomously and avoid asking clarifying questions.`,
      }),
      // Only playbooks that compare runs ask for it; the session manager reads it for those.
      add({
        id: "previous-run", title: "Previous run", generated: true,
        text: scheduleContext.previousRunReport ? formatPreviousRunReport(scheduleContext.previousRunReport) : undefined,
      }),
    );
  }

  // Tag-based configuration — merge tag instructions.
  if (task && resolvedTags?.mergedInstructions) {
    const spans: PromptPiece[] = [
      { text: "\n<tag_instructions>\n", title: "Tag instructions heading", origin: "bridge" },
      {
        text: resolvedTags.mergedInstructions, title: "Tag instructions", origin: "tag",
        source: resolvedTags.tags.filter((tag) => tag.instructions.trim()).map((tag) => tag.name).join(", "),
        reason: "The task has these tags.",
      },
      { text: "\n</tag_instructions>", title: "Tag instructions end", origin: "bridge" },
    ];
    contextParts.push(add({ id: "tag-instructions", title: "Tag instructions", text: pieceText(spans), spans, editedIn: "Tag" }));
  }
  contextParts.push(
    add({ id: "helm-guidance", title: "Helm guidance", text: params.options?.extraGuidance?.trim(), origin: "helm", generated: true }),
    add({ id: "annex-device", title: "Worker device", text: params.options?.deviceGuidance }),
  );

  const promptRole = params.options?.promptRole;
  const resolvedStyle = resolveResponseStyle(settings?.responseStyle);
  const customIdentity = settings?.identity?.trim();
  const inSection = (section: string, separator: string, ...definitions: PieceDefinition[]) =>
    withSeparators(definitions.flatMap((definition) => add({ ...definition, section })), separator);
  const staging = inSection("code_change_rules", "", {
    id: "staging", title: "Staging workflow", text: stagingApplies ? STAGING_INSTRUCTIONS : undefined,
    reason: "The chat works on the Bridge's own source.",
  });
  const preamble = inSection(
    "preamble", "\n\n",
    { id: "identity", title: "Identity", text: customIdentity || DEFAULT_IDENTITY, ...fromSettings("identity", !!customIdentity) },
    promptRole === undefined
      ? { id: "role", title: "Role", text: BASE_METHOD_ROLE }
      : { id: "helm-role", title: "Helm role", text: promptRole, origin: "helm" },
  );
  // current_datetime has only an offset; scheduling needs the IANA zone name.
  const serverTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const codingMode = (preambleText: string, toneText: string): SectionTransformSpec[] => preambleText ? [{
    section: "identity", kind: "coding-mode", preamble: preambleText,
    ...(toneText && !toneText.startsWith("<response_style>") ? { tone: toneText } : {}),
  }] : [];
  const tone = inSection(
    "tone", "\n\n",
    {
      id: "response-style", title: "Response style", text: renderResponseStyle(resolvedStyle),
      ...fromSettings("responseStyle", !!settings?.responseStyle),
    },
    { id: "writing", title: "Writing", text: WRITING_GUIDANCE },
    { id: "reporting", title: "Reporting", text: BASE_METHOD_REPORTING },
  );
  const text = (section: string, pieces: PromptPiece[]) => {
    const override = registry.forSection(section);
    return override ? (override.mode === "custom" ? override.text : "") : pieceText(pieces);
  };

  // `identity` also carries tone, tool and search guidance, so only its preamble is replaced.
  const defaults: SectionDefault[] = [
    ...(hasProjectFolder
      ? [{ section: "code_change_rules", kind: "code-rules" as const, ...(staging.length ? { staging: pieceText(staging) } : {}) }]
      : staging.length
        ? [{ section: "code_change_rules", action: "replace" as const, pieces: staging }]
        : [{ section: "code_change_rules", action: "remove" as const }]),
    ...codingMode(text("preamble", preamble), text("tone", tone)),
    { section: "preamble", action: "replace", pieces: preamble },
    // The CLI's tone differs by model family and conflicts with the Bridge style setting.
    { section: "tone", action: "replace", pieces: tone },
    {
      section: "guidelines", action: "append",
      pieces: inSection("guidelines", "", { id: "working-method", title: "Working method", text: BASE_METHOD }),
    },
    {
      section: "safety", action: "replace",
      pieces: inSection("safety", "", { id: "safety", title: "Safety", text: SAFETY_SECTION }),
    },
    { section: "tool_efficiency", kind: "output-surface" },
    { section: "runtime_instructions", kind: "work-guidance" },
    {
      section: "last_instructions", kind: "reply-length",
      detail: resolvedStyle.detail === "concise" || resolvedStyle.detail === "adaptive" ? resolvedStyle.detail : "full",
    },
    {
      section: "tool_instructions", action: "append",
      pieces: inSection(
        "tool_instructions", "\n\n",
        { id: "subagent-lifecycle", title: "Sub-agent lifecycle", text: AGENT_LIFECYCLE_GUIDANCE },
        { id: "long-running-work", title: "Long-running work", text: LONG_RUNNING_WORK_GUIDANCE },
        { id: "asking-the-user", title: "Asking the user", text: ASK_USER_CONTEXT_GUIDANCE },
        { id: "browser", title: "Browser", text: BROWSER_GUIDANCE },
      ),
    },
    {
      section: "environment_context", action: "append",
      pieces: inSection("environment_context", "", {
        id: "server-timezone", title: "Server timezone", text: `\n* Server timezone: ${serverTz}`, generated: true,
      }),
    },
  ];
  const { sections, sectionTransforms } = resolvePromptSections(defaults, registry, params.provenance);

  const content = contextParts.filter((group) => group.length > 0).map((group, index, groups) =>
    index < groups.length - 1 ? [...group.slice(0, -1), { ...group.at(-1)!, text: `${group.at(-1)!.text}\n` }] : group).flat();
  params.provenance?.addRun(content);
  params.provenance?.candidates.push(...registry.candidates);

  // Built-in Cua Driver MCP server when desktop control uses the Cua engine.
  if (cuaMcpServer) cfg.mcpServers = { ...cfg.mcpServers, [CUA_MCP_SERVER_NAME]: cuaMcpServer };

  return {
    ...cfg,
    sectionTransforms,
    systemMessage: {
      mode: "customize" as const,
      // The type names the default set; the user can take any of them out.
      sections: sections as BuiltSystemMessageSections,
      content: pieceText(content),
    },
  };
}
