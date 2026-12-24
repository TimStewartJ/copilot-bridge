import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createSkillCatalog, formatModelRolesBlock } from "../skill-catalog.js";
import { createUnattendedRunStore } from "../unattended-run-store.js";
import { getBridgeToolDefinitions } from "../agent-tools-mcp/register.js";
import { createNativeBridgeTools } from "../bridge-native-tools.js";
import { makeTestDir, setupTestDb } from "./helpers.js";
import { createTestApp } from "./test-app.js";

const SESSION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function writeSkill(dir: string, id: string, metadata: string[] = [], body = "Body"): void {
  mkdirSync(join(dir, id), { recursive: true });
  const frontmatter = metadata.length ? ["metadata:", ...metadata.map((entry) => `  ${entry}`)] : [];
  writeFileSync(join(dir, id, "SKILL.md"), ["---", `name: ${id}`, "description: d", ...frontmatter, "---", body].join("\n"));
}

describe("model roles block", () => {
  it("provides static routing and review policy without duplicating live model settings", () => {
    const block = formatModelRolesBlock();
    expect(block).toContain("Route delegated work by picking the matching agent_type");
    expect(block).toContain("<subagent_model_preferences>");
    expect(block).toContain("rubber-duck");
    expect(block).toContain("draw_reviewers");
    expect(block).toContain("read_session(agentModels: true)");
    expect(block).not.toContain("gpt-");
    expect(block).not.toContain("claude-");
  });
});

describe("unattended runs", () => {
  it("counts automated turns per chat until the user writes or dismisses it", () => {
    const store = createUnattendedRunStore(setupTestDb());
    store.noteTurn("chat-a", "defer", "2026-10-01T08:00:00.000Z");
    store.noteTurn("chat-a", "schedule", "2026-10-01T09:00:00.000Z");
    store.noteTurn("chat-a", "defer", "2026-10-01T10:00:00.000Z");
    expect(store.list()).toEqual([{
      sessionId: "chat-a", turnCount: 3, firstAt: "2026-10-01T08:00:00.000Z", lastAt: "2026-10-01T10:00:00.000Z", origins: ["defer", "schedule"],
    }]);
    store.clear("chat-a");
    expect(store.list()).toEqual([]);
  });
});

