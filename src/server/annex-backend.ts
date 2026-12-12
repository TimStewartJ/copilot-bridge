import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../shared/is-record.js";
import { isWireId } from "../shared/annex.js";
import { MAX_FRAME, sessionMethods, type Channel } from "../annex/channel.js";
import type { AgentBackend, AgentModelInfo, AgentSession, AgentSessionConfig, AgentSessionEventHandler } from "./agent-backend/types.js";
import { COPILOT_CAPABILITIES } from "./agent-backend/copilot-backend.js";
import { applyAdaptiveReplyDirective, applyConciseReplyDirective } from "./session-instructions.js";
import type { BridgeNativeTool } from "./bridge-native-tools.js";

// Device-bound tools are native to the worker. Never forward a parent host command or path.
export const annexParentTools = new Set(["playbook_select", "verify_complete", "agent_stop", "agent_dismiss",
  "task_get_info", "task_list", "task_group_list", "task_history_list", "task_history_add", "task_outcomes",
  "action_list", "checklist_list", "action_add", "checklist_add", "calendar_list", "tag_list",
  "docs_search", "docs_read", "docs_list", "docs_db_schema", "docs_db_query", "send_attachment", "publish_visual"]);

/** Functions arrive as `{}`; a worker rebuilds only the transforms its own version knows. */
function withoutTransforms(message: unknown): unknown {
  if (!isRecord(message) || !isRecord(message.sections)) return message;
  return { ...message, sections: Object.fromEntries(Object.entries(message.sections)
    .filter(([, override]) => !isRecord(override) || typeof override.action !== "function")) };
}

export class AnnexBackend implements AgentBackend {
  readonly id = "annex";
  readonly capabilities = { ...COPILOT_CAPABILITIES, forkBoundaries: false };
  readonly permissionPolicy = undefined;
  private handles = new Map<string, (method: string, data: Record<string, unknown>) => Promise<unknown>>();
  private syncing = new Map<string, Promise<void>>();
  private lifetime = new AbortController();
  constructor(private channel: Channel, private home: string, private owns: (id: string) => boolean) {
    void channel.closed.then(() => this.lifetime.abort());
  }
  async dispatch(method: string, data: Record<string, unknown>) {
    const handler = typeof data.handle === "string" && this.handles.get(data.handle);
    if (!handler) {
      if (method === "event") return;
      throw new Error("Session handle expired.");
    }
    return handler(method, data);
  }
  async start() { if (!this.channel.online()) throw new Error("Worker offline."); }
  async stop() { this.channel.terminate(); }
  async fence() { this.channel.terminate(); throw new Error("Disconnected; worker must fence before reconnecting."); }
  probeHealth() { return this.channel.call<boolean>("probe", {}); }
  listModels() { return this.channel.call<AgentModelInfo[]>("models", {}); }
  async listSessions(): Promise<never> { throw new Error("Chat list belongs to Bridge."); }
  async getSessionMetadata() { throw new Error("Use the parent session list."); }
  async deleteSession() { throw new Error("Worker data stays on the worker."); }
  createSession(config: AgentSessionConfig) { return this.openSession("create", String(config.sessionId), config); }
  resumeSession(id: string, config: AgentSessionConfig) { return this.openSession("resume", id, config); }

  async drained() { await Promise.allSettled(this.syncing.values()); }
  async catchUp(ids: string[], updated: (id: string) => void) {
    for (const id of ids) {
      if (!this.channel.online()) return;
      if (!this.owns(id)) continue;
      try { await this.sync(id); updated(id); }
      catch (error) { console.warn(`[annex] Could not refresh ${id}:`, error); }
    }
  }

