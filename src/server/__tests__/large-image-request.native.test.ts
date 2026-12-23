import { CopilotClient } from "@microsoft/copilot-sdk";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { isRecord } from "../../shared/is-record.js";
import { CopilotBackend } from "../agent-backend/copilot-backend.js";
import { fixtureClientOptions, fixtureProvider } from "./copilot-fixture-options.js";
import { stopCopilotRuntime } from "./copilot-native-runtime.js";
import { makeTestDir } from "./helpers.js";

const MODEL = "claude-fake-vision";
/** Google Vertex answers a Claude request above about this size with an empty 400. */
const PROVIDER_CAP_BYTES = 30_000_000;
const IMAGE_SIDE = 690; // About 1.9 MB as base64.
const IMAGE_COUNT = 17;

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** A PNG of random pixels, which does not compress, so its size is predictable. */
function noisePng(side: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  const rows = Buffer.concat(Array.from({ length: side }, () => Buffer.concat([Buffer.from([0]), randomBytes(side * 3)])));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header), pngChunk("IDAT", deflateSync(rows, { level: 0 })), pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };

function messageStream(model: unknown, blocks: Block[], stopReason: string): string {
  const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  return [
    event("message_start", { message: {
      id: "msg_fixture", type: "message", role: "assistant", model, content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 },
    } }),
    ...blocks.flatMap((block, index) => [
      event("content_block_start", { index, content_block: block.type === "text" ? { type: "text", text: "" } : { ...block, input: {} } }),
      event("content_block_delta", { index, delta: block.type === "text"
        ? { type: "text_delta", text: block.text }
        : { type: "input_json_delta", partial_json: JSON.stringify(block.input) } }),
      event("content_block_stop", { index }),
    ]),
    event("message_delta", { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 10 } }),
    event("message_stop", {}),
  ].join("");
}

// If this fails, a Claude chat with many images gets stuck again wherever Vertex serves it.
it("the runtime recovers by itself when a provider refuses a large image request with an empty 400", async () => {
  const home = makeTestDir("large-image-request");
  const paths = await Promise.all(Array.from({ length: IMAGE_COUNT }, async (_, index) => {
    const path = join(home, `noise-${index}.png`);
    await writeFile(path, noisePng(IMAGE_SIDE));
    return path;
  }));

  const requests: Array<{ status: number; images: number }> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      const input: unknown = request.method === "POST" ? JSON.parse(body.toString("utf8")) : undefined;
      if (!isRecord(input) || !Array.isArray(input.messages)) { response.writeHead(404).end(); return; }
      const status = body.length > PROVIDER_CAP_BYTES ? 400 : 200;
      requests.push({ status, images: body.toString("latin1").split('"type":"base64"').length - 1 });
      if (status === 400) { response.writeHead(400).end(); return; }
      const viewed = input.messages.length > 1;
      response.setHeader("Content-Type", "text/event-stream");
      response.end(viewed
        ? messageStream(input.model, [{ type: "text", text: "Done." }], "end_turn")
        : messageStream(input.model, paths.map((path, index) => ({ type: "tool_use", id: `call_${index}`, name: "view", input: { path } })), "tool_use"));
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject).listen(0, "127.0.0.1", resolve); });

  const env = { ...process.env, COPILOT_HOME: home, BRIDGE_WORKSPACE_DIR: join(home, "bridge-workspace") };
  const backend = new CopilotBackend(new CopilotClient(fixtureClientOptions(env, join(home, "session-state"))), { localStdioOwnership: true });
  try {
    await backend.start();
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback address");
    const session = await backend.createSession({
      model: MODEL,
      ...fixtureProvider({ type: "anthropic", baseUrl: `http://127.0.0.1:${address.port}`, apiKey: "fixture" }, MODEL),
      modelCapabilities: { supports: { vision: true }, limits: { max_prompt_tokens: 900_000, max_context_window_tokens: 1_000_000 } },
      onPermissionRequest: () => ({ kind: "approve-once" }),
    } as never);
    const errors: unknown[] = [];
    session.on((event: { type?: string; data?: unknown }) => { if (event.type === "session.error") errors.push(event.data); });
    await session.sendAndWait({ prompt: "View the images." }, null);
    expect(errors).toEqual([]);
    expect(requests).toContainEqual({ status: 400, images: IMAGE_COUNT });
    expect(requests.at(-1)).toEqual({ status: 200, images: IMAGE_COUNT });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
    await stopCopilotRuntime(backend, home);
  }
}, 300_000);