describe("playbook_select", () => {
  it("records an effective playbook or the direct path and names what to load", async () => {
    const { ctx } = createTestApp();
    const set = vi.spyOn(ctx.sessionManager, "setSessionPlaybook").mockImplementation(async (_id, playbook, source) => ({
      ...(playbook ? { playbook, source, label: playbook === "none" ? "Direct" : "Research" } : {}),
    }));
    ctx.skillCatalog = createSkillCatalog({
      getCopilotHome: () => ctx.copilotHome!,
      repoRoot: makeTestDir("empty-bundle"),
    });
    const homeSkills = join(ctx.copilotHome!, "skills");
    const playbookMetadata = ["bridge-kind: playbook", "bridge-evidence: sourced"];
    writeSkill(homeSkills, "research", playbookMetadata, "1. Open the canonical source.");
    writeSkill(homeSkills, "local-notes", ["bridge-extends: research"], "Save findings to the team notes.");
    const tool = getBridgeToolDefinitions(ctx).find((candidate) => candidate.name === "playbook_select")!;
    const invocation = { sessionId: SESSION, toolCallId: "call-1", toolName: "playbook_select", arguments: {} };

    const picked: any = await tool.handler({ playbook: "research", reason: "Cited answer needed" }, invocation);
    expect(set).toHaveBeenCalledWith(SESSION, "research", "agent");
    expect(picked).toMatchObject({ success: true, playbook: "research", requiredEvidence: ["sourced"], extensions: ["local-notes"] });
    expect(picked.steps).toContain("1. Open the canonical source.");
    expect(picked.steps).toContain("# Added on this machine by local-notes\n\nSave findings to the team notes.");
    expect(picked.steps).toMatch(/# Final step \(required\)\nBefore your final reply, call verify_complete .*it must include sourced/);
    expect(picked.message).toContain("verify_complete with evidence of kind sourced");
    expect(ctx.skillUsageStore!.list().map((usage) => usage.skillName).sort()).toEqual(["local-notes", "research"]);

    // Asking again for the active playbook returns its steps without taking over who chose it.
    vi.spyOn(ctx.sessionManager, "getSessionPlaybook").mockReturnValue({ playbook: "research", source: "user", label: "Research" });
    set.mockClear();
    expect(await tool.handler({ playbook: "research" }, invocation)).toMatchObject({ steps: expect.stringContaining("canonical source") });
    expect(set).not.toHaveBeenCalled();

    for (const source of ["agent", "user", "task", "schedule"] as const) {
      vi.mocked(ctx.sessionManager.getSessionPlaybook).mockReturnValue({ playbook: "research", source, label: "Research" });
      expect(await tool.handler({ playbook: "none" }, invocation)).toMatchObject({ success: true, playbook: "none" });
      expect(set).not.toHaveBeenCalled();
    }

    vi.mocked(ctx.sessionManager.getSessionPlaybook).mockReturnValue({ playbook: "feature", source: "agent" });
    const [native] = createNativeBridgeTools([tool]);
    const helper = { ...invocation, agentId: "reviewer" };
    const delegated = await native!.handler!({ playbook: "research" }, helper);
    expect(delegated).toMatchObject({ resultType: "success", textResultForLlm: expect.stringContaining("Open the canonical source") });
    await native!.handler!({ playbook: "none", newOutcome: true }, helper);
    expect(set).not.toHaveBeenCalled();
    await tool.handler({ playbook: "none", newOutcome: true }, invocation);
    expect(set).toHaveBeenCalledWith(SESSION, "none", "agent");
    set.mockClear();
    vi.mocked(ctx.sessionManager.getSessionPlaybook).mockReturnValue({});

    expect(await tool.handler({ playbook: "none" }, invocation)).toMatchObject({ success: true, playbook: "none" });
    expect(set).toHaveBeenCalledWith(SESSION, "none", "agent");
    const unknown: any = await tool.handler({ playbook: "astrology" }, invocation);
    expect(JSON.stringify(unknown)).toContain("Installed: research");

    const mainPath = join(homeSkills, "research", "SKILL.md");
    const extensionPath = join(homeSkills, "local-notes", "SKILL.md");
    writeSkill(homeSkills, "research", playbookMetadata, "Example step.\n".repeat(2_000));
    const long = await tool.handler({ playbook: "research" }, helper);
    expect(long).toMatchObject({
      success: true,
      steps: expect.stringContaining(`[truncated: read the rest with view]\n- ${mainPath}\n- ${extensionPath}`),
    });
  });

  it("leaves out the completion card for a playbook that reports in its reply", async () => {
    const { ctx } = createTestApp();
    vi.spyOn(ctx.sessionManager, "setSessionPlaybook").mockResolvedValue({ playbook: "helm", source: "agent", label: "Helm" });
    const homeSkills = join(ctx.copilotHome!, "skills");
    writeSkill(homeSkills, "helm", ["bridge-kind: playbook", "bridge-report: none"], "1. Read the latest state.");
    const tool = getBridgeToolDefinitions(ctx).find((candidate) => candidate.name === "playbook_select")!;
    const picked: any = await tool.handler({ playbook: "helm" }, { sessionId: SESSION, toolCallId: "call-1", toolName: "playbook_select", arguments: {} });
    expect(picked.steps).toContain("1. Read the latest state.");
    expect(picked.steps).not.toContain("verify_complete");
    expect(picked.message).not.toContain("verify_complete");
  });
});

describe("unattended run routes", () => {
  it("lists runs with their task, starts a review in the chat and dismisses", async () => {
    const { app, ctx } = createTestApp();
    const { default: request } = await import("supertest");
    const task = ctx.taskStore.createTask("Rental watch");
    vi.spyOn(ctx.sessionManager, "listSessionsFromDisk").mockResolvedValue([{ sessionId: SESSION, summary: "Nightly watch" }]);
    ctx.taskStore.linkSession(task.id, SESSION);
    ctx.unattendedRunStore!.noteTurn(SESSION, "schedule");
    ctx.taskStore.updateTask(task.id, { muted: true });
    expect((await request(app).get("/api/unattended-runs")).body.runs).toEqual([]);
    await request(app).post(`/api/unattended-runs/${SESSION}/review`).expect(404);
    ctx.taskStore.updateTask(task.id, { muted: false });
    ctx.sessionTitles.setTitle(SESSION, "Listings near the park");
    const listed = await request(app).get("/api/unattended-runs");
    expect(listed.body.runs).toMatchObject([{ sessionId: SESSION, turnCount: 1, taskTitle: "Rental watch", title: "Listings near the park" }]);

    const startWork = vi.spyOn(ctx.sessionManager, "startWork");
    await request(app).post(`/api/unattended-runs/${SESSION}/review`).expect(200);
    expect(startWork).toHaveBeenCalledWith(SESSION, "/review-unattended");

    await request(app).delete(`/api/unattended-runs/${SESSION}`).expect(200);
    expect((await request(app).post(`/api/unattended-runs/${SESSION}/review`)).status).toBe(404);
  });
});
