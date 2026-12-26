import { homedir } from "node:os";
import { join } from "node:path";
import type {
  PromptCapture,
  PromptCaptureErrorCode,
  PromptCaptureRequest,
  PromptMcpServer,
  PromptOverrideKey,
  PromptTool,
} from "../shared/prompt-inspector.js";
import { GITHUB_MCP_SERVER_ID } from "../shared/prompt-inspector.js";
import { isRecord } from "../shared/is-record.js";
import type { AgentBackend, AgentModelInfo, AgentSession, AgentSessionConfig } from "./agent-backend/index.js";
import { createAgentBackend } from "./agent-backend/index.js";
import { AUTO_MODEL_ID } from "./agent-backend/copilot-fusion.js";
import { isRetryableRuntimeFenceError, RUNTIME_FENCE_BUDGET_MS, RUNTIME_FENCE_STARTUP_WAIT_MS } from "./agent-backend/runtime-fence.js";
import type { AgentMcpServerStatus, AgentToolMetadata } from "./agent-backend/types.js";
import { AGENT_SHELL_DIR_NAME } from "./agent-shell-env.js";
import type { AppContext } from "./app-context.js";
import { resolveBridgeCopilotGitHubToken } from "./copilot-client-options.js";
import { capDeadline, createDeadline, settleByDeadline, sleepUntilDeadline, type Deadline } from "./deadline.js";
import { createCaptureRoot, fillCaptureHome, removeCaptureRoot } from "./prompt-capture-home.js";
import { parseCapturedBody } from "./prompt-capture-body.js";
import { PromptCaptureHandler, type CapturedRequest } from "./prompt-capture-handler.js";
import { PromptPieceRegistry } from "./prompt-pieces.js";
import { CLI_SECTIONS, listCustomizableParts } from "./prompt-sections.js";
import { describePrompt, type InstructionSource } from "./prompt-provenance.js";
import { findUnknownFields, formatUnknownFieldsError } from "./request-fields.js";
import type { NewChatDescription } from "./session-manager.js";
import { createListedSessionId } from "./unlisted-sessions.js";

/** How long a capture may take before it is stopped; cleanup comes on top. */
export const PROMPT_CAPTURE_TIMEOUT_MS = 60_000;
/** Servers slower than this are reported as not connected. */
const MCP_CONNECT_WAIT_MS = 30_000;
const MCP_POLL_MS = 100;
const GRACEFUL_STOP_MS = 5_000;
const CLEANUP_BUDGET_MS = GRACEFUL_STOP_MS + RUNTIME_FENCE_BUDGET_MS;
const FENCE_RETRY_DELAY_MS = 500;
const PLACEHOLDER_MESSAGE = "This is the prompt inspector's placeholder for the user's first message.";
const MAX_LIST_LENGTH = 1_000;
const MAX_VALUE_LENGTH = 256;

const ERROR_STATUS: Record<PromptCaptureErrorCode, number> = {
  busy: 409, invalid_request: 400, not_signed_in: 403, unsupported: 501, timed_out: 504, failed: 500,
};

/** A failure whose message is safe to show; anything else is reported without its text. */
export class PromptCaptureFailure extends Error {
  readonly status: number;

  constructor(readonly code: PromptCaptureErrorCode, message: string) {
    super(message);
    this.name = "PromptCaptureFailure";
    this.status = ERROR_STATUS[code];
  }
}

const REQUEST_FIELDS = ["chatType", "taskId", "model", "disabledTools", "mcpServerIds"] satisfies Array<keyof PromptCaptureRequest>;

function optionalId(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > MAX_VALUE_LENGTH) {
    throw new PromptCaptureFailure("invalid_request", `${name} must be a non-empty string.`);
  }
  return value.trim();
}

function optionalList(value: unknown, name: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_LIST_LENGTH) {
    throw new PromptCaptureFailure("invalid_request", `${name} must be a list of names.`);
  }
  return [...new Set(value.map((entry: unknown) => optionalId(entry, `Each entry of ${name}`) ?? ""))].filter(Boolean);
}

