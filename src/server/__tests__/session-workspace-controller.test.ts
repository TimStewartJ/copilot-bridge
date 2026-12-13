import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { resolveRuntimePaths } from "../runtime-paths.js";
import { SessionWorkspaceController } from "../session-workspace-controller.js";
import type { Task, TaskStore } from "../task-store.js";
import type { SessionWorkspaceStore } from "../session-workspace-store.js";
import { makeTestDir } from "./helpers.js";
import {
  isSessionStatePathSegment,
  parseWorkspaceYamlBoolean,
  parseWorkspaceYamlSessionName,
  parseWorkspaceYamlSessionNameMetadata,
} from "../session-workspace-yaml.js";


function createTask(id: string, sessionId: string, cwd?: string): Task {
  return {
    id,
    title: id,
    kind: "task",
    muted: false,
    deferred: false,
    status: "active",
    cwd,
    notes: "",
    priority: 0,
    order: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    sessionIds: [sessionId],
    workItems: [],
    pullRequests: [],
  };
}

function createController(opts: {
  taskStore: Pick<TaskStore, "listTasks" | "findTaskBySessionId">;
  sessionWorkspaceStore?: Partial<Pick<SessionWorkspaceStore, "getWorkspace" | "listWorkspaces" | "deleteWorkspace" | "setWorkspace">>;
  workspaceDir?: string;
  copilotHome?: string;
  hostRoots?: string[];
}): SessionWorkspaceController {
  const dataDir = makeTestDir("session-workspace-controller");
  const runtimePaths = resolveRuntimePaths(process.env, {
    dataDir,
    docsDir: join(dataDir, "docs"),
    copilotHome: join(dataDir, ".copilot"),
    workspaceDir: opts.workspaceDir ?? join(dataDir, "neutral-workspace"),
  });
  return new SessionWorkspaceController({
    taskStore: opts.taskStore as TaskStore,
    sessionWorkspaceStore: opts.sessionWorkspaceStore as SessionWorkspaceStore | undefined,
    runtimePaths,
    copilotHome: opts.copilotHome,
    hostRoots: opts.hostRoots,
    isSessionBusy: () => false,
    onWorkspaceChange: () => {},
  });
}

function writeRecordedCwd(copilotHome: string, sessionId: string, cwd: string): void {
  const dir = join(copilotHome, "session-state", sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "workspace.yaml"), createWorkspaceYaml(cwd));
}

function createWorkspaceYaml(cwd?: string): string {
  return [
    "created_at: 2026-01-01T00:00:00.000Z",
    ...(cwd ? [`cwd: ${cwd}`] : []),
    "",
  ].join("\n");
}

describe("SessionWorkspaceController createWorkspaceYamlCwdResolver", () => {
  it("clears a missing pinned workspace while falling back to workspace yaml or task cwd", async () => {
    // falling back to workspace yaml
    {
    const missingPinnedCwd = join(makeTestDir("session-workspace-missing-pin"), "missing");
    const yamlCwd = join(makeTestDir("session-workspace-yaml"), "workspace");
    mkdirSync(yamlCwd, { recursive: true });
    const deleteWorkspace = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const controller = createController({
      taskStore: { listTasks: () => [], findTaskBySessionId: () => undefined },
      sessionWorkspaceStore: {
        getWorkspace: () => ({ cwd: missingPinnedCwd, updatedAt: "2026-01-01T00:00:00.000Z" }),
        deleteWorkspace,
      },
    });

    try {
      const resolveCwd = controller.createWorkspaceYamlCwdResolver();

      await expect(resolveCwd("session-a", createWorkspaceYaml(yamlCwd)))
        .resolves.toBe(yamlCwd);
      expect(deleteWorkspace).toHaveBeenCalledWith("session-a");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("pinned workspace is no longer available"));
    } finally {
      warn.mockRestore();
    }
    }

    // falling back to task cwd
    {
    const missingPinnedCwd = join(makeTestDir("session-workspace-missing-pin"), "missing");
    const missingYamlCwd = join(makeTestDir("session-workspace-missing-yaml"), "missing");
    const taskCwd = join(makeTestDir("session-workspace-task"), "workspace");
    mkdirSync(taskCwd, { recursive: true });
    const task = createTask("task-a", "session-a", taskCwd);
    const deleteWorkspace = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const controller = createController({
      taskStore: { listTasks: () => [task], findTaskBySessionId: () => task },
      sessionWorkspaceStore: {
        getWorkspace: () => ({ cwd: missingPinnedCwd, updatedAt: "2026-01-01T00:00:00.000Z" }),
        deleteWorkspace,
      },
    });

    try {
      const resolveCwd = controller.createWorkspaceYamlCwdResolver();

      await expect(resolveCwd("session-a", createWorkspaceYaml(missingYamlCwd)))
        .resolves.toBe(taskCwd);
      expect(deleteWorkspace).toHaveBeenCalledWith("session-a");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("pinned workspace is no longer available"));
    } finally {
      warn.mockRestore();
    }
    }
  });
});

