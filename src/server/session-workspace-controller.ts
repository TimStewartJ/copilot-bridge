import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { RuntimePaths } from "./runtime-paths.js";
import type { SessionWorkspaceStore } from "./session-workspace-store.js";
import type { Task, TaskStore } from "./task-store.js";
import { parseWorkspaceCwd } from "./session-formatting.js";
import {
  ensureNeutralWorkspaceDir,
  getNeutralAwareAvailability,
  isImplicitHostCwd,
  isNeutralWorkspaceCwd,
  resolveNeutralAwareCwd,
} from "./neutral-workspace.js";
import {
  createWorkspaceAvailabilityLookup,
  resolveAvailableWorkspaceCwd,
  resolveAvailableWorkspaceCwdAsync,
} from "./session-workspace-availability.js";

export type SessionWorkspaceChangeOptions = { allowDuringActiveTurn?: boolean };

export interface SessionWorkspaceControllerDeps {
  sessionWorkspaceStore?: SessionWorkspaceStore;
  taskStore: TaskStore;
  copilotHome?: string;
  runtimePaths?: RuntimePaths;
  /** Test seam for the Bridge host directories whose recorded cwd is treated as implicit. */
  hostRoots?: readonly string[];
  /** The chat whose task this one shares without being linked (a comparison twin's original). */
  taskSourceSessionId?(sessionId: string): string | undefined;
  isSessionBusy(sessionId: string): boolean;
  onWorkspaceChange(sessionId: string, opts: { busy: boolean }): void;
}

export interface SetSessionWorkspaceResult {
  cwd: string;
  source: "explicit";
  message: string;
}

export interface ResetSessionWorkspaceResult {
  cwd: string;
  source: "task-default";
  message: string;
}

export class SessionWorkspaceController {
  constructor(private readonly deps: SessionWorkspaceControllerDeps) {}

  getCopilotHome(): string {
    return this.deps.copilotHome ?? join(homedir(), ".copilot");
  }

  getSessionStateDir(sessionId: string): string {
    return join(this.getCopilotHome(), "session-state", sessionId);
  }

  /** The cwd the Copilot CLI recorded for the session in its own workspace.yaml. */
  getRecordedWorkspaceCwd(sessionId: string): string | undefined {
    const yamlPath = join(this.getSessionStateDir(sessionId), "workspace.yaml");
    try {
      return parseWorkspaceCwd(readFileSync(yamlPath, "utf-8"));
    } catch {
      return undefined;
    }
  }

  findLinkedTask(sessionId: string): Task | undefined {
    const linkedTasks = this.listLinkedTasks(sessionId);
    return linkedTasks.length === 1 ? linkedTasks[0] : undefined;
  }

  listLinkedTasks(requestedSessionId: string): Task[] {
    const sessionId = this.deps.taskSourceSessionId?.(requestedSessionId) ?? requestedSessionId;
    const listedTasks = this.deps.taskStore.listTasks?.().filter((task) => task.sessionIds.includes(sessionId)) ?? [];
    if (listedTasks.length > 0) return listedTasks;
    const linkedTask = this.deps.taskStore.findTaskBySessionId?.(sessionId);
    return linkedTask ? [linkedTask] : [];
  }

  resolveResetTaskCwd(
    sessionId: string,
    opts: { taskCwd?: string; taskId?: string },
  ): string | undefined {
    const explicitTaskCwd = opts.taskCwd?.trim();
    if (explicitTaskCwd) return explicitTaskCwd;

    const explicitTaskId = opts.taskId?.trim();
    if (explicitTaskId) {
      const task = this.deps.taskStore.getTask?.(explicitTaskId);
      if (!task) throw new Error("Task not found");
      if (!task.sessionIds.includes(sessionId)) {
        throw new Error("Task is not linked to session");
      }
      return task.cwd?.trim();
    }

    const linkedTasks = this.listLinkedTasks(sessionId);
    if (linkedTasks.length > 1) {
      throw new Error("Session is linked to multiple tasks; provide taskId when resetting workspace");
    }
    return linkedTasks[0]?.cwd?.trim();
  }