  sync(id: string) {
    const next = (this.syncing.get(id) ?? Promise.resolve()).then(() => this.copyTail(id));
    this.syncing.set(id, next);
    return next.finally(() => { if (this.syncing.get(id) === next) this.syncing.delete(id); });
  }
  private async copyTail(id: string) {
    if (!this.owns(id)) throw new Error("Session is not bound to this worker.");
    const dir = join(this.home, "session-state", id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = await open(join(dir, "events.jsonl"), "a+", 0o600);
    try {
      let { size: offset } = await file.stat();
      for (;;) {
        const part = await this.channel.call<{ size: number; bytes: string }>("journal", { handle: id, id, offset });
        if (!Number.isSafeInteger(part.size) || part.size < offset || typeof part.bytes !== "string") {
          throw new Error("Worker history missing or truncated. Offline copy preserved.");
        }
        if (offset === part.size) break;
        const bytes = Buffer.from(part.bytes, "base64");
        if (!bytes.length || bytes.length + offset > part.size) throw new Error("Invalid journal chunk.");
        await file.appendFile(bytes);
        offset += bytes.length;
        if (offset === part.size) break;
      }
    } finally { await file.close(); }
  }

  private async openSession(method: "create" | "resume", id: string, config: AgentSessionConfig): Promise<AgentSession> {
    if (!isWireId(id) || !this.owns(id)) throw new Error("Session is not bound to this worker.");
    const handle = randomUUID();
    const listeners = new Set<AgentSessionEventHandler>();
    const tools = ((config.tools ?? []) as BridgeNativeTool[]).filter(tool => annexParentTools.has(tool.name));
    const hooks = isRecord(config.hooks) ? config.hooks : {};
    const callbacks = new Map(Object.entries(hooks));
    callbacks.set("shell", config.onShellAuthenticationRequest);
    let events = Promise.resolve();
    this.handles.set(handle, async (kind, data) => {
      if (!this.owns(id) || !this.channel.online()) throw new Error("Pairing no longer valid.");
      const { event, name, args, file, toolCallId, agentId } = data;
      if (kind === "event" && isRecord(event) && typeof event.type === "string") {
        const type = event.type;
        events = events.then(async () => {
          if (["user.message", "assistant.message", "tool.execution_complete", "session.idle", "session.error", "abort"].includes(type)) await this.sync(id);
          for (const listener of listeners) listener({ ...event, type });
        });
        return events;
      }
      if (kind === "callback" && Array.isArray(args) && typeof name === "string") {
        const callback = callbacks.get(name);
        if (typeof callback !== "function") throw new Error("Unsupported session callback.");
        return callback(args[0], { sessionId: id, signal: this.lifetime.signal });
      }
      const tool = tools.find(t => t.name === name);
      if (kind !== "tool" || !tool?.handler || !isRecord(args) || typeof toolCallId !== "string") throw new Error("Tool unavailable on worker.");
      let transfer: string | undefined;
      if (name === "send_attachment" || name === "publish_visual") {
        if (args.path !== undefined) throw new Error("Worker paths cannot open on the parent.");
        if (isRecord(file) && typeof file.bytes === "string" && typeof file.name === "string") {
          const safe = file.name.replace(/[^a-z0-9._-]/gi, "_").slice(-100);
          transfer = join(this.home, `${randomUUID()}-${safe}`);
          await writeFile(transfer, Buffer.from(file.bytes, "base64"), { flag: "wx", mode: 0o600 });
          args.path = transfer;
          args.displayName ??= safe;
        }
      }
      try {
        return await tool.handler(args, { sessionId: id, toolCallId, arguments: args, toolName: tool.name,
          ...(typeof agentId === "string" ? { agentId } : {}) });
      } finally { if (transfer) await unlink(transfer); }
    });
    const { workingDirectory, mcpServers, skillDirectories, instructionDirectories, pluginDirectories, provider,
      customAgents, systemMessage, ...portable } = config;
    try {
      const sections = isRecord(config.systemMessage) ? config.systemMessage.sections : undefined;
      const action = isRecord(sections) && isRecord(sections.last_instructions) ? sections.last_instructions.action : undefined;
      const detail = action === applyAdaptiveReplyDirective ? "adaptive" : action === applyConciseReplyDirective ? "concise" : "full";
      const opened = await this.channel.call<{ excluded: string[] }>(method, { handle, id,
        config: { ...portable, systemMessage: withoutTransforms(systemMessage), tools, hooks: Object.keys(hooks), detail } });
      await this.sync(id);
      const invoke = async (method: string, args: unknown[]) => {
        if (!this.owns(id)) throw new Error("Pairing no longer valid.");
        if (method === "send" && isRecord(args[0]) && Array.isArray(args[0].attachments)) {
          const attachments = [];
          for (const a of args[0].attachments) {
            if (a.type !== "file") { attachments.push(a); continue; }
            if ((await stat(a.path)).size > MAX_FRAME / 2) throw new Error("Attachment too large for Annex.");
            attachments.push({ type: "file", displayName: a.displayName, data: (await readFile(a.path)).toString("base64") });
          }
          args[0] = { ...args[0], attachments };
        }
        const result = await this.channel.call(method, { handle, args }, method === "requestElicitation" ? 0 : undefined);
        if (method === "release" && isRecord(result) && result.status === "released") {
          await events;
          await this.sync(id);
          this.handles.delete(handle);
        }
        return result;
      };
      const remote = Object.fromEntries(sessionMethods.map(key => [key, (...args: unknown[]) => invoke(key, args)])) as Pick<AgentSession, typeof sessionMethods[number]>;
      return {
        ...remote, sessionId: id, excludedTools: opened.excluded,
        on(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        async sendAndWait() { throw new Error("Use a normal chat turn on this worker."); },
        async truncateHistory() { throw new Error("Undo is unavailable for mirrored history."); },
      };
    } catch (error) { this.handles.delete(handle); throw error; }
  }
}
