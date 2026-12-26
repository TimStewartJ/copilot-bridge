import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../shared/is-record.js";
import { copyActiveCopilotLogin, readJsoncObject } from "./copilot-login.js";
import { getProcessHost } from "./process-host.js";

const PREFIX = "copilot-bridge-prompt-";
/** Tells this process from an earlier one with the same PID, as in a restarted container. */
const PROCESS_ID = randomUUID().slice(0, 8);
const COPILOT_HOME_DIR = "copilot-home";
/** Folders the CLI reads prompt text from. They are linked, so nothing is copied. */
const LINKED_DIRS = ["skills", "agents", "instructions"] as const;
/** CLI settings that change the prompt or the tools. Hooks, URLs and environment stay behind. */
const PROMPT_SETTINGS = [
  "askUser", "builtInAgents", "programmaticToolCalling", "imageGeneration", "memory", "toolSearch",
  "contextManagementTools", "sessionManagementTools", "sessionDirectoryTool", "connectors", "subagents",
  "customAgents", "experimental", "enabledFeatureFlags", "feature_flags", "skillDirectories",
  "ignoredSkillsLocations", "disabledSkills", "disabledMcpServers", "enabledMcpServers", "githubMcpToolsets",
  "githubMcpTools", "enableAllGithubMcpTools", "githubMcpInsiders", "dynamicRetrieval",
] as const;

/** What the CLI remembers of the account's features; it decides which prompt sections exist. */
const FEATURE_STATE = ["staff", "staffGithub", "staffMicrosoft", "expAssignmentsCache"] as const;

export interface CaptureHome {
  /** Holds everything the capture writes; removed as a whole. */
  root: string;
  copilotHome: string;
  limitations: string[];
}

async function hasEntries(path: string): Promise<boolean> {
  return (await readdir(path).catch(() => [])).length > 0;
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

export async function createCaptureRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), `${PREFIX}${process.pid}-${PROCESS_ID}-`));
}

async function copyFeatureState(sourceHome: string, copilotHome: string): Promise<void> {
  const source = await readJsoncObject(join(sourceHome, "config.json"));
  const kept = Object.fromEntries(FEATURE_STATE.flatMap((key) => source?.[key] === undefined ? [] : [[key, source[key]]]));
  if (Object.keys(kept).length === 0) return;
  const target = join(copilotHome, "config.json");
  await writeFile(target, JSON.stringify({ ...await readJsoncObject(target), ...kept }), { mode: 0o600 });
}

/** Fills a private Copilot home with only what shapes the prompt and signs it in. */
export async function fillCaptureHome(root: string, sourceHome: string, options: { copyLogin: boolean }): Promise<CaptureHome> {
  const copilotHome = join(root, COPILOT_HOME_DIR);
  const limitations: string[] = [];
  await mkdir(copilotHome, { mode: 0o700 });
  if (options.copyLogin) await copyActiveCopilotLogin(sourceHome, copilotHome);
  await copyFeatureState(sourceHome, copilotHome);

  for (const name of LINKED_DIRS) {
    const source = join(sourceHome, name);
    if (!await exists(source)) continue;
    // A junction needs no special rights on Windows; other systems ignore the type.
    await symlink(source, join(copilotHome, name), "junction")
      .catch(() => { limitations.push(`Your personal Copilot ${name} could not be read, so they are missing here.`); });
  }
  const instructions = join(sourceHome, "copilot-instructions.md");
  if (await exists(instructions)) await copyFile(instructions, join(copilotHome, "copilot-instructions.md"));

  const settings = await readJsoncObject(join(sourceHome, "settings.json"));
  if (settings) {
    const kept = Object.fromEntries(PROMPT_SETTINGS.flatMap((key) => settings[key] === undefined ? [] : [[key, settings[key]]]));
    await writeFile(join(copilotHome, "settings.json"), JSON.stringify(kept), { mode: 0o600 });
  } else if (await exists(join(sourceHome, "settings.json"))) {
    limitations.push("Your Copilot settings file could not be read, so its settings are not applied here.");
  }
  const hasHooks = await hasEntries(join(sourceHome, "hooks")) || (isRecord(settings?.hooks) && Object.keys(settings.hooks).length > 0);
  if (hasHooks && settings?.disableAllHooks !== true) {
    limitations.push("Your personal Copilot hooks did not run. If one adds text to messages or the prompt, a real chat has it and this does not.");
  }
  if (await hasEntries(join(sourceHome, "installed-plugins"))) {
    limitations.push("Your installed Copilot plugins are left out, along with any skills, agents, tools or instructions they add.");
  }
  return { root, copilotHome, limitations };
}

export async function removeCaptureRoot(root: string): Promise<void> {
  // On its own and first, so the sign-in goes even when a process still holds the folder.
  await rm(join(root, COPILOT_HOME_DIR, "config.json"), { force: true }).catch(() => undefined);
  // The process host is gone late in a shutdown; the tree still has to go.
  await getProcessHost().removeTree(root).catch(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));
  if (await exists(root)) throw new Error("Could not remove the prompt inspector's temporary folder");
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(isRecord(error) && error.code === "ESRCH");
  }
}

/** Removes folders left by a Bridge that was killed mid-capture; they can hold a sign-in. */
export async function removeAbandonedCaptureRoots(): Promise<void> {
  for (const name of await readdir(tmpdir()).catch(() => [])) {
    const [pidText, processId] = name.startsWith(PREFIX) ? name.slice(PREFIX.length).split("-") : [];
    const pid = Number(pidText);
    if (!Number.isSafeInteger(pid) || pid <= 0 || processId === PROCESS_ID) continue;
    if (pid === process.pid || !isRunning(pid)) {
      await removeCaptureRoot(join(tmpdir(), name)).catch(() => undefined);
    }
  }
}