  resolveEffectiveSessionCwd(opts: { sessionId?: string; task?: Pick<Task, "cwd"> | null }): string | undefined {
    const { sessionId, task } = opts;
    const persistedCwd = this.resolvePersistedSessionCwd(sessionId);
    if (persistedCwd) return persistedCwd;

    const recordedCwd = sessionId ? this.getRecordedWorkspaceCwd(sessionId) : undefined;
    const availableRecordedCwd = this.explicitRecordedCwd(resolveNeutralAwareCwd(recordedCwd, this.deps.runtimePaths));
    if (availableRecordedCwd) return availableRecordedCwd;

    const taskCwd = resolveAvailableWorkspaceCwd(task?.cwd);
    if (taskCwd) return taskCwd;

    return ensureNeutralWorkspaceDir(this.deps.runtimePaths);
  }

  isNeutralWorkspaceCwd(cwd?: string): boolean {
    return isNeutralWorkspaceCwd(cwd, this.deps.runtimePaths);
  }

  getNeutralWorkspaceCwd(): string | undefined {
    return ensureNeutralWorkspaceDir(this.deps.runtimePaths);
  }

  isAvailableWorkspaceCwd(cwd: string): boolean {
    return getNeutralAwareAvailability(cwd, this.deps.runtimePaths)?.available === true;
  }

  resolveAvailableTaskOrNeutralCwd(taskCwd?: string | null): string | undefined {
    return resolveAvailableWorkspaceCwd(taskCwd) ?? this.getNeutralWorkspaceCwd();
  }

  /** Persists a context switch's target cwd as the session pin so it beats workspace.yaml. */
  setSessionContextWorkspace(
    sessionId: string,
    targetCwd: string | undefined,
    opts: SessionWorkspaceChangeOptions & { explicit?: boolean } = {},
  ): string | undefined {
    this.ensureSessionWorkspaceCanChange(sessionId, opts);
    if (opts.explicit) {
      const normalizedCwd = targetCwd?.trim();
      if (!normalizedCwd) {
        throw new Error("cwd is required");
      }
      if (!this.isAvailableWorkspaceCwd(normalizedCwd)) {
        throw new Error(`Workspace directory does not exist: ${normalizedCwd}`);
      }
      const store = this.deps.sessionWorkspaceStore;
      if (!store) {
        throw new Error("Session workspace store is not configured");
      }
      store.setWorkspace(sessionId, normalizedCwd);
      return normalizedCwd;
    }
    const resolvedCwd = targetCwd?.trim() || this.getNeutralWorkspaceCwd();
    if (!resolvedCwd) return undefined;
    this.deps.sessionWorkspaceStore?.setWorkspace(sessionId, resolvedCwd);
    return resolvedCwd;
  }

  /** Drops a recorded cwd that only reflects the server's own directory; see isImplicitHostCwd. */
  explicitRecordedCwd(cwd: string | undefined): string | undefined {
    return cwd && !isImplicitHostCwd(cwd, this.deps.runtimePaths, this.deps.hostRoots) ? cwd : undefined;
  }

  resolveEffectiveSessionCwdFromWorkspaceYaml(
    sessionId: string,
    workspaceYamlContent: string,
  ): string | undefined {
    const linkedTask = this.findLinkedTask(sessionId);
    return this.resolvePersistedSessionCwd(sessionId)
      ?? this.explicitRecordedCwd(resolveNeutralAwareCwd(parseWorkspaceCwd(workspaceYamlContent), this.deps.runtimePaths))
      ?? resolveAvailableWorkspaceCwd(linkedTask?.cwd)
      ?? ensureNeutralWorkspaceDir(this.deps.runtimePaths);
  }