export function parsePromptCaptureRequest(body: unknown): PromptCaptureRequest {
  if (!isRecord(body)) throw new PromptCaptureFailure("invalid_request", "The request must be a JSON object.");
  const unknownFields = findUnknownFields(body, REQUEST_FIELDS);
  if (unknownFields.length) throw new PromptCaptureFailure("invalid_request", formatUnknownFieldsError(unknownFields));
  const { chatType } = body;
  if (chatType !== "task" && chatType !== "helm") {
    throw new PromptCaptureFailure("invalid_request", "chatType must be task or helm.");
  }
  const taskId = optionalId(body.taskId, "taskId");
  if (taskId && chatType === "helm") throw new PromptCaptureFailure("invalid_request", "A Helm chat has no task.");
  const model = optionalId(body.model, "model");
  const disabledTools = optionalList(body.disabledTools, "disabledTools");
  const mcpServerIds = optionalList(body.mcpServerIds, "mcpServerIds");
  return {
    chatType,
    ...(taskId ? { taskId } : {}), ...(model ? { model } : {}),
    ...(disabledTools ? { disabledTools } : {}), ...(mcpServerIds ? { mcpServerIds } : {}),
  };
}

/** The same session config with every way to act on the machine or ask the user replaced. */
export function makeInertConfig(config: AgentSessionConfig, disabledTools: readonly string[] = []): AgentSessionConfig {
  const excluded = Array.isArray(config.excludedTools) ? config.excludedTools : [];
  return {
    ...config,
    excludedTools: [...new Set([...excluded, ...disabledTools])],
    ...(Array.isArray(config.tools) ? {
      tools: config.tools.map((tool: unknown) => isRecord(tool) ? {
        ...tool,
        handler: async () => ({ resultType: "denied", textResultForLlm: "The prompt inspector does not run tools." }),
      } : tool),
    } : {}),
    onPermissionRequest: () => ({ kind: "user-not-available" }),
    // The CLI tells the agent about password prompts only when a handler exists.
    onShellAuthenticationRequest: async () => ({ action: "cancel" }),
    enableSessionTelemetry: false,
    enableSessionStore: false,
  };
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function mcpStatus(status: string | undefined): PromptMcpServer["status"] {
  switch (status) {
    case "connected": return "connected";
    case "failed":
    case "needs-auth": return "failed";
    case "disabled":
    case "stopped":
    case "not_configured": return "off";
    default: return "unknown";
  }
}

interface CapturedRuntime {
  description: NewChatDescription;
  config: AgentSessionConfig;
  request: CapturedRequest;
  cliTexts: ReadonlyMap<string, string>;
  cliPrompt: string;
  tools: AgentToolMetadata[];
  mcpServers: AgentMcpServerStatus[];
  instructionFiles: InstructionSource[];
  limitations: string[];
}

export class PromptInspector {
  private active: { stop: AbortController; finished: Promise<unknown> } | undefined;
  /** A finished capture's runtime whose processes could not be checked in time. */
  private unfencedBackend: AgentBackend | undefined;
  private readonly leftoverRoots = new Set<string>();
  private closed = false;

  constructor(private readonly ctx: AppContext) {}

  /** Captures the first request of a new interactive chat. One at a time. */
  async capture(request: PromptCaptureRequest, signal?: AbortSignal): Promise<PromptCapture> {
    if (this.closed) throw new PromptCaptureFailure("failed", "The Bridge is shutting down.");
    if (this.ctx.sessionManager.isWorkerRuntime) {
      throw new PromptCaptureFailure("unsupported", "A worker device cannot show its prompts. Open the main Bridge.");
    }
    if (this.active) throw new PromptCaptureFailure("busy", "Another capture is running. Try again when it finishes.");
    const stop = new AbortController();
    const signals = [stop.signal, AbortSignal.timeout(PROMPT_CAPTURE_TIMEOUT_MS), ...(signal ? [signal] : [])];
    const work = this.run(request, AbortSignal.any(signals)).catch((error: unknown) => {
      if (error instanceof PromptCaptureFailure) throw error;
      if (signals[1]!.aborted) throw new PromptCaptureFailure("timed_out", "The capture took too long and was stopped. Try again.");
      // The runtime's error text can quote the request, so only its type is logged.
      console.warn(`[prompt-inspector] Capture failed (${error instanceof Error ? error.name : typeof error})`);
      throw new PromptCaptureFailure("failed", "The prompt could not be captured. Try again.");
    });
    const active = { stop, finished: work };
    this.active = active;
    try {
      return await work;
    } finally {
      if (this.active === active) this.active = undefined;
    }
  }

  /** Stops a running capture and waits for its processes and folder to be gone. */
  async shutdown(deadline: Deadline): Promise<void> {
    this.closed = true;
    const active = this.active;
    active?.stop.abort(new PromptCaptureFailure("failed", "The Bridge is shutting down."));
    if (active) await settleByDeadline(() => active.finished.catch(() => undefined), deadline);
    await settleByDeadline(() => this.finishEarlierCleanup(deadline), deadline);
  }

  private async run(request: PromptCaptureRequest, signal: AbortSignal): Promise<PromptCapture> {
    await this.finishEarlierCleanup(createDeadline(CLEANUP_BUDGET_MS));
    const source = this.resolveChat(request);
    const root = await createCaptureRoot();
    let backend: AgentBackend | undefined;
    try {
      signal.throwIfAborted();
      const captured = await this.captureRequest(request, source, root, signal, (created) => { backend = created; });
      return this.describe(request, captured);
    } finally {
      await this.cleanUp(root, backend);
    }
  }

  private async cleanUp(root: string, backend: AgentBackend | undefined): Promise<void> {
    this.leftoverRoots.add(root);
    try {
      if (backend) await stopRuntime(backend, createDeadline(CLEANUP_BUDGET_MS));
    } catch (error) {
      console.error(`[prompt-inspector] Could not prove the runtime stopped (${error instanceof Error ? error.name : typeof error})`);
      // Only an attempt that could still succeed is worth holding the next capture for.
      if (backend && isRetryableRuntimeFenceError(error)) this.unfencedBackend = backend;
    }
    await this.removeLeftovers();
  }

  /** Never fails: a folder that cannot go yet has lost its sign-in and is tried again later. */
  private async removeLeftovers(): Promise<void> {
    for (const root of this.leftoverRoots) {
      try {
        await removeCaptureRoot(root);
        this.leftoverRoots.delete(root);
      } catch {
        console.error("[prompt-inspector] Could not remove a temporary folder yet; the next capture tries again");
      }
    }
  }

  private async finishEarlierCleanup(deadline: Deadline): Promise<void> {
    const backend = this.unfencedBackend;
    if (backend) {
      await backend.fence({ deadline }).catch((error: unknown) => { if (isRetryableRuntimeFenceError(error)) throw error; });
      this.unfencedBackend = undefined;
    }
    await this.removeLeftovers();
  }

  /** Checks what the request names against the Bridge's own stores. */
  private resolveChat(request: PromptCaptureRequest) {
    const task = request.taskId ? this.ctx.taskStore.getTask(request.taskId) : undefined;
    if (request.taskId && !task) throw new PromptCaptureFailure("invalid_request", "That task no longer exists. Choose another one.");
    const known = new Set([...this.listMcpServers().map((server) => server.id), GITHUB_MCP_SERVER_ID]);
    if (request.mcpServerIds?.some((id) => !known.has(id))) {
      throw new PromptCaptureFailure("invalid_request", "One of the MCP servers no longer exists. Refresh and choose again.");
    }
    if (request.chatType === "helm" && !this.ctx.helm) {
      throw new PromptCaptureFailure("unsupported", "Helm is not available on this Bridge.");
    }
    return { task: task ?? null, profile: request.chatType === "helm" ? this.ctx.helm?.getSessionProfile() : undefined };
  }

  private listMcpServers() {
    return (this.ctx.mcpServerStore ?? this.ctx.settingsStore.getMcpServerStore())?.listMcpServers() ?? [];
  }

  private async captureRequest(
    request: PromptCaptureRequest,
    source: ReturnType<PromptInspector["resolveChat"]>,
    root: string,
    signal: AbortSignal,
    onBackend: (backend: AgentBackend) => void,
  ): Promise<CapturedRuntime> {
    const env = this.ctx.runtimePaths?.env ?? process.env;
    const sourceHome = this.ctx.copilotHome ?? join(homedir(), ".copilot");
    const home = await fillCaptureHome(root, sourceHome, { copyLogin: !resolveBridgeCopilotGitHubToken(env) });
    signal.throwIfAborted();

    const handler = new PromptCaptureHandler(PLACEHOLDER_MESSAGE);
    const backend = createAgentBackend({
      kind: "copilot",
      clientEnv: { ...env, COPILOT_HOME: home.copilotHome },
      agentShellDir: join(root, AGENT_SHELL_DIR_NAME),
      requestHandler: handler,
    });
    onBackend(backend);
    await abortable(backend.start(), signal);
    const auth = await abortable(Promise.resolve(backend.getAccountAuth?.()), signal);
    if (!isRecord(auth) || !auth.authInfo) {
      throw new PromptCaptureFailure("not_signed_in", "Copilot is not signed in. Sign in, then try again.");
    }
    const models = await abortable(backend.listModels(), signal);
    if (request.model) assertModelUsable(models, request.model);

    const describeChat = () => this.ctx.sessionManager.describeNewChat({
      sessionId: createListedSessionId(), ...source,
      ...(request.model ? { model: request.model } : {}),
      ...(request.mcpServerIds ? { mcpServerIds: request.mcpServerIds } : {}),
      modelMetadata: models, userMessage: PLACEHOLDER_MESSAGE,
    });
    const description = describeChat();
    const { workingDirectory } = description.config;
    // Only labels depend on this list, so a runtime without it still gives a capture.
    const instructionFiles = await abortable(
      (backend.listInstructionFiles?.(workingDirectory ? [workingDirectory] : []) ?? Promise.resolve([])).catch(() => []), signal);
    const [captured, cliText] = await Promise.all([
      this.openAndCapture(backend, handler, description, makeInertConfig(description.config, request.disabledTools), signal),
      this.readCliText(backend, handler, describeChat(), request.disabledTools, signal),
    ]);
    return {
      description, ...captured, ...cliText,
      instructionFiles: instructionFiles.map((file) => ({ ...file, path: file.path.replace(home.copilotHome, () => sourceHome) })),
      limitations: home.limitations,
    };
  }

  private async openAndCapture(
    backend: AgentBackend, handler: PromptCaptureHandler, description: NewChatDescription, config: AgentSessionConfig, signal: AbortSignal,
  ) {
    const captured = handler.expect(String(config.sessionId));
    const session = await abortable(backend.createSession(config), signal);
    await abortable(session.initializeTools(), signal);
    const servers = await abortable(waitForMcpServers(session, signal), signal);
    await abortable(session.setSendMode({ mode: description.mode }), signal);
    const request = await this.sendAndCapture(session, handler, captured, description, signal);
    // The CLI decides what to defer while it builds the request, so this is asked afterwards.
    const tools = await abortable(session.getCurrentToolMetadata(), signal);
    return {
      config, request, tools: tools?.tools ?? [], mcpServers: servers,
    };
  }

  /** Runs a second chat whose sections only note the CLI's own text; it is never shown as sent. */
  private async readCliText(
    backend: AgentBackend, handler: PromptCaptureHandler, description: NewChatDescription, disabledTools: string[] | undefined, signal: AbortSignal,
  ) {
    const cliTexts = new Map<string, string>();
    const sections = Object.fromEntries([...CLI_SECTIONS.keys()].map((section) => [section, {
      action: (content: string) => {
        cliTexts.set(section, content);
        return content;
      },
    }]));
    const config = makeInertConfig({ ...description.config, systemMessage: { mode: "customize", sections, content: "" } }, disabledTools);
    const { request } = await this.openAndCapture(backend, handler, description, config, signal);
    return { cliTexts, cliPrompt: parseCapturedBody(request.format, request.rawBody).systemPrompt };
  }

  private async sendAndCapture(
    session: AgentSession, handler: PromptCaptureHandler, captured: Promise<CapturedRequest>, description: NewChatDescription, signal: AbortSignal,
  ) {
    const ended = session.sendAndWait({ ...description.message }, null).then(() => undefined, () => undefined);
    // The request is refused, so the turn ends too; the capture always settles first.
    const request = await abortable(Promise.race([captured, ended]), signal);
    if (request) return request;
    if (description.config.model === AUTO_MODEL_ID && handler.refusedOther) {
      throw new PromptCaptureFailure("unsupported", "This model is picked per message by the Copilot service. Choose a specific model.");
    }
    throw new PromptCaptureFailure("failed", "Copilot ended the chat before sending a request. Try another model.");
  }

  private describe(request: PromptCaptureRequest, captured: CapturedRuntime): PromptCapture {
    const { description } = captured;
    const { format, rawBody } = captured.request;
    const body = parseCapturedBody(format, rawBody);
    const { parts, unmatched } = describePrompt(body.systemPrompt, description.provenance, captured.instructionFiles, captured.cliTexts);
    const overrides = this.ctx.settingsStore.getSettings().promptOverrides ?? {};
    const customizable = listCustomizableParts(
      description.provenance, captured.cliTexts, captured.cliPrompt, new PromptPieceRegistry(overrides));
    const changeable = new Set<string>(customizable.filter((part) => !part.editedIn).map((part) => part.key));
    const metadata = new Map(captured.tools.map((tool) => [tool.name, tool]));
    const bridgeTools = new Set(description.bridgeToolNames);
    const ownTools = new Set((Array.isArray(captured.config.tools) ? captured.config.tools : [])
      .flatMap((tool: unknown) => isRecord(tool) && typeof tool.name === "string" ? [tool.name] : []));
    const tools = body.tools.map((tool): PromptTool => {
      const server = metadata.get(tool.name)?.mcpServerName;
      if (server) return { ...tool, origin: "mcp", server };
      return { ...tool, origin: !ownTools.has(tool.name) ? "cli" : bridgeTools.has(tool.name) ? "bridge" : "helm" };
    });
    const sent = new Set(tools.map((tool) => tool.name));
    const mcpServers = this.describeMcpServers(captured);
    const missing = mcpServers.filter((server) => server.status === "failed" || server.status === "unknown").map((server) => server.name);
    return {
      capturedAt: new Date().toISOString(),
      model: body.model || description.config.model || "",
      wireFormat: format,
      systemPrompt: body.systemPrompt, parts, messages: body.messages, tools,
      deferredTools: [
        ...tools.filter((tool) => tool.deferred).map((tool) => tool.name),
        ...captured.tools.filter((tool) => tool.deferLoading === true && !sent.has(tool.name)).map((tool) => tool.name),
      ],
      mcpServers, rawBody, customizable,
      absentOverrides: (Object.keys(overrides) as PromptOverrideKey[]).filter((key) => !changeable.has(key)),
      limitations: [
        "This is the first request of a new interactive chat, with a placeholder for your message. Later requests also carry the conversation.",
        "Paths inside the Copilot home show a temporary folder instead of yours.",
        ...captured.limitations,
        ...(missing.length ? [`Tools are missing for MCP servers that did not connect: ${missing.join(", ")}. A server that needs its own sign-in can fail only here.`] : []),
        ...(unmatched.length ? [`Text the Bridge added could not be found as it was written: ${unmatched.join(", ")}.`] : []),
        ...(request.chatType === "helm" ? ["A Helm chat opened from a card also starts with that card."] : []),
      ],
    };
  }

  private describeMcpServers({ config, mcpServers }: CapturedRuntime): PromptMcpServer[] {
    const live = new Map(mcpServers.map((server) => [server.name, server.status]));
    const stored = this.listMcpServers();
    const ids = new Map([...stored.map((server) => [server.name, server.id] as const), [GITHUB_MCP_SERVER_ID, GITHUB_MCP_SERVER_ID]]);
    const attached = new Set(Object.keys(isRecord(config.mcpServers) ? config.mcpServers : {}));
    if (config.githubMcpToolConfig) attached.add(GITHUB_MCP_SERVER_ID);
    return [...new Set([...attached, ...ids.keys()])].map((name) => {
      const id = ids.get(name);
      return { ...(id ? { id } : {}), name, status: attached.has(name) ? mcpStatus(live.get(name)) : "off" };
    });
  }
}

/** Tool setup returns while servers still connect; without a wait their tools would be missing. */
async function waitForMcpServers(session: AgentSession, signal: AbortSignal): Promise<AgentMcpServerStatus[]> {
  const deadline = createDeadline(MCP_CONNECT_WAIT_MS);
  for (;;) {
    const servers = (await session.listMcpServers())?.servers ?? [];
    if (signal.aborted || !servers.some((server) => server.status === "pending")) return servers;
    if (!await sleepUntilDeadline(MCP_POLL_MS, deadline)) return servers;
  }
}

function assertModelUsable(models: readonly AgentModelInfo[], id: string): void {
  const model = models.find((candidate) => candidate.id === id);
  if (!model || model.policy?.state === "disabled") {
    throw new PromptCaptureFailure("invalid_request", "That model is not available to this account. Choose another one.");
  }
}

/** Ends the runtime and every process it started, MCP servers too, and proves they are gone. */
async function stopRuntime(backend: AgentBackend, deadline: Deadline): Promise<void> {
  // Already started, so this joins that start; a process mid-spawn is not in the status yet.
  await settleByDeadline(() => backend.start(), capDeadline(deadline, RUNTIME_FENCE_STARTUP_WAIT_MS));
  const status = backend.getConnectionStatus?.();
  // A runtime that never spawned has no tree to prove gone.
  const spawned = status?.pid !== undefined || status?.runtimePids !== undefined;
  // The fence below is what counts; a slow or failed goodbye only loses the graceful part.
  await settleByDeadline(() => backend.stop(), capDeadline(deadline, GRACEFUL_STOP_MS));
  if (!spawned) return;
  for (;;) {
    try {
      return await backend.fence({ deadline });
    } catch (error) {
      if (!isRetryableRuntimeFenceError(error) || !await sleepUntilDeadline(FENCE_RETRY_DELAY_MS, deadline)) throw error;
    }
  }
}
