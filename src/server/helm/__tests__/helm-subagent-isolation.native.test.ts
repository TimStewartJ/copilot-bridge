import { CopilotClient } from "@microsoft/copilot-sdk";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isRecord } from "../../../shared/is-record.js";
import { defineBridgeTool } from "../../agent-tools-mcp/adapter.js";
import { CopilotBackend } from "../../agent-backend/copilot-backend.js";
import { buildCopilotClientOptions } from "../../copilot-client-options.js";
import { makeTestDir, registerTestAppCleanup } from "../../__tests__/helpers.js";
import { fixtureProvider } from "../../__tests__/copilot-fixture-options.js";
import { stopCopilotRuntime } from "../../__tests__/copilot-native-runtime.js";
import { applyHelmSessionProfile } from "../helm-session-profile.js";

const RESEARCHER_PROMPT = "HELM_RESEARCHER_MARKER Return only read-only findings.";

function requestToolNames(request: Record<string, unknown> | undefined): string[] {
  if (!request || !Array.isArray(request.tools)) return [];
  return request.tools
    .map((tool: unknown) => (isRecord(tool) && isRecord(tool.function) && typeof tool.function.name === "string" ? tool.function.name : ""))
    .filter(Boolean);
}

function systemText(request: Record<string, unknown>): string {
  const first = Array.isArray(request.messages) ? request.messages[0] : undefined;
  return isRecord(first) && typeof first.content === "string" ? first.content : "";
}

