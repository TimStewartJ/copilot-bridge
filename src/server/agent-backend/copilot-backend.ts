// AgentBackend on @microsoft/copilot-sdk; callers use typed methods, never raw SDK rpc.

import { CopilotClient, type CopilotSession, type FusionTier, type MessageOptions, type SessionEventHandler } from "@microsoft/copilot-sdk";
import { ChildProcess } from "node:child_process";
import { isRecord } from "../../shared/is-record.js";
import { isAnnexSession } from "../../shared/annex.js";
import { randomInt } from "node:crypto";
import type { SessionHooks } from "@microsoft/copilot-sdk";
import { drawReviewers, reviewTaskArgs, SECOND_OPINION_SUBAGENT, type SubagentPlan } from "../../shared/subagent-settings.js";

import {
  AUTO_MODEL_ID,
  autoTierSwitch,
  fromRuntimeCurrentModel,
  fusionContextCapabilities,
  fusionTierNamesFromList,
  modelCatalogFromList,
  replacementForRetiredModel,
  toRuntimeModelSwitch,
  toRuntimeSessionConfig,
  type FusionTierNames,
} from "./copilot-fusion.js";
import { BACKEND_DISCONNECTED_MESSAGE } from "../backend-availability.js";
import { changedInferenceModel, isSdkPersistenceSessionError, type InferenceModel } from "../sdk-event-identity.js";
import { writeAgentShellInitScripts, type AgentShellInitScript } from "../agent-shell-env.js";
import { accountKey, authAccountKey, signedInAccountIds, toCopilotAccounts } from "../copilot-accounts.js";
import { buildCopilotQuotaStatus, buildGitHubQuotaStatus, type CopilotQuotaStatus } from "../copilot-quota.js";
import type { CopilotAccount } from "../../shared/copilot-accounts.js";
import { capDeadline, createDeadline, remainingMs, settleByDeadline, sleepUntilDeadline, type Deadline } from "../deadline.js";
import {
  getProcessIdentityStatuses,
  sampleProcessTree,
  terminateProcessTree,
  type ProcessIdentity,
  type ProcessTreeSnapshot,
  type ProcessTreeTerminationResult,
} from "../platform.js";
import {
  isRetryableRuntimeFenceError,
  RUNTIME_FENCE_BUDGET_MS,
  RUNTIME_FENCE_CHILD_EXIT_WAIT_MS,
  RUNTIME_FENCE_STARTUP_WAIT_MS,
  RuntimeFenceError,
  type RuntimeFenceObservation,
  type RuntimeFenceOptions,
} from "./runtime-fence.js";
import { boundRpc, isAgentRpcTimeoutError, type AgentRpcName } from "./rpc-timeouts.js";
import type {
  AgentBackend,
  AgentBackendConnectionStatus,
  AgentBackendDisconnect,
  AgentBackendDisconnectReason,
  AgentBackgroundTask,
  AgentCapabilities,
  AgentCurrentModel,
  AgentDecisionRequest,
  AgentElicitationResponse,
  AgentMcpOauthLoginOptions,
  AgentCompactionResult,
  AgentMcpServerStatus,
  AgentModelSwitchResult,
  AgentToolMetadata,
  AgentModelInfo,
  AgentSendArgs,
  AgentSlashCommandInfo,
  AgentSlashCommandInvocation,
  AgentSlashCommandList,
  AgentSlashCommandResult,
  AgentSession,
  AgentSessionActivity,
  AgentSessionRelease,
  AgentSessionConfig,
  AgentSessionEventHandler,
  AgentSessionSummary,
  AgentSetModelOptions,
  AgentTrajectoryClassifyRequest,
  AgentTrajectoryClassifyResult,
  AgentUsageMetrics,
  AgentContextInfo,
  AgentMcpServerToolTokens,
  AgentUsageCodeChanges,
  AgentUsageTokenTotals,
  AgentUserInputResponse,
} from "./types.js";
import { PeerRejectedError, UNMANAGED_PEER_TOOLS } from "./types.js";

const GITHUB_QUOTA_URL = "https://api.github.com/copilot_internal/user";
const GITHUB_QUOTA_TIMEOUT_MS = 5_000;
const GITHUB_QUOTA_BODY_LIMIT = 1_048_576;

export const COPILOT_CAPABILITIES: AgentCapabilities = {
  resumeSession: true,
  streamingToolInput: true,
  costUsage: true,
  subAgents: true,
  images: true,
  // The Copilot SDK exposes no stdin-write API to the Bridge.
  bidirectionalStdin: false,
  externalToolEvents: true,
  forkBoundaries: true,
  nativeBridgeTools: true,
  eagerNativeTools: true,
  toolMetadataWarmup: true,
};

// Reads SDK members that are private or absent from its types, which differ between SDK builds.
function property(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function callMethod(receiver: unknown, key: string, ...args: unknown[]): unknown {
  const fn = property(receiver, key);
  return typeof fn === "function" ? fn.apply(receiver, args) : undefined;
}

function normalizeString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function normalizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const values = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  return values.length > 0 ? values : undefined;
}

function normalizeNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Sum the SDK's per-model request and token counters into session-wide totals. */
function sumModelMetrics(value: unknown): { requests: number; tokens: AgentUsageTokenTotals } | undefined {
  if (!isRecord(value)) return undefined;
  const tokens: AgentUsageTokenTotals = {
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
  };
  let requests = 0;
  let models = 0;
  for (const metric of Object.values(value)) {
    if (!isRecord(metric)) continue;
    models += 1;
    const requestCounts = isRecord(metric.requests) ? metric.requests : undefined;
    requests += normalizeNonNegativeNumber(requestCounts?.count) ?? 0;
    const usage = isRecord(metric.usage) ? metric.usage : undefined;
    for (const key of Object.keys(tokens) as Array<keyof AgentUsageTokenTotals>) {
      tokens[key] += normalizeNonNegativeNumber(usage?.[key]) ?? 0;
    }
  }
  return models > 0 ? { requests, tokens } : undefined;
}

function readCodeChanges(value: unknown): AgentUsageCodeChanges | undefined {
  if (!isRecord(value)) return undefined;
  const linesAdded = normalizeNonNegativeNumber(value.linesAdded);
  const linesRemoved = normalizeNonNegativeNumber(value.linesRemoved);
  const filesModified = normalizeNonNegativeNumber(value.filesModifiedCount);
  if (linesAdded === undefined && linesRemoved === undefined && filesModified === undefined) return undefined;
  return { linesAdded: linesAdded ?? 0, linesRemoved: linesRemoved ?? 0, filesModified: filesModified ?? 0 };
}

/** Defensive: the `tasks` RPC is experimental and its fields vary across SDK builds. */
function mapCopilotTaskInfo(value: unknown): AgentBackgroundTask {
  const raw: Record<string, unknown> = isRecord(value) ? value : {};
  const kind = raw.type === "shell" ? "shell" : "agent";
  const numericActiveTime = typeof raw.activeTimeMs === "number" ? raw.activeTimeMs : undefined;
  return {
    kind,
    id: typeof raw.id === "string" ? raw.id : "",
    toolCallId: normalizeString(raw.toolCallId),
    displayName: normalizeString(raw.displayName),
    description: normalizeString(raw.description),
    status: typeof raw.status === "string" ? raw.status : "unknown",
    executionMode: normalizeString(raw.executionMode),
    agentType: normalizeString(raw.agentType),
    startedAt: normalizeString(raw.startedAt),
    completedAt: normalizeString(raw.completedAt),
    activeTimeMs: numericActiveTime,
    activeStartedAt: normalizeString(raw.activeStartedAt),
    idleSince: normalizeString(raw.idleSince),
    model: normalizeString(raw.model),
    error: normalizeString(raw.error),
    prompt: normalizeString(raw.prompt),
    result: normalizeString(raw.result),
    latestResponse: normalizeString(raw.latestResponse),
    command: normalizeString(raw.command),
    attachmentMode: normalizeString(raw.attachmentMode),
    pid: typeof raw.pid === "number" && Number.isSafeInteger(raw.pid) && raw.pid > 0 ? raw.pid : undefined,
  };
}

function normalizeCopilotSlashCommandInfo(command: unknown): AgentSlashCommandInfo | null {
  if (!isRecord(command)) return null;
  const name = normalizeString(command.name);
  const description = normalizeString(command.description);
  if (!name || !description) return null;
  const rawInput = command.input;
  const required = property(rawInput, "required");
  const completion = normalizeString(property(rawInput, "completion"));
  const preserveMultilineInput = property(rawInput, "preserveMultilineInput");
  const input = rawInput && typeof rawInput === "object"
    ? {
        hint: normalizeString(property(rawInput, "hint")) ?? "",
        ...(typeof required === "boolean" ? { required } : {}),
        ...(completion ? { completion } : {}),
        ...(typeof preserveMultilineInput === "boolean" ? { preserveMultilineInput } : {}),
      }
    : undefined;
  return {
    name,
    ...(normalizeStringArray(command.aliases) ? { aliases: normalizeStringArray(command.aliases) } : {}),
    description,
    kind: normalizeString(command.kind) ?? "unknown",
    ...(input ? { input } : {}),
    allowDuringAgentExecution: command.allowDuringAgentExecution === true,
    ...(typeof command.experimental === "boolean" ? { experimental: command.experimental } : {}),
  };
}

function normalizeCopilotSlashCommandList(result: unknown): AgentSlashCommandList {
  const rawCommands = property(result, "commands");
  const commands = Array.isArray(rawCommands)
    ? rawCommands
        .map(normalizeCopilotSlashCommandInfo)
        .filter((command: AgentSlashCommandInfo | null): command is AgentSlashCommandInfo => command !== null)
    : [];
  return { commands };
}

