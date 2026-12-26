import { CopilotClient } from "@microsoft/copilot-sdk";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type WebSocket from "ws";
import { applyAdaptiveReplyDirective, applyConciseReplyDirective, removeConciseReplyDirective,
  createCodeChangeRulesTransform, createCodingModeStatementRemover, removeCliOutputSurfaceNote,
  rewriteRuntimeWorkGuidance } from "../server/session-instructions.js";
import { buildSectionTransforms, parseSectionTransforms } from "../server/section-transforms.js";
import { buildCopilotClientOptions } from "../server/copilot-client-options.js";
import { CopilotBackend } from "../server/agent-backend/copilot-backend.js";
import { isRetryableRuntimeFenceError, RUNTIME_FENCE_BUDGET_MS } from "../server/agent-backend/runtime-fence.js";
import { createDeadline, settleByDeadline } from "../server/deadline.js";
import type { AgentModelInfo, AgentSession, AgentSessionConfig } from "../server/agent-backend/types.js";
import { isAnnexSession, isWireId, type AnnexUpdateState } from "../shared/annex.js";
import { buildBridgeCustomAgents } from "../shared/bridge-subagents.js";
import type { WorkerRelease } from "./update.js";
import { isRecord } from "../shared/is-record.js";
import { createChannel, MAX_FRAME, sessionMethods, type Channel, type Method } from "./channel.js";

function getBackend(home: string) {
  const client = new CopilotClient(buildCopilotClientOptions({
    ...process.env, COPILOT_HOME: join(home, "copilot"), BRIDGE_WORKSPACE_DIR: home,
  }));
  return new CopilotBackend(client, { onWorker: true, localStdioOwnership: true, agentShellDir: join(home, "shell") });
}

async function prepareFiles(dir: string, message: unknown) {
  if (!isRecord(message) || !Array.isArray(message.attachments)) return;
  for (const attachment of message.attachments) {
    if (attachment.type !== "file") continue;
    const folder = join(dir, `upload-${randomUUID()}`);
    await mkdir(folder, { mode: 0o700 });
    const name = String(attachment.displayName).replace(/[^a-z0-9._-]/gi, "_").slice(-120);
    attachment.path = join(folder, `file-${name}`);
    await writeFile(attachment.path, Buffer.from(attachment.data, "base64"), { flag: "wx", mode: 0o600 });
    delete attachment.data;
  }
}

/** Puts back the section transforms, which are functions and never cross the wire. */
export function restoreSectionTransforms(config: AgentSessionConfig): void {
  const sections = isRecord(config.systemMessage) ? config.systemMessage.sections : undefined;
  const transforms = parseSectionTransforms(config.sectionTransforms);
  if (isRecord(sections) && transforms) {
    Object.assign(sections, buildSectionTransforms(transforms));
  } else if (isRecord(sections) && isRecord(sections.preamble)) {
    // A Bridge from before the list was sent.
    sections.identity = { action: createCodingModeStatementRemover(String(sections.preamble.content)) };
    sections.tool_efficiency = { action: removeCliOutputSurfaceNote };
    sections.runtime_instructions = { action: rewriteRuntimeWorkGuidance };
    if (sections.code_change_rules === undefined) {
      sections.code_change_rules = { action: createCodeChangeRulesTransform() };
    }
    sections.last_instructions = { action: config.detail === "concise" ? applyConciseReplyDirective
      : config.detail === "adaptive" ? applyAdaptiveReplyDirective : removeConciseReplyDirective };
  }
}

function sessionConfig(home: string, dir: string, channel: Channel, handle: string, config: AgentSessionConfig,
  mcpServers: Record<string, unknown>) {
  const callback = (name: string) => (...args: unknown[]) => channel.call("callback", { handle, name, args }, 0);
  const tools = Array.isArray(config.tools) ? config.tools.map(tool => ({ ...tool,
    handler: async (args: Record<string, unknown>, invocation: { toolCallId: string; agentId?: string }) => {
      let file: { name: string; bytes: string } | undefined;
      if ((tool.name === "send_attachment" || tool.name === "publish_visual") && typeof args.path === "string") {
        const path = resolve(dir, args.path);
        if ((await stat(path)).size > MAX_FRAME / 2) throw new Error("File too large for Annex transfer.");
        file = { name: basename(path), bytes: (await readFile(path)).toString("base64") };
        delete args.path;
      }
      return channel.call("tool", { handle, name: tool.name, args, file, toolCallId: invocation.toolCallId,
        agentId: invocation.agentId }, 0);
    },
  })) : [];
  restoreSectionTransforms(config);
  return {
    ...config, tools, workingDirectory: dir, enableConfigDiscovery: true, mcpServers,
    customAgents: buildBridgeCustomAgents(),
    skillDirectories: [fileURLToPath(new URL("./skills", import.meta.url)), join(home, "copilot", "skills")],
    instructionDirectories: [], continuePendingWork: false,
    hooks: Object.fromEntries((Array.isArray(config.hooks) ? config.hooks : []).map(key => [key, callback(key)])),
    onShellAuthenticationRequest: callback("shell"),
  };
}

// The journal stays authoritative here. Return bounded chunks, never a full-history RPC.
async function journal(home: string, id: string, offset: unknown) {
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid offset.");
  const file = await open(join(home, "copilot", "session-state", id, "events.jsonl"), "r").catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    return undefined;
  });
  if (!file) return { size: 0, bytes: "" };
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(512 * 1024, Math.max(0, size - offset)));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    return { size, bytes: buffer.toString("base64", 0, bytesRead) };
  } finally { await file.close(); }
}

