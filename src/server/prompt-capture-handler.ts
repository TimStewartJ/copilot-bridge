import { promisify } from "node:util";
import * as zlib from "node:zlib";
import { CopilotRequestHandler, CopilotWebSocketHandler, type CopilotRequestContext } from "@microsoft/copilot-sdk";
import type { PromptWireFormat } from "../shared/prompt-inspector.js";
import { wireFormatOf } from "./prompt-capture-body.js";

/** Account and model catalog reads the CLI makes before a turn. Everything else is refused. */
const METADATA_PATHS = new Set(["/meta", "/models"]);
const ROOT_INTERACTION = "conversation-agent";

export interface CapturedRequest {
  format: PromptWireFormat;
  rawBody: string;
}

type RequestIdentity = Pick<CopilotRequestContext, "sessionId" | "agentId" | "parentAgentId" | "interactionType">;

const inflate: Record<string, ((data: Uint8Array) => Promise<Buffer>) | undefined> = {
  gzip: promisify(zlib.gunzip),
  br: promisify(zlib.brotliDecompress),
  deflate: promisify(zlib.inflate),
  // Added to Node 22 after the oldest version the Bridge supports.
  ...(typeof zlib.zstdDecompress === "function" ? { zstd: promisify(zlib.zstdDecompress) } : {}),
};

async function readBody(request: Request): Promise<string> {
  const encoding = request.headers.get("content-encoding")?.trim().toLowerCase();
  if (!encoding || encoding === "identity") return request.text();
  const decode = inflate[encoding];
  if (!decode) throw new Error("Unsupported request encoding");
  return (await decode(new Uint8Array(await request.arrayBuffer()))).toString("utf8");
}

function refusal(): Response {
  return Response.json({ error: { message: "The prompt inspector does not send requests.", code: "invalid_request_error" } }, { status: 400 });
}

/** Swallows a WebSocket connection: it has no upstream and never replies. */
class SinkWebSocket extends CopilotWebSocketHandler {
  constructor(private readonly opened: CopilotRequestContext, private readonly receive: (body: string, context: CopilotRequestContext) => boolean) {
    super(opened);
  }

  async sendRequestMessage(data: string | Uint8Array, context?: CopilotRequestContext): Promise<void> {
    const body = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
    if (!this.receive(body, context ?? this.opened)) await this.close();
  }
}

/** Takes each expected chat's first model request and lets no model request leave. */
export class PromptCaptureHandler extends CopilotRequestHandler {
  /** True once a model-service request other than an expected chat's was refused. */
  refusedOther = false;
  private readonly waiting = new Map<string, (request: CapturedRequest) => void>();
  private readonly needle: string;

  constructor(userMessage: string) {
    super();
    this.needle = JSON.stringify(userMessage).slice(1, -1);
  }

  /** Settles once with the chat's request. */
  expect(sessionId: string): Promise<CapturedRequest> {
    return new Promise((resolve) => { this.waiting.set(sessionId, resolve); });
  }

  private chatOf(body: string, context: RequestIdentity): ((request: CapturedRequest) => void) | undefined {
    // The root agent's id is the session's own; a sub-agent has another id and a parent.
    const isRoot = (context.agentId === undefined || context.agentId === context.sessionId)
      && context.parentAgentId === undefined
      && context.interactionType === ROOT_INTERACTION;
    return isRoot && context.sessionId && body.includes(this.needle) ? this.waiting.get(context.sessionId) : undefined;
  }

  private receive(body: string, context: CopilotRequestContext): boolean {
    const format = wireFormatOf(context.url);
    const deliver = this.chatOf(body, context);
    if (!format || !deliver) {
      this.refusedOther = true;
      return false;
    }
    // A credential in the body must never reach the browser.
    const credentials = ["authorization", "x-api-key"].flatMap((wanted) =>
      Object.entries(context.headers).flatMap(([name, values]) => name.toLowerCase() === wanted ? values ?? [] : []));
    if (credentials.some((value) => { const token = value.replace(/^\S+\s+/, ""); return token.length > 0 && body.includes(token); })) return false;
    deliver({ format, rawBody: body });
    return true;
  }

  protected override async sendRequest(request: Request, context: CopilotRequestContext): Promise<Response> {
    if (request.method === "GET" && request.body === null && METADATA_PATHS.has(new URL(request.url).pathname)) {
      return fetch(request, { signal: context.signal, redirect: "error" });
    }
    if (request.method === "POST") this.receive(await readBody(request), context);
    return refusal();
  }

  protected override async openWebSocket(context: CopilotRequestContext): Promise<CopilotWebSocketHandler> {
    return new SinkWebSocket(context, (body, message) => this.receive(body, { ...message, url: context.url, headers: context.headers }));
  }
}
