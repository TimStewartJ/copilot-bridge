import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProcessHost } from "./process-host.js";
import { withNonInteractiveCommandEnv } from "./noninteractive-env.js";
import { commandLine, type CommandLine } from "./shell-command.js";

export const LOCAL_GIT_TIMEOUT_MS = 5_000;

export type GitCommandResult =
  | { ok: true; output: string }
  | { ok: false; error: string };

export type GitCommandInvocation = CommandLine;

export function createGitCommand(args: readonly string[]): GitCommandInvocation {
  return commandLine("git", args);
}

export function createGitPullRebaseCommand(branch: string): GitCommandInvocation {
  return createGitCommand(["pull", "--rebase", "origin", branch]);
}

export function normalizeStreamOutput(output: unknown): string {
  if (typeof output === "string") return output.trim();
  if (Buffer.isBuffer(output)) return output.toString("utf-8").trim();
  return "";
}

export function formatGitError(error: unknown, stdout?: unknown, stderr?: unknown): string {
  const stderrText = normalizeStreamOutput(stderr ?? (error as { stderr?: unknown } | null)?.stderr);
  if (stderrText) return stderrText;
  const stdoutText = normalizeStreamOutput(stdout ?? (error as { stdout?: unknown } | null)?.stdout);
  if (stdoutText) return stdoutText;
  return error instanceof Error ? error.message : String(error);
}

export function runGit(
  cwd: string,
  args: string[],
  timeoutMs = LOCAL_GIT_TIMEOUT_MS,
  env?: NodeJS.ProcessEnv,
): Promise<GitCommandResult> {
  return getProcessHost().execFile("git", ["--no-pager", ...args], {
    cwd,
    encoding: "utf-8",
    env: withNonInteractiveCommandEnv({ ...process.env, ...env }),
    timeout: timeoutMs,
    windowsHide: true,
  }).then(
    ({ stdout }): GitCommandResult => ({ ok: true, output: stdout.trim() }),
    (error): GitCommandResult => ({ ok: false, error: formatGitError(error) }),
  );
}

const WORKING_TREE_TIMEOUT_MS = 60_000;

/** The tree `git add -A` and a commit would record now, worked out without touching the index. */
export async function readWorkingTreeSha(cwd: string): Promise<GitCommandResult> {
  const indexPath = join(tmpdir(), `bridge-tree-${randomBytes(8).toString("hex")}.index`);
  const env = { GIT_INDEX_FILE: indexPath };
  try {
    // From HEAD, not empty: `add -A` skips files that are tracked but also ignored.
    const base = await runGit(cwd, ["read-tree", "HEAD"], WORKING_TREE_TIMEOUT_MS, env);
    if (!base.ok) return base;
    const added = await runGit(cwd, ["add", "-A"], WORKING_TREE_TIMEOUT_MS, env);
    if (!added.ok) return added;
    return await runGit(cwd, ["write-tree"], WORKING_TREE_TIMEOUT_MS, env);
  } finally {
    await rm(indexPath, { force: true }).catch(() => undefined);
  }
}
