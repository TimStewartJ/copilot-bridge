import type { PromptMessage, PromptWireFormat } from "../shared/prompt-inspector.js";
import { isRecord } from "../shared/is-record.js";

export interface CapturedTool {
  name: string;
  description: string;
  definition: string;
  /** Sent with the request, but hidden from the agent until it searches for it. */
  deferred?: true;
}

export interface CapturedBody {
  model: string;
  systemPrompt: string;
  messages: PromptMessage[];
  tools: CapturedTool[];
}

/** The inference API a URL belongs to; undefined for any other address. */
export function wireFormatOf(url: string): PromptWireFormat | undefined {
  const path = new URL(url).pathname.replace(/\/+$/, "");
  if (path.endsWith("/chat/completions")) return "chat-completions";
  if (path.endsWith("/responses")) return "responses";
  if (path.endsWith("/messages")) return "anthropic-messages";
  return undefined;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content === undefined || content === null ? "" : JSON.stringify(content, null, 2);
  return content.map((part: unknown) =>
    typeof part === "string" ? part : isRecord(part) && typeof part.text === "string" ? part.text : JSON.stringify(part, null, 2),
  ).join("");
}

function toMessage(item: unknown): PromptMessage {
  if (isRecord(item) && typeof item.role === "string" && item.content !== undefined) {
    return { role: item.role, text: contentText(item.content) };
  }
  const type = isRecord(item) && typeof item.type === "string" ? item.type : "unknown";
  return { role: type, text: contentText(typeof item === "string" ? item : [item]) };
}

/** Each block is a part of its own to the model, as the CLI's own record of the prompt shows. */
function promptText(content: unknown): string {
  return Array.isArray(content) ? content.map((block: unknown) => contentText([block])).join("\n\n") : contentText(content);
}

const SYSTEM_ROLES = new Set(["system", "developer"]);

function toTool(tool: unknown): CapturedTool {
  const definition = JSON.stringify(tool);
  const wrapped = isRecord(tool) && isRecord(tool.function) ? tool.function : tool;
  if (!isRecord(wrapped)) return { name: "unknown", description: "", definition };
  const deferred = [tool, wrapped].some((level) => isRecord(level) && level.defer_loading === true);
  const name = [wrapped.name, wrapped.type].find((value): value is string => typeof value === "string") ?? "unknown";
  return { name, description: typeof wrapped.description === "string" ? wrapped.description : "", definition, ...(deferred ? { deferred } : {}) };
}

/** Reads an inference request in its own API's shape. Throws when it is not one. */
export function parseCapturedBody(format: PromptWireFormat, rawBody: string): CapturedBody {
  const body: unknown = JSON.parse(rawBody);
  if (!isRecord(body)) throw new Error("The request is not a JSON object");
  const items = format === "responses" ? body.input : body.messages;
  const list: unknown[] = Array.isArray(items) ? items : items === undefined ? [] : [items];
  const messages = list.map(toMessage);
  const system = format === "responses" ? body.instructions : body.system;
  let systemPrompt = promptText(system);
  if (!systemPrompt) {
    // Later system messages are reminders inside the conversation, not the prompt.
    const found = messages.findIndex((message) => !SYSTEM_ROLES.has(message.role));
    const leading = found < 0 ? messages.length : found;
    systemPrompt = list.slice(0, leading).map((item) => promptText(isRecord(item) ? item.content : item)).join("\n\n");
    messages.splice(0, leading);
  }
  return {
    model: typeof body.model === "string" ? body.model : "",
    systemPrompt,
    messages,
    tools: Array.isArray(body.tools) ? body.tools.map(toTool) : [],
  };
}