export async function waitToRetry(delayMs: number, signal: AbortSignal) {
  try { await sleep(delayMs, undefined, { signal }); }
  catch (error) { if (!signal.aborted) throw error; }
}

export class UnconfirmedWorkerShutdown extends Error {}

async function retireBackend(backend: CopilotBackend, signal: AbortSignal) {
  let delayMs = 1000;
  for (;;) {
    const stopping = signal.aborted;
    const deadline = createDeadline(RUNTIME_FENCE_BUDGET_MS);
    // Keep the worker alive; a late fence is joined on the same owner, never bypassed.
    const result = await settleByDeadline(() => backend.fence({ deadline }), deadline, { keepAlive: true });
    if (result.status === "fulfilled") return;
    const error = result.status === "rejected" ? result.error : new Error("Copilot shutdown timed out.");
    if (stopping || (result.status === "rejected" && !isRetryableRuntimeFenceError(error))) {
      throw new UnconfirmedWorkerShutdown(`Copilot shutdown unconfirmed. ${String(error)}`, { cause: error });
    }
    console.warn(`[annex] Retrying Copilot shutdown in ${delayMs}ms: ${String(error)}`);
    await waitToRetry(delayMs, signal);
    delayMs = Math.min(30_000, delayMs * 2);
  }
}

export async function runConnection(socket: WebSocket, home: string, pairing: string, signal: AbortSignal,
  release?: WorkerRelease, supportsUpdates = false): Promise<boolean | "restart" | "fallback"> {
  const backend = getBackend(home);
  const handles = new Map<string, { session: AgentSession; dir: string; unsubscribe(): void }>();
  const configPath = join(home, "mcp.json");
  let servers: Record<string, unknown> = {};
  let accepting = false;
  const channel = createChannel(socket, async (method, data) => {
    if (!accepting) throw new Error("Worker not ready.");
    const { handle, config, id, args } = data;
    if (method === "probe") return backend.probeHealth();
    if (method === "models") return backend.listModels();
    if (!isWireId(handle)) throw new Error("Invalid handle.");
    if (method === "create" || method === "resume" || method === "journal") {
      if (!isWireId(id) || !isAnnexSession(id)) throw new Error("Not a worker session.");
      const dir = join(home, id);
      const owner = join(dir, ".owner");
      if (method === "create") {
        await mkdir(dir, { mode: 0o700 });
        await writeFile(owner, pairing, { flag: "wx", mode: 0o600 });
      } else if (await realpath(dir) !== dir || await readFile(owner, "utf8") !== pairing) {
        throw new Error("Session belongs to another pairing.");
      }
      if (method === "journal") return journal(home, id, data.offset);
      if (!isRecord(config) || handles.has(handle)) throw new Error("Invalid worker session request.");
      const options = sessionConfig(home, dir, channel, handle, config, servers);
      const session = method === "create" ? await backend.createSession({ ...options, sessionId: id })
        : await backend.resumeSession(id, options);
      if (session.sessionId !== id) throw new Error("Runtime returned a different chat.");
      const unsubscribe = session.on(event => { if (channel.online()) channel.notify("event", { handle, event }); });
      handles.set(handle, { session, unsubscribe, dir });
      return { dir, excluded: session.excludedTools };
    }
    const entry = handles.get(handle);
    if (!entry || !Array.isArray(args) || !sessionMethods.includes(method as Method)) throw new Error("Invalid session method.");
    const fn = entry.session[method as Method];
    if (!fn) throw new Error(`Session does not support ${method}.`);
    if (method === "send") await prepareFiles(entry.dir, args[0]);
    const result: unknown = await Reflect.apply(fn, entry.session, args);
    if (method === "release" && isRecord(result) && result.status === "released") {
      entry.unsubscribe();
      handles.delete(handle);
    }
    return result;
  });
  let runtimeLost = false;
  backend.onDisconnect(() => { runtimeLost = true; channel.terminate(); });
  async function register(update: AnnexUpdateState) {
    const mcp: unknown = JSON.parse(await readFile(configPath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return "{}";
    }));
    if (!isRecord(mcp)) throw new Error("Invalid mcp.json.");
    servers = mcp;
    if (!channel.online()) return;
    let models: AgentModelInfo[];
    try {
      await backend.start();
      if (!channel.online()) return;
      models = await backend.listModels();
    } catch (error) {
      console.warn("[annex] Copilot startup failed:", error);
      return;
    }
    if (!channel.online()) return;
    const enabled = models.filter(m => m.policy?.state !== "disabled").map(m => m.id);
    if (!enabled.length) throw new Error("No models available. Sign in with bridge-annex login.");
    const localServers = Object.values(servers).filter(s => isRecord(s) && typeof s.command === "string").length;
    accepting = true;
    await channel.call("ready", { models: enabled, platform: process.platform, localServers, release: release?.id, update });
    return true;
  }
  try {
    const update = release ? await release.check(channel, supportsUpdates, signal) : "manual";
    if (signal.aborted) return false;
    if (update === "restart") return "restart";
    if (!channel.online()) return false;
    if (release?.trial && update !== "current") return "fallback";
    if (!await Promise.race([register(update), channel.closed])) {
      return release?.trial && (runtimeLost || channel.online()) ? "fallback" : false;
    }
    await release?.confirm();
    console.log("Connected. Ctrl+C to stop.");
    await channel.closed;
    return true;
  } catch (error) {
    if (release?.trial && (runtimeLost || channel.online())) {
      console.warn("[annex] Trial failed:", error);
      return "fallback";
    }
    if (channel.online()) throw error;
    console.warn("[annex] Disconnected during startup:", error);
    return false;
  } finally {
    channel.terminate();
    await retireBackend(backend, signal);
  }
}
