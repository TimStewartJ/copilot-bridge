import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createSkillPackManager } from "../skill-packs.js";
import { createSkillCatalog, formatModelRolesBlock } from "../skill-catalog.js";
import { createUnattendedRunStore } from "../unattended-run-store.js";
import { createSettingsStore } from "../settings-store.js";
import { getBridgeToolDefinitions } from "../agent-tools-mcp/register.js";
import { createNativeBridgeTools } from "../bridge-native-tools.js";
import type { SkillPackConfig } from "../../shared/skill-packs.js";
import { makeTestDir, setupTestDb } from "./helpers.js";
import { createTestApp } from "./test-app.js";

const SESSION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function writeSkill(dir: string, id: string, metadata: string[] = [], body = "Body"): void {
  mkdirSync(join(dir, id), { recursive: true });
  const frontmatter = metadata.length ? ["metadata:", ...metadata.map((entry) => `  ${entry}`)] : [];
  writeFileSync(join(dir, id, "SKILL.md"), ["---", `name: ${id}`, "description: d", ...frontmatter, "---", body].join("\n"));
}

describe("skill pack manager", () => {
  it("clones a new git pack, fetches an existing one, and keeps the last good sync when a fetch fails", async () => {
    const dataDir = makeTestDir("packs-data");
    const pack: SkillPackConfig = { id: "team", name: "Team", source: { kind: "git", url: "https://git.example.com/team/skills.git", ref: "main" } };
    const calls: string[][] = [];
    let fetchFails = false;
    const runGit = vi.fn(async (_cwd: string, args: string[]) => {
      calls.push(args);
      if (args[0] === "clone") writeSkill(join(args.at(-1)!, "skills"), "packed");
      if (args[0] === "clone") mkdirSync(join(args.at(-1)!, ".git"), { recursive: true });
      if (args[0] === "fetch" && fetchFails) return { ok: false as const, error: "network unreachable" };
      if (args[0] === "rev-parse") return { ok: true as const, output: "abc1234" };
      return { ok: true as const, output: "" };
    });
    const onChanged = vi.fn();
    const manager = createSkillPackManager({ dataDir, getPacks: () => [pack], runGit, onChanged, removeTree: async () => {} });

    const cloned = await manager.sync("team");
    expect(calls[0]).toEqual(["clone", "--depth", "1", "--branch", "main", "--", pack.source.kind === "git" ? pack.source.url : "", join(dataDir, "skill-packs", "team")]);
    expect(cloned).toMatchObject({ state: "ready", commit: "abc1234", skillCount: 1 });
    expect(onChanged).toHaveBeenCalledTimes(1);

    await manager.sync("team");
    expect(calls.map((args) => args[0])).toEqual(["clone", "rev-parse", "remote", "fetch", "reset", "rev-parse"]);

    fetchFails = true;
    const failed = await manager.sync("team");
    expect(failed).toMatchObject({ state: "error", commit: "abc1234", error: expect.stringContaining("network unreachable") });
    // A pack with a good earlier checkout keeps loading while its source is unreachable.
    expect(manager.activeRoots().map((root) => root.id)).toEqual(["team"]);
  });

  it("loads untagged packs everywhere and tagged packs only for matching tasks, skipping missing folders", async () => {
    const present = makeTestDir("pack-present");
    const packs: SkillPackConfig[] = [
      { id: "everywhere", name: "Everywhere", source: { kind: "folder", path: present } },
      { id: "work", name: "Work", source: { kind: "folder", path: present }, tags: ["Work"] },
      { id: "off", name: "Off", source: { kind: "folder", path: present }, enabled: false },
      { id: "gone", name: "Gone", source: { kind: "folder", path: join(present, "missing") } },
    ];
    const manager = createSkillPackManager({ dataDir: makeTestDir("packs-data"), getPacks: () => packs });
    const statuses = await manager.listStatuses();
    expect(statuses.find((status) => status.id === "gone")).toMatchObject({ state: "missing" });
    expect(manager.activeRoots().map((root) => root.id)).toEqual(["everywhere"]);
    expect(manager.activeRoots(["work"]).map((root) => root.id)).toEqual(["everywhere", "work"]);
    expect(manager.activeRoots([], { ignoreTags: true }).map((root) => root.id)).toEqual(["everywhere", "work"]);
  });
});