  /** Batch form of resolveEffectiveSessionCwdFromWorkspaceYaml: one shared availability lookup. */
  createWorkspaceYamlCwdResolver(): (sessionId: string, workspaceYamlContent: string) => Promise<string | undefined> {
    const getAvailability = createWorkspaceAvailabilityLookup();
    // Display-only: the neutral workspace counts as available without recreating it here.
    const getListAvailability: typeof getAvailability = async (cwd) => this.isNeutralWorkspaceCwd(cwd ?? undefined)
      ? { cwd: cwd!.trim(), available: true, clearStalePin: false }
      : await getAvailability(cwd);
    return async (sessionId, workspaceYamlContent) => {
      const pinnedCwd = this.deps.sessionWorkspaceStore?.getWorkspace(sessionId)?.cwd;
      const pinnedAvailability = await getListAvailability(pinnedCwd);
      if (pinnedAvailability?.available) return pinnedAvailability.cwd;

      if (pinnedAvailability) {
        if (pinnedAvailability.clearStalePin) {
          // Clear a missing pin so later SDK resumes do not reuse an invalid cwd.
          this.deps.sessionWorkspaceStore?.deleteWorkspace(sessionId);
        }
        console.warn(
          `[workspace] Session ${sessionId.slice(0, 8)} pinned workspace is no longer available; falling back: ${pinnedAvailability.cwd}`,
        );
      }

      // A session linked to several tasks has no single task workspace.
      const links = this.deps.taskStore.listTaskLinksBySession?.([sessionId]);
      const linked = links?.get(sessionId) ?? [];
      const linkedTaskCwd = links
        ? (linked.length === 1 ? linked[0]!.cwd : undefined)
        : this.deps.taskStore.findTaskBySessionId?.(sessionId)?.cwd;
      return this.explicitRecordedCwd(await resolveAvailableWorkspaceCwdAsync(parseWorkspaceCwd(workspaceYamlContent), getListAvailability))
        ?? await resolveAvailableWorkspaceCwdAsync(linkedTaskCwd, getAvailability)
        ?? this.deps.runtimePaths?.workspaceDir;
    };
  }

  persistSessionWorkspace(sessionId: string, cwd?: string): void {
    if (!cwd?.trim()) return;
    this.deps.sessionWorkspaceStore?.setWorkspace(sessionId, cwd);
  }

  setSessionWorkspace(
    sessionId: string,
    cwd: string,
    opts: SessionWorkspaceChangeOptions = {},
  ): SetSessionWorkspaceResult {
    const normalizedCwd = cwd.trim();
    if (!normalizedCwd) {
      throw new Error("cwd is required");
    }
    this.ensureSessionWorkspaceCanChange(sessionId, opts);
    const store = this.deps.sessionWorkspaceStore;
    if (!store) {
      throw new Error("Session workspace store is not configured");
    }
    store.setWorkspace(sessionId, normalizedCwd);
    this.applySessionWorkspaceChange(sessionId, opts);
    return {
      cwd: normalizedCwd,
      source: "explicit",
      message: `Session workspace set to ${normalizedCwd} for future turns`,
    };
  }

  resetSessionWorkspace(
    sessionId: string,
    opts: SessionWorkspaceChangeOptions & { taskCwd?: string; taskId?: string } = {},
  ): ResetSessionWorkspaceResult {
    this.ensureSessionWorkspaceCanChange(sessionId, opts);
    const taskCwd = this.resolveResetTaskCwd(sessionId, opts);
    if (!taskCwd) {
      throw new Error("Linked task has no default workspace");
    }
    const store = this.deps.sessionWorkspaceStore;
    if (!store) {
      throw new Error("Session workspace store is not configured");
    }
    store.setWorkspace(sessionId, taskCwd);
    this.applySessionWorkspaceChange(sessionId, opts);
    return {
      cwd: taskCwd,
      source: "task-default",
      message: `Session workspace reset to linked task default ${taskCwd}`,
    };
  }

  private ensureSessionWorkspaceCanChange(
    sessionId: string,
    opts: SessionWorkspaceChangeOptions = {},
  ): void {
    if (this.deps.isSessionBusy(sessionId) && !opts.allowDuringActiveTurn) {
      throw new Error("Cannot switch workspace for a busy session");
    }
  }

  private resolvePersistedSessionCwd(sessionId?: string): string | undefined {
    if (!sessionId) return undefined;
    const storedWorkspace = this.deps.sessionWorkspaceStore?.getWorkspace(sessionId);
    const cwd = storedWorkspace?.cwd?.trim();
    if (!cwd) return undefined;
    const availability = getNeutralAwareAvailability(cwd, this.deps.runtimePaths);
    if (availability?.available) return availability.cwd;

    if (availability?.clearStalePin) {
      // Keep persisted pins aligned with the cwd we can safely pass to the SDK.
      this.deps.sessionWorkspaceStore?.deleteWorkspace(sessionId);
    }
    console.warn(
      `[workspace] Session ${sessionId.slice(0, 8)} pinned workspace is no longer available; falling back: ${cwd}`,
    );
    return undefined;
  }

  private applySessionWorkspaceChange(
    sessionId: string,
    opts: SessionWorkspaceChangeOptions = {},
  ): void {
    this.ensureSessionWorkspaceCanChange(sessionId, opts);
    this.deps.onWorkspaceChange(sessionId, { busy: this.deps.isSessionBusy(sessionId) });
  }
}