describe("SessionWorkspaceController effective cwd resolution", () => {
  it("clears a missing pinned workspace while resolving workspace yaml cwd or task cwd", () => {
    // resolving workspace yaml cwd
    {
    const missingPinnedCwd = join(makeTestDir("session-workspace-missing-pin"), "missing");
    const yamlCwd = join(makeTestDir("session-workspace-yaml"), "workspace");
    mkdirSync(yamlCwd, { recursive: true });
    const deleteWorkspace = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const controller = createController({
      taskStore: { listTasks: () => [], findTaskBySessionId: () => undefined },
      sessionWorkspaceStore: {
        getWorkspace: () => ({ cwd: missingPinnedCwd, updatedAt: "2026-01-01T00:00:00.000Z" }),
        deleteWorkspace,
      },
    });

    try {
      expect(controller.resolveEffectiveSessionCwdFromWorkspaceYaml("session-a", createWorkspaceYaml(yamlCwd)))
        .toBe(yamlCwd);
      expect(deleteWorkspace).toHaveBeenCalledWith("session-a");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("pinned workspace is no longer available"));
    } finally {
      warn.mockRestore();
    }
    }

    // resolving task cwd
    {
    const missingPinnedCwd = join(makeTestDir("session-workspace-missing-pin"), "missing");
    const taskCwd = join(makeTestDir("session-workspace-task"), "workspace");
    mkdirSync(taskCwd, { recursive: true });
    const deleteWorkspace = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const controller = createController({
      taskStore: { listTasks: () => [], findTaskBySessionId: () => undefined },
      sessionWorkspaceStore: {
        getWorkspace: () => ({ cwd: missingPinnedCwd, updatedAt: "2026-01-01T00:00:00.000Z" }),
        deleteWorkspace,
      },
    });

    try {
      expect(controller.resolveEffectiveSessionCwd({ sessionId: "session-a", task: { cwd: taskCwd } }))
        .toBe(taskCwd);
      expect(deleteWorkspace).toHaveBeenCalledWith("session-a");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("pinned workspace is no longer available"));
    } finally {
      warn.mockRestore();
    }
    }
  });
});