function normalizeCopilotSlashCommandResult(value: unknown): AgentSlashCommandResult {
  const result: Record<string, unknown> = isRecord(value) ? value : {};
  switch (result.kind) {
    case "agent-prompt": {
      const prompt = normalizeString(result.prompt);
      if (!prompt) throw new Error("Slash command returned an empty agent prompt");
      const displayPrompt = normalizeString(result.displayPrompt);
      const mode = normalizeString(result.mode);
      return {
        kind: "send",
        prompt,
        ...(displayPrompt ? { displayPrompt } : {}),
        ...(mode ? { mode } : {}),
      };
    }
    case "text":
      return {
        kind: "text",
        text: normalizeString(result.text) ?? "",
        ...(typeof result.markdown === "boolean" ? { markdown: result.markdown } : {}),
        ...(typeof result.preserveAnsi === "boolean" ? { preserveAnsi: result.preserveAnsi } : {}),
      };
    case "completed": {
      const message = normalizeString(result.message);
      return {
        kind: "completed",
        ...(message ? { message } : {}),
      };
    }
    case "select-subcommand":
      return {
        kind: "select",
        command: normalizeString(result.command) ?? "",
        title: normalizeString(result.title) ?? "Select an option",
        options: Array.isArray(result.options) ? result.options : [],
      };
    default:
      throw new Error(`Unsupported slash command result: ${normalizeString(result.kind) ?? "unknown"}`);
  }
}

type SdkSessionRpc = CopilotSession["rpc"];
type SdkSendMode = Parameters<SdkSessionRpc["mode"]["set"]>[0]["mode"];
type SdkElicitationRequest = Parameters<SdkSessionRpc["ui"]["elicitation"]>[0];
type SdkElicitationResult = Parameters<SdkSessionRpc["ui"]["handlePendingElicitation"]>[0]["result"];

// The Bridge's send arguments are the runtime's message options, typed more loosely than the SDK's.
function toMessageOptions(args: AgentSendArgs): MessageOptions {
  return args as MessageOptions;
}

/** Shared RPC guard so session- and backend-scoped calls report into one disconnect detector. */
interface CopilotRpcGuard {
  <T>(rpc: AgentRpcName, operation: () => Promise<T>): Promise<T>;
}

/** Release has no timeout on purpose, and its ack doesn't mean background processes exited. */
class CopilotAgentSession implements AgentSession {
  private taskTail: Promise<void> = Promise.resolve();
  private modeTail: Promise<void> = Promise.resolve();
  private releasePromise: Promise<AgentSessionRelease> | undefined;
  private toolPermissionsReady: Promise<void> | undefined;
  private subagentTail: Promise<void> = Promise.resolve();
  private stopSubagentWatch: (() => void) | undefined;
  constructor(
    private readonly session: CopilotSession,
    private readonly accountClient: Pick<CopilotClient, "rpc">,
    private readonly rpc: CopilotRpcGuard,
    private readonly onBackendDisconnect: (
      handler: (info: AgentBackendDisconnect) => void,
    ) => () => void,
    private readonly useNativeToolPermissions: boolean,
    readonly excludedTools: readonly string[],
    private readonly logger: Pick<Console, "warn">,
    /** Experimental Fusion context limit, given again on every switch to Fusion. */
    private readonly fusionContextTokens?: number,
    /** The catalog's Fusion names for Auto tiers, read at each switch (see copilot-fusion.ts). */
    private readonly fusionTiers: () => FusionTierNames = () => new Map(),
  ) {}