describe("skill pack settings", () => {
  it.each([
    [[{ id: "Bad Id", name: "x", source: { kind: "folder", path: "/x" } }], /lower-case/],
    [[{ id: "a", name: "x", source: { kind: "git", url: "--upload-pack=evil" } }], /git URL/],
    [[{ id: "a", name: "x", source: { kind: "git", url: "https://git.example.com/a.git", ref: "../main" } }], /branch or tag/],
    [[{ id: "a", name: "x", source: { kind: "folder", path: "relative/path" } }], /absolute/],
    [[{ id: "a", name: "x", source: { kind: "folder", path: "/x" } }, { id: "a", name: "y", source: { kind: "folder", path: "/y" } }], /twice/],
  ])("rejects invalid pack %#", (skillPacks, message) => {
    const store = createSettingsStore(setupTestDb());
    expect(() => store.updateSettings({ skillPacks } as never)).toThrow(message);
  });

  it("stores a normalized pack list and clears it with an empty list", () => {
    const store = createSettingsStore(setupTestDb());
    store.updateSettings({ skillPacks: [{ id: "team", name: " Team ", source: { kind: "git", url: "https://git.example.com/a.git" }, enabled: true, tags: ["Work", "Work", " "] }] });
    expect(store.getSettings().skillPacks).toEqual([{ id: "team", name: "Team", source: { kind: "git", url: "https://git.example.com/a.git" }, tags: ["Work"] }]);
    store.updateSettings({ skillPacks: [] });
    expect(store.getSettings().skillPacks).toBeUndefined();
  });
});

describe("model roles block", () => {
  it("separates routine defaults from fresh reviewer draws even before the catalog loads", () => {
    const block = formatModelRolesBlock({
      modelPresets: { preset1: { model: "gpt-fast" }, preset3: { model: "claude-deep" } },
      modelRoles: { reviewers: { tier: "preset3" }, writer: { family: "claude" } },
    });
    expect(block).toContain("Route delegated work by picking the matching agent_type");
    expect(block).toContain("- helpers (explore, research, task, fast-worker): gpt-fast");
    expect(block).toContain("- general workers (general-purpose): the chat's own model");
    expect(block).toContain("- writer: Claude family");
    expect(block).toContain("- reviewers (code-review, security-review): claude-deep");
    expect(block).toContain("rubber-duck");
    expect(block).toContain("draw_reviewers");
    expect(block).toContain("read_session(agentModels: true)");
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
    const active = { id: "active", name: "Active", root: makeTestDir("active-pack") };
    const inactive = { id: "inactive", name: "Inactive", root: makeTestDir("inactive-pack") };
    vi.spyOn(ctx.sessionManager, "getSessionSkillPacks").mockReturnValue([active]);
    ctx.skillCatalog = createSkillCatalog({
      getCopilotHome: () => ctx.copilotHome!,
      repoRoot: makeTestDir("empty-bundle"),
      listPackRoots: () => [inactive, active],
    });
    const homeSkills = join(ctx.copilotHome!, "skills");
    const playbookMetadata = ["bridge-kind: playbook", "bridge-evidence: sourced"];
    writeSkill(active.root, "research", playbookMetadata, "1. Open the canonical source.");
    writeSkill(inactive.root, "research", ["bridge-kind: helper"]);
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

    const mainPath = join(active.root, "research", "SKILL.md");
    const extensionPath = join(homeSkills, "local-notes", "SKILL.md");
    writeSkill(active.root, "research", playbookMetadata, "Example step.\n".repeat(2_000));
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
