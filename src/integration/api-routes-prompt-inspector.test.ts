import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROMPT_CAPTURE_PATH, PROMPT_OVERRIDES_PATH } from "../shared/prompt-inspector.js";
import * as backends from "../server/agent-backend/index.js";
import type { AgentBackend } from "../server/agent-backend/index.js";
import { RuntimeFenceError } from "../server/agent-backend/runtime-fence.js";
import { parseCapturedBody } from "../server/prompt-capture-body.js";
import { createCaptureRoot, fillCaptureHome, removeAbandonedCaptureRoots, removeCaptureRoot } from "../server/prompt-capture-home.js";
import { makeInertConfig, PromptCaptureFailure } from "../server/prompt-inspector.js";
import { makeTestDir } from "../server/__tests__/helpers.js";
import { createTestApp } from "../server/__tests__/test-app.js";

afterEach(() => vi.restoreAllMocks());

describe("prompt inspector", () => {
  it.each([
    [{}, "no chat type"],
    [{ chatType: "schedule" }, "unknown chat type"],
    [{ chatType: "helm", taskId: "task-1" }, "a task for Helm"],
    [{ chatType: "task", taskId: "missing" }, "an unknown task"],
    [{ chatType: "task", mcpServerIds: ["missing"] }, "an unknown MCP server"],
    [{ chatType: "task", disabledTools: "bash" }, "tools that are not a list"],
    [{ chatType: "task", tools: [] }, "an unknown field"],
  ])("refuses %j (%s) without storing the reply", async (body, _reason) => {
    const { app } = createTestApp();
    const response = await request(app).post(PROMPT_CAPTURE_PATH).send(body).expect(400);
    expect(response.body).toMatchObject({ code: "invalid_request", error: expect.any(String) });
    expect(response.headers["cache-control"]).toContain("no-store");
  });

  it("answers a second capture with busy and hides unexpected error text", async () => {
    const { app, ctx } = createTestApp();
    const capture = vi.spyOn(ctx.promptInspector!, "capture");
    capture.mockRejectedValueOnce(new PromptCaptureFailure("busy", "Another capture is running."));
    await request(app).post(PROMPT_CAPTURE_PATH).send({ chatType: "task" }).expect(409)
      .expect(({ body }) => expect(body.code).toBe("busy"));
    capture.mockRejectedValueOnce(new Error("secret detail"));
    const failed = await request(app).post(PROMPT_CAPTURE_PATH).send({ chatType: "task" }).expect(500);
    expect(failed.body.code).toBe("failed");
    expect(failed.text).not.toContain("secret detail");
  });

  it("replaces every tool handler, keeping definitions and existing exclusions", async () => {
    const handler = vi.fn();
    const config = makeInertConfig({ excludedTools: ["always_off"], tools: [{ name: "act", description: "Acts.", handler }] }, ["extra_off"]);
    expect(config.excludedTools).toEqual(["always_off", "extra_off"]);
    const [tool] = config.tools as Array<{ name: string; description: string; handler(): Promise<unknown> }>;
    expect(tool).toMatchObject({ name: "act", description: "Acts." });
    expect(await tool!.handler()).toMatchObject({ resultType: "denied" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("changes one override at a time and keeps the others", async () => {
    const { app, ctx } = createTestApp();
    const path = (key: string) => `${PROMPT_OVERRIDES_PATH}/${encodeURIComponent(key)}`;
    ctx.settingsStore.updateSettings({ userName: "Alex Example" });
    await request(app).put(path("section:tone")).send({ mode: "cli" }).expect(200);
    const both = await request(app).put(path("piece:research")).send({ mode: "custom", text: "Mine" }).expect(200);
    expect(both.body).toEqual({ "section:tone": { mode: "cli" }, "piece:research": { mode: "custom", text: "Mine" } });
    await request(app).put(path("piece:research")).send({ mode: "cli" }).expect(400);
    await request(app).put(path("piece:research")).send({ mode: "off", text: "Mine" }).expect(400);
    await request(app).put(path("piece:research")).expect(400);
    await request(app).put(path("tone")).send({ mode: "off" }).expect(400);
    const left = await request(app).delete(path("section:tone")).expect(200);
    expect(left.body).toEqual({ "piece:research": { mode: "custom", text: "Mine" } });
    expect(ctx.settingsStore.getSettings()).toMatchObject({ userName: "Alex Example", promptOverrides: left.body });
  });

  it("removes the copied sign-in after a failed fence and still takes the next capture", async () => {
    const { ctx } = createTestApp();
    const homes: string[] = [];
    vi.spyOn(backends, "createAgentBackend").mockImplementation((options) => {
      homes.push(options.clientEnv!.COPILOT_HOME!);
      return Object.assign(Object.create(null) as AgentBackend, {
        start: async () => { await writeFile(join(homes.at(-1)!, "config.json"), "{}"); },
        getAccountAuth: async () => ({}), stop: async () => {},
        getConnectionStatus: () => ({ state: "connected", pid: 1 }),
        fence: async () => { throw new RuntimeFenceError("Unknown owner", false); },
      });
    });
    for (let round = 0; round < 2; round++) {
      await expect(ctx.promptInspector!.capture({ chatType: "task" })).rejects.toMatchObject({ code: "not_signed_in" });
    }
    expect(homes).toHaveLength(2);
    expect(homes.some((home) => existsSync(home))).toBe(false);
  });

  it("sweeps folders of dead processes, even one that had this PID, but not its own", async () => {
    const own = await createCaptureRoot();
    const earlier = join(tmpdir(), `copilot-bridge-prompt-${process.pid}-earlier0-fixture`);
    await mkdir(earlier);
    await removeAbandonedCaptureRoots();
    expect([existsSync(own), existsSync(earlier)]).toEqual([true, false]);
    await removeCaptureRoot(own);
  });

  it("carries the account's feature state and only the active sign-in into the private home", async () => {
    const source = makeTestDir("prompt-capture-source");
    const account = { host: "https://example.com", login: "user" };
    const other = { host: "https://example.com", login: "other" };
    await writeFile(join(source, "config.json"), JSON.stringify({
      lastLoggedInUser: account, loggedInUsers: [account, other], staff: false,
      expAssignmentsCache: { user: { Features: ["example"] } }, firstLaunchAt: "2026-01-01",
      authTokens: { "https://example.com:user": "one", "https://example.com:other": "two" },
    }));
    const root = await createCaptureRoot();
    const home = await fillCaptureHome(root, source, { copyLogin: true });
    const config: unknown = JSON.parse(await readFile(join(home.copilotHome, "config.json"), "utf8"));
    await removeCaptureRoot(root);
    expect(config).toEqual({
      lastLoggedInUser: account, loggedInUsers: [account], staff: false,
      expAssignmentsCache: { user: { Features: ["example"] } }, authTokens: { "https://example.com:user": "one" },
    });
  });

  it("reads Anthropic system blocks apart and marks tools the agent must search for", () => {
    const body = parseCapturedBody("anthropic-messages", JSON.stringify({
      model: "example", system: [{ type: "text", text: "One" }, { type: "text", text: "Two" }], messages: [{ role: "user", content: "Hi" }],
      tools: [{ name: "now", input_schema: {} }, { name: "later", input_schema: {}, defer_loading: true }],
    }));
    expect(body.systemPrompt).toBe("One\n\nTwo");
    const responses = parseCapturedBody("responses", JSON.stringify({
      model: "example", input: [
        { role: "developer", content: [{ type: "input_text", text: "One" }, { type: "input_text", text: "Two" }] },
        { role: "user", content: "Hi" },
      ],
    }));
    expect([responses.systemPrompt, responses.messages.length]).toEqual(["One\n\nTwo", 1]);
    expect(body.tools.map((tool) => [tool.name, tool.deferred])).toEqual([["now", undefined], ["later", true]]);
  });
});