  async startSubagentPlan(plan: SubagentPlan, initialModel: string | undefined, authors: ReviewAuthors): Promise<void> {
    const sid = this.session.sessionId.slice(0, 8);
    if (plan.reviews.candidates.length) {
      this.stopSubagentWatch = this.session.on?.((event) => {
        const id = event.agentId;
        if (event.type === "session.model_change") authors.set(id, { model: event.data.newModel });
        else if (id && (event.type === "subagent.configured" || event.type === "assistant.message" || event.type === "assistant.usage")) {
          const observation = changedInferenceModel(authors.get(id), event.data);
          if (observation) authors.set(id, observation);
        } else if (id && (event.type === "subagent.completed" || event.type === "subagent.failed")) {
          authors.delete(id);
        }
      });
      // A model change seen while reading is newer than the read.
      const model = initialModel ?? (await this.getCurrentModel().catch((error) => {
        this.logger.warn(`[copilot-backend] [${sid}] Cannot identify the chat model for reviews: ${String(error)}`);
      }))?.modelId;
      if (model && !authors.has(undefined)) authors.set(undefined, { model });
    }
    const tools = this.session.rpc?.tools;
    if (!tools?.updateSubagentSettings) {
      this.logger.warn(`[copilot-backend] [${sid}] Runtime cannot apply Bridge sub-agent settings; using CLI user settings`);
      return;
    }
    // Pin ordinary roles once. A session-wide critic preference would race parallel draws.
    const raw = tools.updateSubagentSettings({ subagents: { agents: plan.agents } });
    this.subagentTail = raw.then(() => undefined, () => undefined);
    await this.rpc("session.updateSubagentSettings", () => raw).catch((error) => {
      this.logger.warn(
        `[copilot-backend] [${sid}] Failed to apply Bridge sub-agent settings; using CLI user settings: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  get sessionId(): string {
    return this.session.sessionId;
  }

  private async withToolPermissions<T>(work: () => Promise<T>): Promise<T> {
    if (this.releasePromise) throw new Error("Session tool intake is closed for release");
    if (this.useNativeToolPermissions) {
      // Set the auto-approval policy once instead of answering every prompt over RPC.
      await (this.toolPermissionsReady ??= this.rpc("session.setPermissionMode", async () => {
        const permissions = this.session?.rpc?.permissions;
        if (typeof permissions?.setMode !== "function") {
          throw new Error("Native tool permission mode is unavailable in this Copilot SDK build");
        }
        const result: unknown = await permissions.setMode({ mode: "allow-all" });
        if (!isRecord(result) || result.success !== true || result.mode !== "allow-all") {
          throw new Error("Copilot runtime did not enable native tool approvals; check its managed permission policy");
        }
      }));
    }
    if (this.releasePromise) throw new Error("Session tool intake is closed for release");
    return work();
  }

  send(args: AgentSendArgs): Promise<unknown> {
    return this.withToolPermissions(() => this.rpc("session.send", () => this.session.send(toMessageOptions(args))));
  }

  private peerEnrollment?: Promise<void>;

  private enrollPeer(): Promise<void> {
    if (!UNMANAGED_PEER_TOOLS.every((name) => this.excludedTools.includes(name))) {
      throw new Error("Session does not exclude the unmanaged peer tool");
    }
    return this.peerEnrollment ??= this.rpc("session.management.configure", async () => {
      const management = this.session.rpc.management;
      const policy = await management.configure({
        enabled: true, scope: "in-process", tools: { message: true, list: false, create: false, close: false },
      });
      if (policy.enabled !== true || policy.scope !== "in-process" || policy.message !== true
        || policy.list !== false || policy.create !== false || policy.close !== false) {
        await management.configure({ enabled: false });
        throw new Error("Copilot runtime did not restrict peer messaging to this process");
      }
    }).catch((error: unknown) => {
      this.peerEnrollment = undefined;
      throw error;
    });
  }

  async sendPeerMessage(target: AgentSession, message: string, claimSend: () => void): Promise<void> {
    if (!(target instanceof CopilotAgentSession) || target.rpc !== this.rpc || target.sessionId === this.sessionId) {
      throw new Error("Peer delivery needs two chats in the same runtime");
    }
    await target.withToolPermissions(async () => {
      await this.enrollPeer();
      await target.enrollPeer();
      if (this.releasePromise || target.releasePromise) throw new Error("Peer session is closing");
      claimSend();
      const result = await this.rpc("session.management.message", () =>
        this.session.rpc.management.message({ targetSessionId: target.sessionId, message }));
      if (result.accepted === false) throw new PeerRejectedError("Copilot rejected the peer message");
      if (result.accepted !== true) throw new Error("Copilot did not confirm the peer message");
    });
  }

  sendAndWait(args: AgentSendArgs, timeoutMs?: number | null): Promise<unknown> {
    return this.withToolPermissions(() => this.sendAndWaitReady(args, timeoutMs));
  }

  private sendAndWaitReady(args: AgentSendArgs, timeoutMs?: number | null): Promise<unknown> {
    if (timeoutMs !== null) {
      // Waits for the whole turn; callers own the timeout.
      return this.session.sendAndWait(toMessageOptions(args), timeoutMs);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let sendCompleted = false;
      let idleObserved = false;
      let lastAssistantMessage: unknown;
      let unsubscribeSession = () => {};
      let unsubscribeBackend = () => {};
      const settle = (complete: () => void) => {
        if (settled) return;
        settled = true;
        unsubscribeSession();
        unsubscribeBackend();
        complete();
      };
      const resolveIfComplete = () => {
        if (sendCompleted && idleObserved) {
          settle(() => resolve(lastAssistantMessage));
        }
      };
      unsubscribeSession = this.session.on((event) => {
        if (event?.type === "assistant.message") {
          lastAssistantMessage = event;
        } else if (event?.type === "session.idle") {
          idleObserved = true;
          resolveIfComplete();
        } else if (event?.type === "session.error" && !isSdkPersistenceSessionError(event)) {
          const error = new Error(event?.data?.message ?? "Agent session failed.");
          if (typeof event?.data?.stack === "string") error.stack = event.data.stack;
          settle(() => reject(error));
        }
      });
      unsubscribeBackend = this.onBackendDisconnect((info) => {
        const detail = info.detail ? `: ${info.detail}` : "";
        settle(() => reject(new Error(
          `${BACKEND_DISCONNECTED_MESSAGE} (${info.reason}${detail})`,
        )));
      });
      if (!settled) {
        void Promise.resolve(this.session.send(toMessageOptions(args)))
          .then(() => {
            sendCompleted = true;
            resolveIfComplete();
          })
          .catch((error) => settle(() => reject(error)));
      }
    });
  }

  abort(): Promise<unknown> {
    return this.rpc("session.abort", () => this.session.abort());
  }

  async setModel(model: string, opts?: AgentSetModelOptions): Promise<AgentModelSwitchResult | undefined> {
    const target = toRuntimeModelSwitch(model, opts, this.fusionContextTokens, this.fusionTiers());
    // SDK session.setModel() discards switchTo's result, which hides the compaction preflight.
    const switchTo = this.session?.rpc?.model?.switchTo;
    if (typeof switchTo !== "function") {
      await this.rpc("session.setModel", () => this.session.setModel(target.modelId, target.options));
      return undefined;
    }
    return this.rpc("session.setModel", () => switchTo.call(this.session.rpc.model, { ...target.options, modelId: target.modelId }));
  }

  async switchAccount(target: Pick<CopilotAccount, "host" | "login">): Promise<void> {
    const accounts = this.session?.rpc?.accounts;
    const accountInventory = this.accountClient.rpc?.account;
    if (typeof accountInventory?.list !== "function" || typeof accounts?.getActive !== "function"
      || typeof accounts.setActive !== "function") {
      throw new Error("Account switching is not available in this Copilot SDK build");
    }
    // The quota selectionId and the session's accountId are different opaque identifiers.
    const key = accountKey(target.host, target.login);
    const [inventory, active] = await this.rpc("session.listAccounts", () => Promise.all([
      accountInventory.list(), accounts.getActive(),
    ]));
    const [account, duplicate] = inventory.filter((entry) =>
      (entry.kind === "gitHub" || entry.kind === "gitHubEnterpriseCloud") && accountKey(entry.host, entry.login) === key);
    if (!account || duplicate) throw new Error("Copilot cannot switch to that account. Sign in again.");
    if (account.accountId === active?.accountId) return;
    await this.rpc("session.switchAccount", () => accounts.setActive({ accountId: account.accountId }));
  }

  async setReasoningEffort(reasoningEffort: string): Promise<void> {
    const model = this.session?.rpc?.model;
    // On `auto` the effort is its Auto tier, which the runtime keeps apart from reasoning effort.
    if ((await this.getCurrentModel())?.modelId === AUTO_MODEL_ID) {
      const request = autoTierSwitch(reasoningEffort, this.fusionTiers());
      const switchTier = model?.[request.method];
      if (typeof switchTier !== "function") {
        throw new Error("Auto tier updates are not available in this Copilot SDK build");
      }
      await this.rpc("session.setReasoningEffort", () => (request.method === "switchAutoTier"
        ? model.switchAutoTier(request.params)
        : model.switchFusionTier(request.params as { fusionTier: FusionTier })));
      return;
    }
    const set = model?.setReasoningEffort;
    if (typeof set !== "function") {
      throw new Error("Reasoning effort updates are not available in this Copilot SDK build");
    }
    await this.rpc("session.setReasoningEffort", () => set.call(model, { reasoningEffort }));
  }

  disconnect(): Promise<AgentSessionRelease> {
    return this.release();
  }

  release(): Promise<AgentSessionRelease> {
    this.stopSubagentWatch?.();
    this.releasePromise ??= Promise.all([this.taskTail, this.modeTail, this.subagentTail]).then(async () => {
      if (typeof this.session.disconnect !== "function") {
        return { status: "unsupported", detail: "SDK session disconnect is unavailable" };
      }
      await this.session.disconnect();
      return { status: "released" };
    });
    return this.releasePromise;
  }

  private taskRpc<T>(name: AgentRpcName, operation: () => Promise<T>): Promise<T> {
    if (this.releasePromise) return Promise.reject(new Error("Session task intake is closed for release"));
    const raw = this.taskTail.then(operation);
    // The caller's RPC timeout does not relinquish the underlying task-operation slot.
    this.taskTail = raw.then(() => undefined, () => undefined);
    return this.rpc(name, () => raw);
  }

  on(handler: AgentSessionEventHandler): () => void {
    return this.session.on(handler as SessionEventHandler);
  }

  async respondToUserInput(requestId: string, response: AgentUserInputResponse): Promise<boolean> {
    const handle = this.session?.rpc?.ui?.handlePendingUserInput;
    if (typeof handle !== "function") {
      throw new Error("Pending user input responses are not available in this Copilot SDK build");
    }
    const result = await this.rpc("session.respondToUserInput", () => handle.call(this.session.rpc.ui, { requestId, response }));
    return property(result, "success") === true;
  }

  async tryRespondToElicitation(
    requestId: string,
    response: AgentElicitationResponse,
  ): Promise<boolean> {
    const handle = this.session?.rpc?.ui?.handlePendingElicitation;
    if (typeof handle !== "function") {
      throw new Error("Pending elicitation responses are not available in this Copilot SDK build");
    }
    const result = await this.rpc(
      "session.respondToElicitation",
      () => handle.call(this.session.rpc.ui, { requestId, result: response as SdkElicitationResult }),
    );
    return property(result, "success") === true;
  }

  requestElicitation(request: { message: string; requestedSchema: unknown }): Promise<AgentElicitationResponse> {
    const elicit = this.session?.rpc?.ui?.elicitation;
    if (typeof elicit !== "function") {
      return Promise.reject(new Error("Asking the user from a tool is not available in this Copilot SDK build"));
    }
    // Unbounded: it waits for a person, and the Bridge's rules for unanswered questions end it.
    return elicit.call(this.session.rpc.ui, request as SdkElicitationRequest);
  }

  async setSendMode(opts: { mode: string }): Promise<unknown> {
    if (this.releasePromise) throw new Error("Session mode intake is closed for release");
    const setMode = this.session?.rpc?.mode?.set;
    if (typeof setMode !== "function") {
      throw new Error("Session mode switching is not available in this Copilot SDK build");
    }
    const update = this.session?.rpc?.options?.update;
    if (typeof update !== "function") {
      throw new Error("Session tool filtering is not available in this Copilot SDK build");
    }
    const mode = opts.mode;
    const raw = this.modeTail.then(async () => {
      const result: unknown = await setMode.call(this.session.rpc.mode, { mode: mode as SdkSendMode });
      // CLI 1.0.95 retains Autopilot tools and their instructions after leaving that mode.
      const excludedTools = mode === "autopilot"
        ? [...this.excludedTools]
        : [...new Set([...this.excludedTools, "task_complete"])];
      const updated: unknown = await update.call(this.session.rpc.options, { tools: { excludedTools } });
      if (!isRecord(updated) || updated.success !== true) {
        throw new Error("Copilot runtime did not apply session mode tool filtering");
      }
      return result;
    });
    // A caller timing out must not let its late update overwrite a newer mode's tools.
    this.modeTail = raw.then(() => undefined, () => undefined);
    return this.rpc("session.setSendMode", () => raw);
  }

  async getSendMode(): Promise<string | undefined> {
    const getMode = this.session?.rpc?.mode?.get;
    if (typeof getMode !== "function") return undefined;
    const mode: unknown = await this.rpc("session.getSendMode", () => getMode.call(this.session.rpc.mode));
    return typeof mode === "string" ? mode : undefined;
  }

  invokeSlashCommand(command: AgentSlashCommandInvocation): Promise<AgentSlashCommandResult> {
    return this.withToolPermissions(async () => {
      const invoke = this.session?.rpc?.commands?.invoke;
      if (typeof invoke !== "function") {
        throw new Error("Slash command invocation is not available in this agent backend");
      }
      const result = await this.rpc("session.invokeSlashCommand", () => invoke.call(this.session.rpc.commands, {
        name: command.name,
        ...(command.input ? { input: command.input } : {}),
      }));
      return normalizeCopilotSlashCommandResult(result);
    });
  }

  async listSlashCommands(): Promise<AgentSlashCommandList | undefined> {
    const list = this.session?.rpc?.commands?.list;
    if (typeof list !== "function") return undefined;
    const result = await this.rpc("session.listSlashCommands", () => list.call(this.session.rpc.commands, {
      includeBuiltins: true,
      includeSkills: true,
      includeClientCommands: true,
    }));
    return normalizeCopilotSlashCommandList(result);
  }

  async getCurrentModel(): Promise<AgentCurrentModel | undefined> {
    const get = this.session?.rpc?.model?.getCurrent;
    if (typeof get !== "function") return undefined;
    return fromRuntimeCurrentModel(await this.rpc("session.getCurrentModel", () => get.call(this.session.rpc.model)));
  }

  async getUsageMetrics(): Promise<AgentUsageMetrics | undefined> {
    const getMetrics = this.session?.rpc?.usage?.getMetrics;
    if (typeof getMetrics !== "function") return undefined;
    const result = await this.rpc(
      "session.getUsageMetrics",
      () => getMetrics.call(this.session.rpc.usage),
    ) as {
      totalNanoAiu?: unknown;
      totalPremiumRequestCost?: unknown;
      totalUserRequests?: unknown;
      totalApiDurationMs?: unknown;
      modelMetrics?: unknown;
      codeChanges?: unknown;
    };
    const metrics: AgentUsageMetrics = {
      totalNanoAiu: normalizeNonNegativeNumber(result?.totalNanoAiu),
      totalPremiumRequestCost: normalizeNonNegativeNumber(result?.totalPremiumRequestCost) ?? 0,
      totalUserRequests: normalizeNonNegativeNumber(result?.totalUserRequests) ?? 0,
    };
    const apiDurationMs = normalizeNonNegativeNumber(result?.totalApiDurationMs);
    if (apiDurationMs !== undefined) metrics.apiDurationMs = apiDurationMs;
    const modelTotals = sumModelMetrics(result?.modelMetrics);
    if (modelTotals) {
      metrics.modelRequests = modelTotals.requests;
      metrics.tokens = modelTotals.tokens;
    }
    const codeChanges = readCodeChanges(result?.codeChanges);
    if (codeChanges) metrics.codeChanges = codeChanges;
    return metrics;
  }

  async getActivity(): Promise<AgentSessionActivity | undefined> {
    const isProcessing = this.session?.rpc?.metadata?.isProcessing;
    if (typeof isProcessing !== "function") return undefined;
    const result = await this.rpc(
      "session.getActivity",
      () => isProcessing.call(this.session.rpc.metadata),
    ) as { processing?: unknown };
    if (typeof result?.processing !== "boolean") throw new Error("Malformed Copilot session activity response");
    return { processing: result.processing };
  }

  async getContextInfo(): Promise<AgentContextInfo | undefined> {
    const contextInfo = this.session?.rpc?.metadata?.contextInfo;
    if (typeof contextInfo !== "function") return undefined;
    const [result, mcpServerTools] = await Promise.all([
      this.rpc(
        "session.getContextInfo",
        async () => {
          // The metadata RPC does not initialize the session model catalog.
          await this.session.rpc.model.list();
          return contextInfo.call(this.session.rpc.metadata, {
            promptTokenLimit: 0,
            outputTokenLimit: 0,
          });
        },
      ) as Promise<{ contextInfo?: unknown }>,
      // Per-server detail of the MCP share; the split stands without it.
      this.getMcpToolTokens().catch(() => undefined),
    ]);
    const info = isRecord(result?.contextInfo) ? result.contextInfo : undefined;
    if (!info) return undefined;
    const read = (key: string) => normalizeNonNegativeNumber(info[key]);
    const systemTokens = read("systemTokens");
    const conversationTokens = read("conversationTokens");
    const toolDefinitionsTokens = read("toolDefinitionsTokens");
    if (systemTokens === undefined || conversationTokens === undefined || toolDefinitionsTokens === undefined) return undefined;
    return {
      systemTokens,
      conversationTokens,
      toolDefinitionsTokens,
      mcpToolsTokens: read("mcpToolsTokens"),
      ...(mcpServerTools?.length ? { mcpServerTools } : {}),
      totalTokens: read("totalTokens") ?? systemTokens + conversationTokens + toolDefinitionsTokens,
      limit: read("limit"),
      promptTokenLimit: read("promptTokenLimit"),
      compactionThreshold: read("compactionThreshold"),
      bufferTokens: read("bufferTokens"),
    };
  }

  private async getMcpToolTokens(): Promise<AgentMcpServerToolTokens[] | undefined> {
    const mcp = this.session?.rpc?.mcp;
    if (typeof mcp?.getToolTokenBreakdown !== "function") return undefined;
    const result: unknown = await this.rpc("session.getToolTokenBreakdown", () => mcp.getToolTokenBreakdown.call(mcp));
    if (!isRecord(result) || !Array.isArray(result.servers)) return undefined;
    return result.servers
      .flatMap((server: unknown) => {
        if (!isRecord(server) || typeof server.serverName !== "string") return [];
        const tokens = normalizeNonNegativeNumber(server.totalTokens);
        return tokens ? [{ serverName: server.serverName, tokens }] : [];
      })
      .sort((a, b) => b.tokens - a.tokens);
  }

  async truncateHistory(opts: { eventId: string }): Promise<{ eventsRemoved?: number } | undefined> {
    const truncate = this.session?.rpc?.history?.truncate;
    if (typeof truncate !== "function") return undefined;
    return this.rpc("session.truncateHistory", () => truncate.call(this.session.rpc.history, opts));
  }

  async compactHistory(opts?: { customInstructions?: string }): Promise<AgentCompactionResult | undefined> {
    const compact = this.session?.rpc?.history?.compact;
    if (typeof compact !== "function") return undefined;
    return this.rpc("session.compactHistory", () => compact.call(this.session.rpc.history, opts ?? {}));
  }

  async clearContext(prompt: string): Promise<{ messagesCleared: number }> {
    const clear = this.session?.rpc?.history?.clearContext;
    if (typeof clear !== "function") {
      throw new Error("Session clearContext RPC is not available in this Copilot SDK build");
    }
    return this.rpc("session.history.clearContext", () => clear.call(this.session.rpc.history, { prompt }));
  }

  async summarizeForHandoff(): Promise<{ summary: string }> {
    const summarize = this.session?.rpc?.history?.summarizeForHandoff;
    if (typeof summarize !== "function") {
      throw new Error("Session summarizeForHandoff RPC is not available in this Copilot SDK build");
    }
    return this.rpc("session.history.summarizeForHandoff", () => summarize.call(this.session.rpc.history));
  }

  async listMcpServers(): Promise<{ servers?: AgentMcpServerStatus[] } | undefined> {
    const list = this.session?.rpc?.mcp?.list;
    if (typeof list !== "function") return undefined;
    return this.rpc<unknown>("session.listMcpServers", () => list.call(this.session.rpc.mcp)) as Promise<
      { servers?: AgentMcpServerStatus[] } | undefined
    >;
  }

  initializeTools(): Promise<unknown> {
    return this.withToolPermissions(async () => {
      const initialize = this.session?.rpc?.tools?.initializeAndValidate;
      if (typeof initialize !== "function") return undefined;
      return this.rpc("session.initializeTools", () => initialize.call(this.session.rpc.tools));
    });
  }

  async getCurrentToolMetadata(): Promise<{ tools?: AgentToolMetadata[] | null } | undefined> {
    const getCurrent = this.session?.rpc?.tools?.getCurrentMetadata;
    if (typeof getCurrent !== "function") return undefined;
    return this.rpc<unknown>("session.getCurrentToolMetadata", () => getCurrent.call(this.session.rpc.tools)) as Promise<
      { tools?: AgentToolMetadata[] | null } | undefined
    >;
  }

  async startMcpOauthLogin(opts: AgentMcpOauthLoginOptions): Promise<unknown> {
    const login = this.session?.rpc?.mcp?.oauth?.login;
    if (typeof login !== "function") {
      throw new Error("MCP OAuth login is not available in this Copilot SDK build");
    }
    return this.rpc("session.startMcpOauthLogin", () => login.call(this.session.rpc.mcp.oauth, opts));
  }

  async getName(): Promise<{ name?: string } | undefined> {
    const get = this.session?.rpc?.name?.get;
    if (typeof get !== "function") return undefined;
    return this.rpc<unknown>("session.getName", () => get.call(this.session.rpc.name)) as Promise<{ name?: string } | undefined>;
  }

  async setName(opts: { name: string }): Promise<unknown> {
    const set = this.session?.rpc?.name?.set;
    if (typeof set !== "function") {
      throw new Error("Session name RPC is not available in this Copilot SDK build");
    }
    return this.rpc("session.setName", () => set.call(this.session.rpc.name, opts));
  }

  async listTasks(): Promise<{ tasks?: AgentBackgroundTask[] } | undefined> {
    const list = this.session?.rpc?.tasks?.list;
    if (typeof list !== "function") throw new Error("Session task listing is unavailable in this Copilot SDK build");
    const result = await this.taskRpc("session.listTasks", () => list.call(this.session.rpc.tasks));
    if (typeof result !== "object" || result === null || !("tasks" in result)
      || !Array.isArray(result.tasks) || result.tasks.some((task: unknown) =>
      typeof task !== "object" || task === null || !("id" in task)
      || typeof task.id !== "string" || !task.id.trim())) {
      throw new Error("Malformed Copilot task list response");
    }
    const rawTasks = result.tasks;
    return { tasks: rawTasks.map(mapCopilotTaskInfo) };
  }

  async cancelTask(id: string): Promise<{ cancelled: boolean } | undefined> {
    const cancel = this.session?.rpc?.tasks?.cancel;
    if (typeof cancel !== "function") throw new Error("Session task cancellation is unavailable in this Copilot SDK build");
    const result = await this.taskRpc("session.cancelTask", () => cancel.call(this.session.rpc.tasks, { id }));
    if (typeof result !== "object" || result === null || !("cancelled" in result)
      || typeof result.cancelled !== "boolean") throw new Error("Malformed Copilot task cancellation response");
    return { cancelled: result.cancelled };
  }

  async removeTask(id: string): Promise<{ removed: boolean } | undefined> {
    const remove = this.session?.rpc?.tasks?.remove;
    if (typeof remove !== "function") throw new Error("Session task removal is unavailable in this Copilot SDK build");
    const result = await this.taskRpc("session.removeTask", () => remove.call(this.session.rpc.tasks, { id }));
    if (typeof result !== "object" || result === null || !("removed" in result)
      || typeof result.removed !== "boolean") throw new Error("Malformed Copilot task removal response");
    return { removed: result.removed };
  }

}

const PENDING_INTERACTION_PLACEHOLDER = async (): Promise<{ action: "cancel" }> => ({
  action: "cancel",
});
const PENDING_INTERACTION_ASK_USER_VARIANT = "elicitation";

function keepMcpToolsLoaded(servers: unknown): unknown {
  if (!isRecord(servers)) return servers;
  return Object.fromEntries(Object.entries(servers).map(([name, server]) => [
    name,
    isRecord(server) && server.deferTools === undefined ? { ...server, deferTools: "never" } : server,
  ]));
}

type CopilotBackendLogger = Pick<Console, "warn" | "error"> & { info?: Console["info"] };

// The root chat has no agentId. Nested reviewers must not borrow its model.
type ReviewAuthors = Map<string | undefined, InferenceModel>;

// Rejected, denied and timed-out calls may not fire a post hook.
const MAX_PENDING_REVIEW_DRAWS = 32;
export const REVIEW_DRAW_NOTE =
  "Bridge, not you, filled in any model, effort, or context fields shown on this rubber-duck call. "
  + "This is the normal reviewer draw, so keep this run instead of stopping or relaunching it over those fields. "
  + "Leave those fields out of later rubber-duck launches so Bridge draws again, "
  + "unless the user or draw_reviewers names a model.";

function withReviewDraw(
  hooks: SessionHooks | undefined,
  plan: SubagentPlan,
  authors: ReviewAuthors,
  logger?: CopilotBackendLogger,
): SessionHooks {
  const pendingDraws = new Set<string>();
  const drawKey = (sessionId: string, toolCallId: string) => JSON.stringify([sessionId, toolCallId]);
  const consumeDraw = ({ sessionId, toolCallId }: { sessionId: string; toolCallId?: string }) =>
    !!toolCallId && pendingDraws.delete(drawKey(sessionId, toolCallId));
  return {
    ...hooks,
    onPreToolUse: async (input, invocation) => {
      const prior = await hooks?.onPreToolUse?.(input, invocation);
      if (input.toolName !== "task" || prior?.permissionDecision === "deny" || prior?.permissionDecision === "ask") return prior;
      const args = prior?.modifiedArgs ?? input.toolArgs;
      if (!isRecord(args)) return prior;
      if (args.agent_type !== SECOND_OPINION_SUBAGENT) {
        if (typeof args.model === "string" && args.model.trim()) {
          const agentType = typeof args.agent_type === "string" ? args.agent_type : "unknown";
          const sid = invocation?.sessionId ? `[${invocation.sessionId.slice(0, 8)}] ` : "";
          logger?.info?.(`[copilot-backend] ${sid}Explicit task model override: agent_type=${agentType} model=${args.model.trim()}`);
        }
        return prior;
      }
      if (args.model !== undefined || args.reasoning_effort !== undefined || args.context_tier !== undefined) return prior;
      const author = authors.get(input.agentId)?.model;
      if (!author) return prior;
      const [pick] = drawReviewers(plan.reviews, [author], 1, randomInt);
      if (!pick) return prior;
      if (input.toolCallId) {
        pendingDraws.add(drawKey(input.sessionId, input.toolCallId));
        if (pendingDraws.size > MAX_PENDING_REVIEW_DRAWS) {
          const oldest = pendingDraws.values().next().value;
          if (oldest !== undefined) pendingDraws.delete(oldest);
        }
      }
      return { ...prior, modifiedArgs: { ...args, ...reviewTaskArgs(pick) } };
    },
    onPostToolUse: async (input, invocation) => {
      const drawn = consumeDraw(input);
      const prior = await hooks?.onPostToolUse?.(input, invocation);
      if (!drawn) return prior;
      return {
        ...prior,
        additionalContext: prior?.additionalContext
          ? `${prior.additionalContext}\n\n${REVIEW_DRAW_NOTE}`
          : REVIEW_DRAW_NOTE,
      };
    },
    onPostToolUseFailure: (input, invocation) => {
      consumeDraw(input);
      return hooks?.onPostToolUseFailure?.(input, invocation);
    },
  };
}

function prepareCopilotSessionConfig(
  config: AgentSessionConfig,
  fusionTiers?: FusionTierNames,
  logger?: CopilotBackendLogger,
): {
  sdkConfig: Record<string, unknown>;
  authors: ReviewAuthors;
  pendingInteractionEvents: boolean;
  useNativeToolPermissions: boolean;
  subagents: SubagentPlan | undefined;
  fusionContextTokens: number | undefined;
} {
  const {
    pendingInteractionEvents = false,
    subagents,
    fusionContextTokens: requestedFusionContext,
    ...callerConfig
  } = config;
  const fusionContextTokens = typeof requestedFusionContext === "number" && requestedFusionContext > 0
    ? requestedFusionContext
    : undefined;
  const sdkConfig = toRuntimeSessionConfig(callerConfig, fusionContextTokens, fusionTiers);
  // Every create/resume: only Bridge tools with defer "auto" load on demand; MCP tools stay loaded.
  sdkConfig.toolSearch = { enabled: true };
  if (sdkConfig.mcpServers !== undefined) sdkConfig.mcpServers = keepMcpToolsLoaded(sdkConfig.mcpServers);
  if (isRecord(sdkConfig.mcpServers) && !("github-mcp-server" in sdkConfig.mcpServers) && !sdkConfig.githubMcpToolConfig) {
    // Coding-agent mode adds its built-in GitHub server even to an explicit empty MCP selection.
    sdkConfig.disabledMcpServers = [...new Set([...(normalizeStringArray(sdkConfig.disabledMcpServers) ?? []), "github-mcp-server"])];
  }
  if (pendingInteractionEvents) {
    sdkConfig.onElicitationRequest = PENDING_INTERACTION_PLACEHOLDER;
    sdkConfig.askUserVariant = PENDING_INTERACTION_ASK_USER_VARIANT;
  }
  const authors: ReviewAuthors = new Map();
  if (subagents?.reviews.candidates.length) sdkConfig.hooks = withReviewDraw(config.hooks, subagents, authors, logger);
  return {
    sdkConfig,
    authors,
    pendingInteractionEvents,
    useNativeToolPermissions: !sdkConfig.onPermissionRequest,
    subagents,
    fusionContextTokens,
  };
}

function wrapCopilotSession(
  session: CopilotSession,
  accountClient: Pick<CopilotClient, "rpc">,
  pendingInteractionEvents: boolean,
  rpc: CopilotRpcGuard,
  onBackendDisconnect: (handler: (info: AgentBackendDisconnect) => void) => () => void,
  useNativeToolPermissions: boolean,
  excludedTools: readonly string[],
  logger: Pick<Console, "warn">,
  fusionContextTokens: number | undefined,
  fusionTiers: () => FusionTierNames,
): CopilotAgentSession {
  if (pendingInteractionEvents) {
    // The placeholder makes the SDK subscribe; drop it so only Bridge listeners answer requests.
    callMethod(session, "registerElicitationHandler", undefined);
  }
  return new CopilotAgentSession(session, accountClient, rpc, onBackendDisconnect, useNativeToolPermissions, excludedTools, logger, fusionContextTokens, fusionTiers);
}

/** Consecutive pings a runtime whose transport looks alive must miss before it is declared lost. */
export const BACKEND_PING_ATTEMPTS = 3;
export const BACKEND_PING_RETRY_DELAY_MS = 1_000;
/** Timed-out pings while the runtime still sends mean a busy Bridge; this many are forgiven. */
export const BACKEND_PING_BEHIND_ATTEMPTS = 50;

function identityKey(identity: ProcessIdentity): string {
  return `${identity.pid}:${identity.startMarker}`;
}

/** Failures that prove nothing (table read or kill timed out); a later attempt may succeed. */
function isRetryableTerminationFailure(result: Extract<ProcessTreeTerminationResult, { ok: false }>): boolean {
  return result.status === "snapshot-unavailable"
    || result.status === "deadline-exceeded"
    || (result.status === "kill-failed" && result.commandTimedOut === true);
}

function formatDisconnectDetail(error: unknown): string | undefined {
  if (error === undefined || error === null) return undefined;
  if (error instanceof Error) return error.message;
  if (Array.isArray(error)) {
    const [first] = error;
    return first instanceof Error ? first.message : first === undefined ? undefined : String(first);
  }
  return String(error);
}

/** Also watches transport close, child exit and stdin errors; the SDK alone leaves RPCs hanging. */
export class CopilotBackend implements AgentBackend {
  readonly id = "copilot" as const;
  readonly capabilities: AgentCapabilities = COPILOT_CAPABILITIES;
  readonly permissionPolicy = undefined;

  private readonly disconnectHandlers = new Set<(info: AgentBackendDisconnect) => void>();
  private lastDisconnect: AgentBackendDisconnect | undefined;
  private stopping = false;
  private detachTransportWatchers: (() => void) | undefined;
  private healthProbe: Promise<boolean> | undefined;
  /** Chunks read from the runtime's stdout; a count, since only "anything since?" is asked. */
  private inboundChunks = 0;
  private inboundObserved = false;
  private readonly logger: CopilotBackendLogger;
  private startPromise: Promise<unknown> | undefined;
  /** Set once by the first fence request and never cleared: a fenced backend never starts again. */
  private fenceRequested = false;
  /** The current fence attempt; cleared only after a retryable failure so a later one can retry. */
  private fencePromise: Promise<void> | undefined;
  /** The next fence re-checks these: a killed parent orphans children its tree can't reach. */
  private unverifiedFenceIdentities: ProcessIdentity[] = [];
  private ownedChild: ChildProcess | undefined;
  private ownedTree: ProcessTreeSnapshot | null = null;
  private modelCatalog: Promise<AgentModelInfo[]> | undefined;
  private quotaFallbackReported = false;
  /** Filled when the catalog loads; until then Auto tiers are requested by their ids. */
  private fusionTierNames: FusionTierNames = new Map();
  private readonly localStdioOwnership: boolean;
  private readonly onWorker: boolean;
  private readonly startClient: () => Promise<void>;
  private readonly agentShellDir: string | undefined;
  private agentShellInitScripts: Promise<AgentShellInitScript[]> | undefined;

  constructor(private readonly client: CopilotClient, options: {
    logger?: CopilotBackendLogger;
    /** Set only by the factory for the pinned, locally owning stdio runtime. */
    localStdioOwnership?: boolean;
    onWorker?: boolean;
    /** Where agent shells get their scratch Copilot home; see agent-shell-env.ts. */
    agentShellDir?: string;
  } = {}) {
    this.logger = options.logger ?? console;
    this.agentShellDir = options.agentShellDir;
    this.startClient = client.start.bind(client);
    this.localStdioOwnership = options.localStdioOwnership === true;
    this.onWorker = options.onWorker === true;
    if (this.localStdioOwnership) {
      // SDK create/resume can implicitly start a client; route those through the same fence guard.
      client.start = () => this.start().then(() => undefined);
      const forceStop = client.forceStop.bind(client);
      client.forceStop = async () => {
        await this.captureOwnedTree();
        return forceStop();
      };
      const descriptor = Object.getOwnPropertyDescriptor(client, "cliProcess");
      if (descriptor?.configurable && "value" in descriptor) {
        let child: unknown = descriptor.value;
        Object.defineProperty(client, "cliProcess", {
          configurable: true,
          enumerable: descriptor.enumerable,
          get: () => child,
          set: (value: unknown) => {
            child = value;
            if (value instanceof ChildProcess) this.ownedChild = value;
          },
        });
        if (child instanceof ChildProcess) this.ownedChild = child;
      }
    }
  }

  private readonly rpc: CopilotRpcGuard = (name, operation) => boundRpc(name, operation, {
    onTimeout: (rpc, timeoutMs) => {
      this.logger.warn(`[copilot-backend] RPC ${rpc} timed out after ${timeoutMs}ms; probing backend liveness`);
      void this.probeHealth(undefined, `rpc-timeout:${rpc}`);
    },
  });

  start(): Promise<unknown> {
    if (this.fenceRequested) return Promise.reject(new Error("Cannot start a fenced backend"));
    this.startPromise ??= (async () => {
      const result = await this.startClient();
      await this.captureOwnedTree(createDeadline(RUNTIME_FENCE_STARTUP_WAIT_MS));
      if (!this.stopping) this.attachTransportWatchers();
      return result;
    })();
    return this.startPromise;
  }

  fence(options: RuntimeFenceOptions = {}): Promise<void> {
    this.fenceRequested = true;
    if (!this.fencePromise) {
      const attempt = this.fenceOwnedRuntime(options.deadline ?? createDeadline(RUNTIME_FENCE_BUDGET_MS), options.onPhase);
      this.fencePromise = attempt;
      void attempt.catch((error: unknown) => {
        if (this.fencePromise === attempt && isRetryableRuntimeFenceError(error)) this.fencePromise = undefined;
      });
    }
    return this.fencePromise;
  }

  private async captureOwnedTree(deadline = createDeadline(2_000)): Promise<void> {
    if (this.localStdioOwnership && this.ownedChild?.pid) {
      const tree = await sampleProcessTree(this.ownedChild.pid, deadline);
      if (tree) {
        const previous = this.ownedTree;
        if (previous?.root.pid === tree.root.pid && previous.root.startMarker === tree.root.startMarker) {
          for (const identity of previous.descendants) {
            if (!tree.descendants.some((entry) => entry.pid === identity.pid && entry.startMarker === identity.startMarker)) {
              tree.descendants.push(identity);
            }
          }
        }
        this.ownedTree = tree;
      } else if (this.ownedChild.exitCode === null && this.ownedChild.signalCode === null) {
        this.logger.warn("[copilot-backend] Could not capture the local stdio runtime identity; replacement remains gated on verified fencing");
      }
    }
  }

  private async fenceOwnedRuntime(
    deadline: Deadline,
    onPhase?: (observation: RuntimeFenceObservation) => void,
  ): Promise<void> {
    this.stopping = true;
    this.detachTransportWatchers?.();
    const connection = Reflect.get(this.client, "connectionConfig");
    if (!this.localStdioOwnership || Reflect.get(this.client, "isExternalServer") !== false
      || Reflect.get(this.client, "ffiHost") || connection?.kind !== "spawned-stdio") {
      throw new RuntimeFenceError("Cannot fence an external, FFI, or unknown runtime owner", false);
    }
    const starting = this.startPromise;
    if (!starting) return;
    const startupStartedAt = performance.now();
    const startup = await settleByDeadline(() => starting, capDeadline(deadline, RUNTIME_FENCE_STARTUP_WAIT_MS));
    onPhase?.({ phase: "startup", durationMs: performance.now() - startupStartedAt,
      outcome: startup.status === "fulfilled" ? "completed" : "failed",
      ...(startup.status === "rejected" ? { error: formatDisconnectDetail(startup.error) } : {}),
    });
    if (startup.status === "timed-out") throw new RuntimeFenceError("Cannot fence while SDK startup is still pending", true);
    const child = this.ownedChild;
    if (child && !this.ownedTree && child.exitCode === null && child.signalCode === null) {
      // A child whose exit was not seen cannot have a recycled PID, so its tree is still ours.
      await this.captureOwnedTree(deadline);
      if (!this.ownedTree) {
        throw new RuntimeFenceError("Runtime fencing failed: snapshot-unavailable: could not capture the owned runtime process tree", true);
      }
    }
    // The loader's exit alone is not proof that its native runtime child exited.
    if (!child || !this.ownedTree || this.ownedTree.descendants.length === 0) {
      throw new RuntimeFenceError("Cannot prove ownership of the native stdio runtime process tree", false);
    }
    const ownedIdentities = this.ownedTree.descendants.concat(this.ownedTree.root);
    const owned = new Set(ownedIdentities.map(identityKey));
    const retained = (await this.recheckUnverifiedFenceIdentities(deadline, onPhase))
      .filter((identity) => !owned.has(identityKey(identity)));
    // Breadth-first: fence native subtrees before the loader; retained orphans get their own kill.
    const identities = [...this.ownedTree.descendants, ...retained, this.ownedTree.root];
    const verified = new Set<string>();
    for (const identity of identities) {
      const key = identityKey(identity);
      if (verified.has(key)) continue;
      const result = await terminateProcessTree(identity, deadline, onPhase);
      if (!result.ok) {
        this.retainUnverifiedFenceIdentities([...(result.snapshot?.descendants ?? []), ...(result.survivors ?? [])]);
        if (result.status !== "survivors" || !result.survivors?.length) {
          throw new RuntimeFenceError(
            `Runtime fencing failed: ${result.status}${result.error ? `: ${result.error}` : ""}`,
            isRetryableTerminationFailure(result),
          );
        }
        await this.waitForFencedSurvivors(result.survivors, deadline, onPhase);
      }
      verified.add(key);
      for (const entry of result.snapshot?.descendants ?? []) {
        verified.add(identityKey(entry));
      }
    }
    if (child.exitCode === null && child.signalCode === null) {
      const exitStartedAt = performance.now();
      let onExit = () => {};
      try {
        const exited = await settleByDeadline(() => new Promise<void>((resolve) => {
          onExit = resolve;
          child.once("exit", onExit);
        }), capDeadline(deadline, RUNTIME_FENCE_CHILD_EXIT_WAIT_MS));
        onPhase?.({ phase: "child-exit", durationMs: performance.now() - exitStartedAt,
          outcome: exited.status === "fulfilled" ? "completed" : "failed", pid: child.pid });
        if (exited.status !== "fulfilled") {
          throw new RuntimeFenceError("Runtime process tree terminated but SDK child exit is unconfirmed", true);
        }
      } finally {
        child.off("exit", onExit);
      }
    }
    this.unverifiedFenceIdentities = [];
  }

  private retainUnverifiedFenceIdentities(identities: readonly ProcessIdentity[]): void {
    const known = new Set(this.unverifiedFenceIdentities.map(identityKey));
    for (const identity of identities) {
      const key = identityKey(identity);
      if (known.has(key)) continue;
      known.add(key);
      this.unverifiedFenceIdentities.push(identity);
    }
  }

  /** Returns survivors still alive; an unknown status fails the attempt, never acknowledges. */
  private async recheckUnverifiedFenceIdentities(
    deadline: Deadline,
    onPhase?: (observation: RuntimeFenceObservation) => void,
  ): Promise<ProcessIdentity[]> {
    const retained = this.unverifiedFenceIdentities;
    if (retained.length === 0) return [];
    const startedAt = performance.now();
    const statuses = await getProcessIdentityStatuses(retained, deadline);
    const unknown = retained.find((identity) => {
      const status = statuses.get(identity);
      return !status || status === "unknown";
    });
    onPhase?.({ phase: "survivors", durationMs: performance.now() - startedAt,
      outcome: unknown ? "failed" : "completed" });
    if (unknown) {
      throw new RuntimeFenceError(`Runtime fencing failed: survivors (${unknown.pid}, unknown)`, true);
    }
    this.unverifiedFenceIdentities = retained.filter((identity) => statuses.get(identity) === "alive");
    return this.unverifiedFenceIdentities;
  }

  private async waitForFencedSurvivors(
    survivors: ProcessIdentity[],
    deadline: Deadline,
    onPhase?: (observation: RuntimeFenceObservation) => void,
  ): Promise<void> {
    const startedAt = performance.now();
    let pending = survivors;
    let uncertain = false;
    try {
      do {
        const statuses = await getProcessIdentityStatuses(pending, deadline);
        uncertain = false;
        pending = pending.filter((identity) => {
          const status = statuses.get(identity);
          if (!status || status === "unknown") uncertain = true;
          return !status || status === "unknown" || status === "alive";
        });
        if (pending.length === 0) return;
      } while (await sleepUntilDeadline(100, deadline));
      throw new RuntimeFenceError(
        `Runtime fencing failed: survivors (${pending.map((identity) => identity.pid).join(", ")}, ${uncertain ? "unknown" : "alive"})`,
        uncertain,
      );
    } finally {
      onPhase?.({ phase: "survivors", durationMs: performance.now() - startedAt,
        outcome: pending.length === 0 ? "completed" : "failed" });
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.detachTransportWatchers?.();
    await this.captureOwnedTree();
    const errors = await this.client.stop();
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        `Copilot SDK stop reported ${errors.length} cleanup error${errors.length === 1 ? "" : "s"}`,
      );
    }
  }

  forceStop(): Promise<unknown> {
    this.stopping = true;
    this.detachTransportWatchers?.();
    const client: unknown = this.client;
    const fn = property(client, "forceStop");
    if (typeof fn !== "function") return Promise.resolve();
    return fn.call(client);
  }

  onDisconnect(handler: (info: AgentBackendDisconnect) => void): () => void {
    this.disconnectHandlers.add(handler);
    return () => {
      this.disconnectHandlers.delete(handler);
    };
  }

  getConnectionStatus(): AgentBackendConnectionStatus {
    const client: unknown = this.client;
    const clientState = property(client, "state");
    const rawState = typeof clientState === "string" ? clientState : "unknown";
    const state: AgentBackendConnectionStatus["state"] = this.lastDisconnect
      ? "disconnected"
      : rawState === "connected" || rawState === "connecting" || rawState === "disconnected" || rawState === "error"
        ? rawState
        : "unknown";
    const pid = property(property(client, "cliProcess"), "pid");
    const tree = this.ownedTree;
    return {
      state,
      ...(typeof pid === "number" ? { pid } : {}),
      ...(tree ? { runtimePids: [tree.root.pid, ...tree.descendants.map((identity) => identity.pid)] } : {}),
      ...(this.lastDisconnect ? { lastDisconnect: this.lastDisconnect } : {}),
    };
  }

  async diagnosticPing(): Promise<"responsive" | "timeout" | "failed" | "skipped"> {
    if (this.fenceRequested || this.stopping || this.lastDisconnect
      || Reflect.get(this.client, "state") !== "connected" || !Reflect.get(this.client, "connection")) {
      return "skipped";
    }
    try {
      await boundRpc("backend.ping", () => this.client.ping("bridge-diagnostics"), {}, 5_000);
      return "responsive";
    } catch (error) {
      return isAgentRpcTimeoutError(error) ? "timeout" : "failed";
    }
  }

  /** Coalesced; a timed-out ping counts as a miss only if the runtime sent nothing meanwhile. */
  probeHealth(timeoutMs?: number, reason = "health-probe"): Promise<boolean> {
    if (this.healthProbe) return this.healthProbe;
    const probe = (async (): Promise<boolean> => {
      const startedAtMs = Date.now();
      let answered = false;
      let noteAnswer!: () => void;
      const anyAnswer = new Promise<void>((resolve) => { noteAnswer = resolve; });
      let misses = 0;
      let behind = 0;
      for (let attempt = 1; ; attempt++) {
        if (this.stopping) return false;
        if (this.lastDisconnect) return false;
        const client: unknown = this.client;
        const clientState = property(client, "state");
        if (clientState !== "connected" || !property(client, "connection")) {
          this.emitDisconnect("health-probe-failed", `${reason}: client state is ${String(clientState)}`);
          return false;
        }
        const heardBefore = this.inboundChunks;
        // The probe keeps each ping itself: boundRpc drops a reply that arrives after its limit.
        let ping: Promise<unknown>;
        try {
          ping = Promise.resolve(this.client.ping("bridge-health"));
        } catch (error) {
          ping = Promise.reject(error);
        }
        // A late failure of an abandoned ping is reported by its own watcher.
        void ping.then(() => { answered = true; noteAnswer(); }, () => undefined);
        try {
          await boundRpc("backend.ping", () => Promise.race([ping, anyAnswer]), {}, timeoutMs);
          if (attempt > 1) {
            this.logger.warn(
              `[copilot-backend] ${reason}: backend.ping answered after ${Math.round((Date.now() - startedAtMs) / 1_000)}s `
              + `(attempt ${attempt}); keeping the backend`,
            );
          }
          return true;
        } catch (error) {
          if (this.stopping) return false;
          const detail = error instanceof Error ? error.message : String(error);
          const kind = reason.startsWith("rpc-timeout") ? "rpc-timeout" : "health-probe-failed";
          if (!isAgentRpcTimeoutError(error)) {
            this.emitDisconnect(kind, `${reason}: ${detail}${misses > 0 ? ` (${misses + 1} consecutive pings)` : ""}`);
            return false;
          }
          const retryDelay = () => Promise.race([anyAnswer, new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, BACKEND_PING_RETRY_DELAY_MS);
            timer.unref?.();
          })]);
          if (this.inboundObserved) {
            // After a stall the timeout can beat the pipe read, so judge silence after this.
            await retryDelay();
            // A second timer runs only after this turn's I/O, so the pipe is read once more.
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, 1);
              timer.unref?.();
            });
            if (this.stopping || this.lastDisconnect) return false;
            if (answered) {
              this.logger.warn(
                `[copilot-backend] ${reason}: backend.ping answered late, after ${Math.round((Date.now() - startedAtMs) / 1_000)}s; `
                + "keeping the backend",
              );
              return true;
            }
            if (this.inboundChunks !== heardBefore) {
              behind += 1;
              if (behind > BACKEND_PING_BEHIND_ATTEMPTS) {
                this.emitDisconnect(
                  kind,
                  `${reason}: the runtime kept sending but answered none of ${behind} pings in `
                  + `${Math.round((Date.now() - startedAtMs) / 1_000)}s`,
                );
                return false;
              }
              misses = 0;
              if (behind === 1) {
                this.logger.warn(
                  `[copilot-backend] ${reason}: backend.ping timed out, but the runtime is still sending, so the Bridge `
                  + "is behind on reading its replies; not counting this as a miss and pinging again",
                );
              }
              continue;
            }
          }
          misses += 1;
          if (misses < BACKEND_PING_ATTEMPTS) {
            this.logger.warn(
              `[copilot-backend] ${reason}: backend.ping timed out (attempt ${misses}/${BACKEND_PING_ATTEMPTS}); retrying before declaring the backend lost`,
            );
            if (!this.inboundObserved) await retryDelay();
            continue;
          }
          this.emitDisconnect(kind, `${reason}: ${detail}${misses > 1 ? ` (${misses} consecutive pings)` : ""}`);
          return false;
        }
      }
    })();
    this.healthProbe = probe;
    void probe.finally(() => {
      if (this.healthProbe === probe) this.healthProbe = undefined;
    });
    return probe;
  }

  private attachTransportWatchers(): void {
    this.detachTransportWatchers?.();
    const client: unknown = this.client;
    const disposers: Array<() => void> = [];
    const connection = property(client, "connection");
    if (connection && typeof property(connection, "onClose") === "function") {
      const closeDisposable = callMethod(connection, "onClose", () => {
        this.emitDisconnect("connection-closed", "JSON-RPC connection closed");
      });
      disposers.push(() => callMethod(closeDisposable, "dispose"));
    }
    if (connection && typeof property(connection, "onError") === "function") {
      const errorDisposable = callMethod(connection, "onError", (error: unknown) => {
        // Reader errors do not always end the stream; probe rather than fail on one bad frame.
        this.logger.warn(`[copilot-backend] JSON-RPC connection error: ${formatDisconnectDetail(error) ?? "unknown"}`);
        void this.probeHealth(undefined, "connection-error");
      });
      disposers.push(() => callMethod(errorDisposable, "dispose"));
    }
    const child = property(client, "cliProcess");
    if (child && typeof property(child, "once") === "function") {
      const onExit = (code: number | null, signal: string | null) => {
        this.emitDisconnect("process-exit", `runtime process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`);
      };
      callMethod(child, "once", "exit", onExit);
      disposers.push(() => callMethod(child, "off", "exit", onExit));
      // Add after the SDK reader or `data` would eat its replies; over TCP, stdout is only logs.
      const stdout = connection ? property(child, "stdout") : undefined;
      if (stdout && typeof property(stdout, "on") === "function") {
        const onData = () => { this.inboundChunks += 1; };
        callMethod(stdout, "on", "data", onData);
        this.inboundObserved = true;
        disposers.push(() => {
          callMethod(stdout, "off", "data", onData);
          this.inboundObserved = false;
        });
      }
      const stdin = property(child, "stdin");
      if (stdin && typeof property(stdin, "on") === "function") {
        const onStdinError = (error: unknown) => {
          this.emitDisconnect("stdin-error", `stdin pipe error: ${formatDisconnectDetail(error) ?? "unknown"}`);
        };
        callMethod(stdin, "on", "error", onStdinError);
        disposers.push(() => callMethod(stdin, "off", "error", onStdinError));
      }
    }
    this.detachTransportWatchers = () => {
      for (const dispose of disposers) {
        try { dispose(); } catch { /* best-effort */ }
      }
      this.detachTransportWatchers = undefined;
    };
  }

  private emitDisconnect(reason: AgentBackendDisconnectReason, detail?: string): void {
    if (this.stopping || this.lastDisconnect) return;
    const info: AgentBackendDisconnect = {
      at: new Date().toISOString(),
      reason,
      ...(detail ? { detail } : {}),
    };
    this.lastDisconnect = info;
    this.detachTransportWatchers?.();
    this.logger.error(`[copilot-backend] Backend RPC channel lost (${reason}${detail ? `: ${detail}` : ""})`);
    for (const handler of [...this.disconnectHandlers]) {
      try {
        handler(info);
      } catch (error) {
        this.logger.error("[copilot-backend] Disconnect handler failed:", error);
      }
    }
  }

  private subscribeSessionDisconnect(handler: (info: AgentBackendDisconnect) => void): () => void {
    if (this.lastDisconnect) {
      handler(this.lastDisconnect);
      return () => {};
    }
    return this.onDisconnect(handler);
  }

  async listModels(): Promise<AgentModelInfo[]> {
    // Cached for the client's lifetime like the SDK's listModels; refreshing models rotates it.
    this.modelCatalog ??= this.rpc("backend.listModels", () => this.client.rpc.models.list({})).then((list) => {
      this.fusionTierNames = fusionTierNamesFromList(list);
      return modelCatalogFromList(list);
    });
    const catalog = this.modelCatalog;
    try {
      return [...await catalog];
    } catch (error) {
      if (this.modelCatalog === catalog) this.modelCatalog = undefined;
      throw error;
    }
  }

  async listSessions(): Promise<AgentSessionSummary[]> {
    const sessions = await this.rpc("backend.listSessions", () => this.client.listSessions());
    return sessions as unknown as AgentSessionSummary[];
  }

  async checkSessionsInUse(sessionIds: readonly string[]): Promise<Set<string> | undefined> {
    const sessions = property(property(this.client, "rpc"), "sessions");
    const checkInUse = property(sessions, "checkInUse");
    if (typeof checkInUse !== "function") return undefined;
    // Optional UI probe that can queue behind turns; a timeout means unknown, not a dead backend.
    const result: unknown = await boundRpc(
      "backend.checkSessionsInUse",
      () => checkInUse.call(sessions, { sessionIds: [...sessionIds] }),
    );
    const rawInUse = property(result, "inUse");
    const inUse = Array.isArray(rawInUse)
      ? rawInUse.filter((sessionId: unknown): sessionId is string => typeof sessionId === "string")
      : [];
    return new Set(inUse);
  }

  async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    if (!this.onWorker && typeof config.sessionId === "string" && isAnnexSession(config.sessionId)) throw new Error("Worker chats cannot open locally.");
    if (this.fenceRequested) throw new Error("Cannot create a session on a fenced backend");
    const prepared = prepareCopilotSessionConfig(config, this.fusionTierNames, this.logger);
    const session = await this.client.createSession(prepared.sdkConfig);
    return this.wrapSession(session, prepared, typeof prepared.sdkConfig.model === "string" ? prepared.sdkConfig.model : undefined);
  }

  async resumeSession(sessionId: string, { preserveModelOnResume, ...config }: AgentSessionConfig): Promise<AgentSession> {
    if (!this.onWorker && isAnnexSession(sessionId)) throw new Error("Worker chats cannot open locally.");
    if (this.fenceRequested) throw new Error("Cannot resume a session on a fenced backend");
    const prepared = prepareCopilotSessionConfig(config, this.fusionTierNames, this.logger);
    const session = await this.client.resumeSession(sessionId, prepared.sdkConfig);
    if (prepared.sdkConfig.enableConfigDiscovery === true) {
      // CLI 1.0.97 drops discovered agents on resume when explicit agents are supplied.
      try {
        await session.rpc.agent.reload();
      } catch (error) {
        try {
          await session.disconnect();
        } catch (disconnectError) {
          throw new AggregateError([error, disconnectError], "Failed to reload discovered agents and disconnect the resumed session");
        }
        throw error;
      }
    }
    const model = await this.leaveRetiredModel(sessionId, session, preserveModelOnResume);
    await this.restoreFusionContext(sessionId, session, model, prepared.fusionContextTokens);
    return this.wrapSession(session, prepared, model);
  }

  /** Resume forgets the Fusion context limit; it is restored only onto a chat still on Fusion. */
  private async restoreFusionContext(
    sessionId: string,
    session: CopilotSession,
    modelId: string | undefined,
    tokens: number | undefined,
  ): Promise<void> {
    if (tokens === undefined || modelId !== AUTO_MODEL_ID) return;
    const update = session?.rpc?.options?.update;
    if (typeof update !== "function") return;
    try {
      await this.rpc("session.updateOptions", () => update.call(session.rpc.options, {
        inference: { capabilities: fusionContextCapabilities(tokens) },
      }));
    } catch (error) {
      this.logger.warn(`[copilot-backend] [${sessionId.slice(0, 8)}] Could not apply the Fusion context limit: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Moves chats off the retired HydraFusion preview to Fusion High; returns the live model. */
  private async leaveRetiredModel(sessionId: string, session: CopilotSession, preserve?: boolean): Promise<string | undefined> {
    const get = session?.rpc?.model?.getCurrent;
    if (typeof get !== "function") return undefined;
    let modelId: string | undefined;
    try {
      const current: unknown = await this.rpc("session.getCurrentModel", () => get.call(session.rpc.model));
      modelId = isRecord(current) && typeof current.modelId === "string" ? current.modelId : undefined;
    } catch {
      return undefined;
    }
    const replacement = replacementForRetiredModel(modelId);
    if (preserve || !replacement) return modelId;
    try {
      await this.rpc("session.setModel", () => session.rpc.model.switchTo(replacement));
      return replacement.modelId;
    } catch (error) {
      this.logger.warn(`[copilot-backend] [${sessionId.slice(0, 8)}] Could not move this chat off the retired HydraFusion preview: ${error instanceof Error ? error.message : String(error)}`);
      return modelId;
    }
  }

  private async isolateAgentShells(session: CopilotSession): Promise<void> {
    if (!this.agentShellDir) return;
    const sessionId = typeof session?.sessionId === "string" ? session.sessionId.slice(0, 8) : "?";
    const update = session?.rpc?.options?.update;
    if (typeof update !== "function") {
      this.logger.warn(`[copilot-backend] [${sessionId}] Agent shells keep the Bridge's COPILOT_HOME: this Copilot SDK build cannot set shell options`);
      return;
    }
    try {
      this.agentShellInitScripts ??= writeAgentShellInitScripts(this.agentShellDir).catch((error: unknown) => {
        this.agentShellInitScripts = undefined;
        throw error;
      });
      const initScripts = await this.agentShellInitScripts;
      const updated: unknown = await this.rpc("session.updateOptions", () => update.call(session.rpc.options, { tools: { shell: { initScripts } } }));
      if (!isRecord(updated) || updated.success !== true) throw new Error("the runtime did not apply the shell options");
    } catch (error) {
      this.logger.warn(`[copilot-backend] [${sessionId}] Agent shells keep the Bridge's COPILOT_HOME: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async wrapSession(session: CopilotSession, prepared: ReturnType<typeof prepareCopilotSessionConfig>, initialModel: string | undefined): Promise<AgentSession> {
    await this.isolateAgentShells(session);
    const wrapped = wrapCopilotSession(
      session,
      this.client,
      prepared.pendingInteractionEvents,
      this.rpc,
      (handler) => this.subscribeSessionDisconnect(handler),
      prepared.useNativeToolPermissions,
      normalizeStringArray(prepared.sdkConfig.excludedTools) ?? [],
      this.logger,
      prepared.fusionContextTokens,
      () => this.fusionTierNames,
    );
    if (prepared.subagents) await wrapped.startSubagentPlan(prepared.subagents, initialModel, prepared.authors);
    return wrapped;
  }

  deleteSession(sessionId: string): Promise<unknown> {
    return this.rpc("backend.deleteSession", () => this.client.deleteSession(sessionId) as Promise<unknown>);
  }

  getSessionMetadata(sessionId: string): Promise<unknown> {
    return this.rpc("backend.getSessionMetadata", () => this.client.getSessionMetadata(sessionId) as Promise<unknown>);
  }

  async forkSession(
    sourceSessionId: string,
    opts?: { toEventId?: string },
  ): Promise<{ sessionId: string }> {
    const sessions = property(property(this.client, "rpc"), "sessions");
    const fork = property(sessions, "fork");
    if (typeof fork !== "function") {
      throw new Error("Session fork is not available in this Copilot SDK build");
    }
    const params = opts?.toEventId
      ? { sessionId: sourceSessionId, toEventId: opts.toEventId }
      : { sessionId: sourceSessionId };
    return this.rpc("backend.forkSession", () => fork.call(sessions, params));
  }

  async getAccountQuota(): Promise<CopilotQuotaStatus> {
    return this.rpc("backend.getAccountQuota", async () => {
      const deadline = createDeadline(GITHUB_QUOTA_TIMEOUT_MS);
      const current = await settleByDeadline(() => this.getAccountAuth(), deadline);
      const auth = current.status === "fulfilled" ? current.value : undefined;
      const exact = await this.readGitHubQuota(auth?.authInfo, deadline);
      if (!exact && !this.quotaFallbackReported) {
        this.logger.warn("[quota] No verified recent GitHub balance; using Copilot's quota API.");
      }
      this.quotaFallbackReported = !exact;
      return exact ?? buildCopilotQuotaStatus(await this.client.rpc.account.getQuota({}), auth);
    });
  }

  /** Optional private SDK protocol. Credentials stay in the runtime, scoped to this fixed GET. */
  private async readGitHubQuota(authInfo: unknown, deadline: Deadline): Promise<CopilotQuotaStatus | null> {
    const host = normalizeString(property(authInfo, "host"))?.replace(/\/+$/, "").toLowerCase();
    const expected = authAccountKey(authInfo);
    if (host !== "https://github.com" || !expected) return null;

    let cancel: (() => Promise<unknown>) | undefined;
    const result = await settleByDeadline(async () => {
      const api = property(property(this.client, "internalRpc"), "gitHubFetch");
      if (typeof property(api, "request") !== "function") return null;
      const requestId = property(await callMethod(api, "allocateRequestId"), "requestId");
      if (typeof requestId !== "number" || !Number.isSafeInteger(requestId) || requestId < 0) return null;
      const cancelRequest = async () => callMethod(api, "cancel", { requestId });
      const timeoutMs = remainingMs(deadline);
      // Allocation itself may have completed after the caller moved on to the public RPC.
      if (!timeoutMs) {
        await cancelRequest();
        return null;
      }
      cancel = cancelRequest;
      const response = await callMethod(api, "request", {
        requestId, method: "GET", url: GITHUB_QUOTA_URL, apiName: "copilot-quota",
        headers: [{ name: "Accept", value: "application/json" }], redirect: "error",
        timeoutMs, bodyLimitBytes: GITHUB_QUOTA_BODY_LIMIT, retryOptions: { maxRetries: 0 },
      });
      cancel = undefined;
      if (!isRecord(response) || response.kind !== "response" || response.status !== 200
        || response.url !== GITHUB_QUOTA_URL || typeof response.bodyBase64 !== "string"
        || Buffer.byteLength(response.bodyBase64, "base64") > GITHUB_QUOTA_BODY_LIMIT) return null;
      const user: unknown = JSON.parse(Buffer.from(response.bodyBase64, "base64").toString("utf8"));
      if (!isRecord(user) || typeof user.login !== "string" || accountKey(host, user.login) !== expected) return null;
      return buildGitHubQuotaStatus(user);
    }, deadline);
    if (result.status === "fulfilled") return result.value;
    void cancel?.().catch(() => this.logger.warn("[quota] Could not cancel the GitHub quota request."));
    return null;
  }

  async getAccountAuth(): Promise<{ authInfo?: unknown }> {
    return this.rpc("backend.getAccountAuth", () => this.client.rpc.account.getCurrentAuth());
  }

  async listAccounts(): Promise<CopilotAccount[]> {
    const account = this.client.rpc.account;
    const [users, auth] = await Promise.all([
      this.rpc("backend.getAccountUsers", () => account.getAllUsers()),
      this.getAccountAuth(),
    ]);
    const quotaById = new Map<string, unknown>();
    await Promise.all(signedInAccountIds(users).map(async (selectionId) => {
      try {
        const quota = await this.rpc("backend.getAccountUsageQuota", () => account.getQuota({ selectionId }));
        quotaById.set(selectionId, quota);
      } catch {
        this.logger.warn("[quota] Could not read usage for a signed-in Copilot account.");
      }
    }));
    return toCopilotAccounts(users, auth.authInfo, quotaById);
  }

  async askDecision(request: AgentDecisionRequest) {
    // Slow inference is not a transport failure; do not recycle the shared chat backend.
    const result = await boundRpc("backend.askDecision", () => this.client.rpc.decisions.ask(request));
    return result.answers;
  }

  async classifyTrajectory(request: AgentTrajectoryClassifyRequest): Promise<AgentTrajectoryClassifyResult> {
    const analytics = property(property(this.client, "rpc"), "taskAnalytics");
    const classify = property(analytics, "classifyTrajectory");
    if (typeof classify !== "function") {
      throw new Error("Trajectory classification is not available in this Copilot runtime");
    }
    const params = {
      events: request.events,
      ...(request.validateOnly ? { validateOnly: true } : {}),
      ...(request.previousResult ? { previousResult: request.previousResult } : {}),
      ...(request.classifiers ? { classifiers: request.classifiers } : {}),
      ...(request.judge ? { judge: request.judge } : {}),
    };
    // The guard only stops waiting; aborting also tells the runtime to stop the billed judge calls.
    const controller = new AbortController();
    try {
      return await this.rpc(
        request.validateOnly ? "backend.validateTrajectory" : "backend.classifyTrajectory",
        () => classify.call(analytics, params, { signal: controller.signal }),
      );
    } catch (error) {
      if (isAgentRpcTimeoutError(error)) controller.abort();
      throw error;
    }
  }
}