describe("Helm native subagent read-only isolation", () => {
  it("caps both custom researcher and built-in subagents to read-only tools and preserves sessionId", async ({ signal }) => {
    const home = makeTestDir("helm-subagent-isolation");
    const cwd = join(home, "workspace");
    const requests: Record<string, unknown>[] = [];
    const seenSessionIds: Array<string | undefined> = [];
    const scriptedByMatch: Array<{ match: (req: Record<string, unknown>) => boolean; message: Record<string, unknown> }> = [];
    const server = createServer((request, response) => {
      if (request.method !== "POST") { response.writeHead(405).end(); return; }
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => { body += chunk; });
      request.on("end", () => {
        const input: unknown = JSON.parse(body);
        if (!isRecord(input) || request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return; }
        requests.push(input);
        const matchIndex = scriptedByMatch.findIndex((entry) => entry.match(input));
        const scripted = matchIndex >= 0 ? scriptedByMatch.splice(matchIndex, 1)[0]!.message : undefined;
        const message = scripted ?? { role: "assistant", content: "Done." };
        const finishReason = scripted ? "tool_calls" : "stop";
        if (input.stream === true) {
          response.setHeader("Content-Type", "text/event-stream");
          response.end(`data: ${JSON.stringify({
            id: "fixture", object: "chat.completion.chunk", created: 0, model: input.model,
            choices: [{ index: 0, delta: message, finish_reason: finishReason }],
          })}\n\ndata: [DONE]\n\n`);
        } else {
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify({
            id: "fixture", object: "chat.completion", created: 0, model: input.model,
            choices: [{ index: 0, message, finish_reason: finishReason }],
          }));
        }
      });
    });

    const client = new CopilotClient(buildCopilotClientOptions({ ...process.env, COPILOT_HOME: home }));
    const backend = new CopilotBackend(client, { localStdioOwnership: true });
    await mkdir(cwd);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const cleanup = registerTestAppCleanup(async () => {
      try { await stopCopilotRuntime(backend); }
      finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      }
    });
    try {
      await backend.start();
      signal.throwIfAborted();
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected loopback address");

      const readTool = defineBridgeTool("read_source", {
        description: "Read-only source lookup.",
        parameters: { type: "object", properties: { q: { type: "string" } } },
        handler: async (_args: { q?: string }, invocation) => {
          seenSessionIds.push(invocation.sessionId);
          return { ok: true };
        },
      });
      const publishTool = defineBridgeTool("helm_publish", {
        description: "Publish brief.",
        parameters: { type: "object", properties: {} },
        handler: async () => ({ ok: true }),
      });

      const profiled = {
        ...applyHelmSessionProfile(
          {
            model: "gpt-5-mini",
            memory: { enabled: false },
          },
          {
            tools: [readTool, publishTool],
            workingDirectory: cwd,
            systemPrompt: "PARENT_HELM_PROMPT",
            extraAvailableTools: ["task", "read_agent", "web_fetch"],
            customAgents: [{
              name: "researcher",
              description: "Read-only researcher.",
              prompt: RESEARCHER_PROMPT,
              tools: ["read_source", "web_fetch"],
            }],
          },
        ),
        ...fixtureProvider({ type: "openai", baseUrl: `http://127.0.0.1:${address.port}/v1`, wireApi: "completions" }),
      } as Record<string, unknown>;

      const session = await backend.createSession(profiled);
      // 1. Spawn custom researcher subagent and have it invoke read_source.
      scriptedByMatch.push({
        match: (req) => systemText(req).includes("PARENT_HELM_PROMPT"),
        message: {
          role: "assistant", content: null,
          tool_calls: [{
            index: 0, id: "call_researcher", type: "function",
            function: {
              name: "task",
              arguments: JSON.stringify({
                name: "sub-researcher", agent_type: "researcher", mode: "sync",
                description: "Check read-only source", prompt: "Call read_source once.",
              }),
            },
          }],
        },
      });
      scriptedByMatch.push({
        match: (req) => systemText(req).includes("HELM_RESEARCHER_MARKER"),
        message: {
          role: "assistant", content: null,
          tool_calls: [{
            index: 0, id: "call_read_source", type: "function",
            function: { name: "read_source", arguments: JSON.stringify({ q: "test" }) },
          }],
        },
      });
      await session.sendAndWait({ prompt: "Run researcher." }, null);

      const researcherReq = requests.find((req) => systemText(req).includes("HELM_RESEARCHER_MARKER"));
      expect(researcherReq).toBeDefined();
      const researcherTools = requestToolNames(researcherReq);
      expect(researcherTools).toContain("read_source");
      expect(researcherTools).toContain("web_fetch");
      expect(researcherTools).not.toContain("helm_publish");
      expect(researcherTools).not.toContain("task");
      expect(researcherTools).not.toContain("bash");
      expect(researcherTools).not.toContain("powershell");
      expect(researcherTools).not.toContain("edit");
      expect(researcherTools).not.toContain("create");
      expect(seenSessionIds).toEqual([session.sessionId]);

      // 2. Probe built-in general-purpose subagent to prove parent availableTools blocks writes.
      const beforeGp = requests.length;
      scriptedByMatch.push({
        match: (req) => systemText(req).includes("PARENT_HELM_PROMPT"),
        message: {
          role: "assistant", content: null,
          tool_calls: [{
            index: 0, id: "call_gp", type: "function",
            function: {
              name: "task",
              arguments: JSON.stringify({
                name: "sub-gp", agent_type: "general-purpose", mode: "sync",
                description: "Probe general-purpose tools", prompt: "Report status.",
              }),
            },
          }],
        },
      });
      await session.sendAndWait({ prompt: "Probe gp." }, null);
      const gpReqs = requests.slice(beforeGp).filter((req) => !systemText(req).includes("PARENT_HELM_PROMPT"));
      expect(gpReqs.length).toBeGreaterThanOrEqual(1);
      const allowedParentTools = new Set(["read_source", "helm_publish", "task", "read_agent", "web_fetch"]);
      for (const req of gpReqs) {
        const gpTools = requestToolNames(req);
        expect(gpTools.every((name) => allowedParentTools.has(name))).toBe(true);
        expect(gpTools).not.toContain("bash");
        expect(gpTools).not.toContain("powershell");
        expect(gpTools).not.toContain("edit");
        expect(gpTools).not.toContain("create");
      }

      await session.release();
    } finally {
      await cleanup();
    }
  });
});