describe("SessionWorkspaceController neutral workspace", () => {
  const noTasks = { listTasks: () => [], findTaskBySessionId: () => undefined };

  it("uses the neutral workspace instead of an implicit Bridge host cwd", async () => {
    const hostRoot = makeTestDir("session-workspace-host");
    const copilotHome = makeTestDir("session-workspace-home");
    const workspaceDir = join(makeTestDir("session-workspace-neutral"), "workspace");
    writeRecordedCwd(copilotHome, "session-a", hostRoot);
    const controller = createController({ taskStore: noTasks, copilotHome, workspaceDir, hostRoots: [hostRoot] });

    expect(controller.resolveEffectiveSessionCwd({ sessionId: "session-a" })).toBe(workspaceDir);
    expect(existsSync(workspaceDir)).toBe(true);
    expect(controller.resolveEffectiveSessionCwdFromWorkspaceYaml("session-a", createWorkspaceYaml(hostRoot)))
      .toBe(workspaceDir);
    await expect(controller.createWorkspaceYamlCwdResolver()("session-a", createWorkspaceYaml(hostRoot)))
      .resolves.toBe(workspaceDir);
  });

  it("moves an implicit host cwd to the linked task's folder when it has one", () => {
    const hostRoot = makeTestDir("session-workspace-host");
    const copilotHome = makeTestDir("session-workspace-home");
    const taskCwd = makeTestDir("session-workspace-task");
    writeRecordedCwd(copilotHome, "session-a", hostRoot);
    const controller = createController({ taskStore: noTasks, copilotHome, hostRoots: [hostRoot] });

    expect(controller.resolveEffectiveSessionCwd({ sessionId: "session-a", task: { cwd: taskCwd } })).toBe(taskCwd);
  });

  it("keeps an explicit recorded cwd and a recorded neutral workspace", () => {
    const hostRoot = makeTestDir("session-workspace-host");
    const copilotHome = makeTestDir("session-workspace-home");
    const project = makeTestDir("session-workspace-project");
    const workspaceDir = makeTestDir("session-workspace-neutral");
    const taskCwd = makeTestDir("session-workspace-task");
    writeRecordedCwd(copilotHome, "session-project", project);
    writeRecordedCwd(copilotHome, "session-neutral", workspaceDir);
    const controller = createController({ taskStore: noTasks, copilotHome, workspaceDir, hostRoots: [hostRoot] });

    expect(controller.resolveEffectiveSessionCwd({ sessionId: "session-project" })).toBe(project);
    expect(controller.resolveEffectiveSessionCwd({ sessionId: "session-neutral", task: { cwd: taskCwd } }))
      .toBe(workspaceDir);
  });

  it("keeps a pinned or recorded neutral workspace even after it is deleted and the task gains a folder", () => {
    const copilotHome = makeTestDir("session-workspace-home");
    const workspaceDir = join(makeTestDir("session-workspace-neutral"), "workspace");
    mkdirSync(workspaceDir, { recursive: true });
    const taskCwd = makeTestDir("session-workspace-task");
    writeRecordedCwd(copilotHome, "session-recorded", workspaceDir);
    const deleteWorkspace = vi.fn();
    const controller = createController({
      taskStore: noTasks,
      copilotHome,
      workspaceDir,
      hostRoots: [],
      sessionWorkspaceStore: {
        getWorkspace: (sessionId) => sessionId === "session-pinned"
          ? { cwd: workspaceDir, updatedAt: "2026-01-01T00:00:00.000Z" }
          : undefined,
        deleteWorkspace,
      },
    });
    rmSync(workspaceDir, { recursive: true, force: true });

    expect(controller.resolveEffectiveSessionCwd({ sessionId: "session-pinned", task: { cwd: taskCwd } })).toBe(workspaceDir);
    expect(existsSync(workspaceDir)).toBe(true);
    rmSync(workspaceDir, { recursive: true, force: true });
    expect(controller.resolveEffectiveSessionCwd({ sessionId: "session-recorded", task: { cwd: taskCwd } })).toBe(workspaceDir);
    expect(existsSync(workspaceDir)).toBe(true);
    expect(deleteWorkspace).not.toHaveBeenCalled();
  });

  it("pins target or neutral cwd in setSessionContextWorkspace to beat workspace.yaml and validates explicit cwd", () => {
    const copilotHome = makeTestDir("session-workspace-context-home");
    const workspaceDir = join(makeTestDir("session-workspace-context-neutral"), "workspace");
    mkdirSync(workspaceDir, { recursive: true });
    const oldYamlCwd = makeTestDir("session-workspace-old-yaml");
    const newTaskCwd = makeTestDir("session-workspace-new-task");
    writeRecordedCwd(copilotHome, "session-ctx", oldYamlCwd);
    const pins = new Map<string, string>();
    const controller = createController({
      taskStore: noTasks,
      copilotHome,
      workspaceDir,
      hostRoots: [],
      sessionWorkspaceStore: {
        getWorkspace: (id) => (pins.has(id) ? { cwd: pins.get(id)!, updatedAt: "2026-01-01T00:00:00.000Z" } : undefined),
        setWorkspace: (id, cwd) => {
          pins.set(id, cwd);
          return { cwd, updatedAt: "2026-01-01T00:00:00.000Z" };
        },
        deleteWorkspace: (id) => { pins.delete(id); },
      },
    });

    expect(controller.setSessionContextWorkspace("session-ctx", newTaskCwd, { allowDuringActiveTurn: true })).toBe(newTaskCwd);
    expect(controller.resolveEffectiveSessionCwd({ sessionId: "session-ctx", task: null })).toBe(newTaskCwd);

    // Detaching to neutral overrides the old workspace.yaml cwd instead of falling back to it.
    expect(controller.setSessionContextWorkspace("session-ctx", undefined, { allowDuringActiveTurn: true })).toBe(workspaceDir);
    expect(controller.resolveEffectiveSessionCwd({ sessionId: "session-ctx", task: null })).toBe(workspaceDir);

    const missing = join(makeTestDir("session-workspace-missing-explicit"), "nope");
    expect(() => controller.setSessionContextWorkspace("session-ctx", missing, {
      allowDuringActiveTurn: true,
      explicit: true,
    })).toThrow(/does not exist/);
  });
});

describe("session workspace yaml parsing", () => {
  it("falls back to summary and ignores invalid yaml", () => {
    expect(parseWorkspaceYamlSessionName("name: </session-title>\nsummary: Summary only\n")).toBe("Summary only");
    expect(parseWorkspaceYamlSessionName("name: [unterminated\n")).toBeUndefined();
  });

  it("reads session name metadata including explicit user naming", () => {
    const content = [
      'name: "Manual: Review <div> layout</session-title>"',
      "summary: Original prompt",
      "user_named: true",
    ].join("\n");

    expect(parseWorkspaceYamlBoolean(content, "user_named")).toBe(true);
    expect(parseWorkspaceYamlSessionNameMetadata(content)).toEqual({
      name: "Manual: Review <div> layout",
      summary: "Original prompt",
      effectiveName: "Manual: Review <div> layout",
      userNamed: true,
    });
    expect(parseWorkspaceYamlSessionNameMetadata("name: null\nsummary: Explain </div>\nuser_named: false\n")).toEqual({
      name: undefined,
      summary: "Explain </div>",
      effectiveName: "Explain </div>",
      userNamed: false,
    });
  });

  it("rejects unsafe session-state path segments", () => {
    expect(isSessionStatePathSegment("session-1")).toBe(true);
    expect(isSessionStatePathSegment("..")).toBe(false);
    expect(isSessionStatePathSegment("nested/session")).toBe(false);
    expect(isSessionStatePathSegment("nested\\session")).toBe(false);
  });
});
