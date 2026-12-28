// agent-text-audit-file: tool-output (agent-browser CLI output)
// Shared agent-browser helpers with automatic recovery from stale Chrome state.

import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, unlinkSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir, platform } from "node:os";
import { isRecord } from "../shared/is-record.js";
import { getAgentBrowserCommand } from "./agent-browser-command.js";
import {
  buildBrowserEnv,
  getBrowserLaunchConfig,
  resolveBrowserLaunch,
  type BrowserLaunchConfig,
  type BrowserTarget,
  type ResolvedBrowserLaunch,
} from "./browser-launch.js";
import { windowsShellInvocation } from "./platform.js";
import { getProcessHost, type HostExecOptions } from "./process-host.js";
import { sh, type ShellCommand } from "./shell-command.js";
import type { TelemetryStore } from "./telemetry-store.js";

const DEFAULT_TIMEOUT = 30_000;
const execAsync = (command: ShellCommand, options: HostExecOptions) => getProcessHost().exec(command, options);
const execFileAsync = (file: string, args: readonly string[], options: HostExecOptions) =>
  getProcessHost().execFile(file, args, options);
const LOCK_FILES = ["SingletonLock", "SingletonSocket", "SingletonCookie"];
const RUNTIME_FILES = [...LOCK_FILES, "DevToolsActivePort", "lockfile"];

export function hasBrowserRuntimeActivity(profileDir: string): boolean {
  try {
    lstatSync(profileDir);
  } catch {
    return false;
  }
  for (const name of RUNTIME_FILES) {
    try {
      lstatSync(join(profileDir, name));
      return true;
    } catch {
      // missing or unreadable; keep scanning
    }
  }
  return false;
}

export {
  getBrowserLaunchConfig,
  type BrowserLaunchConfig,
  type BrowserTarget,
} from "./browser-launch.js";

const SHUTDOWN_OUTPUT_SUMMARY_MAX_LENGTH = 500;
const BROWSER_PROFILE_SIGTERM_GRACE_MS = 500;
const BROWSER_LOCK_OWNER_KILL_GRACE_MS = 250;
const BROWSER_PROCESS_NAMES = new Set([
  "chrome",
  "chrome.exe",
  "chromium",
  "chromium.exe",
  "google-chrome",
  "google-chrome-stable",
  "msedge",
  "msedge.exe",
  "microsoft-edge",
]);
const NO_USABLE_SANDBOX = "No usable sandbox";
const WEDGE_SIGNATURES = [
  "DevToolsActivePort",
  "Chrome exited early",
  "Broken pipe",
  "broken pipe",
  "Failed to connect",
  "actively refused",
  "Connection refused",
];
/** Without `--human` the pointer jumps onto the element. Versions that lack it ignore it here. */
const POINTER_COMMANDS = new Set(["click", "drag"]);
const laneQueues = new Map<string, Promise<void>>();
const laneDepths = new Map<string, number>();

interface BrowserProcessInfo {
  pid: number;
  name: string;
  commandLine: string;
  parentPid?: number;
  /** Only read on Windows, where a dead parent's id stays on its children and can be reused. */
  createdAtMs?: number;
}

interface AgentBrowserJsonEnvelope {
  success: boolean;
  data?: Record<string, unknown> | null;
  error?: unknown;
}

export interface BrowserCommandResult {
  ok: boolean;
  /** The command's result as text, or the failure text. */
  output: string;
  /** What a successful command returned, for callers that need more than the text. */
  data?: Record<string, unknown>;
}

export interface BrowserCommandOptions {
  telemetryStore?: TelemetryStore;
  toolName?: string;
  browserOpId?: string;
  timeoutMs?: number;
  metadata?: Record<string, unknown>;
  skipRecovery?: boolean;
  attempt?: number;
  browserTarget?: BrowserTarget;
}

export type BrowserCommand = readonly [string, ...string[]];
export type BrowserCommandFailureCode =
  | "binary_missing"
  | "launch.no_usable_sandbox"
  | "launch.devtools_active_port"
  | "transport.broken_pipe"
  | "transport.connection_refused"
  | "transport.timeout"
  | "launch.chrome_exited_early"
  | "launch.timeout"
  | "unknown";
export type BrowserShutdownFailureCode = BrowserCommandFailureCode | "profile_processes_remaining";

export interface BrowserProcessCleanupResult {
  terminatedPids: number[];
  killedPids: number[];
  remainingPids: number[];
  clearedRuntimeFiles: number;
  /** agent-browser daemons stopped because they owned the profile's browser. */
  stoppedDaemonPids?: number[];
  /** The host's processes could not be listed, so empty lists say nothing about the profile. */
  processListFailed?: boolean;
}

export interface BrowserShutdownResult extends BrowserProcessCleanupResult {
  ok: boolean;
  failureCode?: BrowserShutdownFailureCode;
  outputSummary?: string;
  closeOk: boolean;
  closeFailureCode?: BrowserCommandFailureCode;
  closeFailureSignature?: string;
  closeOutputSummary?: string;
}

export function getBridgeBrowserTarget(
  copilotHome = process.env.COPILOT_HOME ?? join(homedir(), ".copilot"),
  launchConfig: BrowserLaunchConfig = {},
): BrowserTarget {
  const { executablePath, masterProfileDirectory } = getBrowserLaunchConfig({ browser: launchConfig });
  const defaultProfileDir = join(copilotHome, "browser-profile");
  const profileDir = masterProfileDirectory ?? defaultProfileDir;
  const suffixSeed = executablePath || profileDir !== defaultProfileDir
    ? `${copilotHome}\u0000${profileDir}\u0000${executablePath ?? ""}`
    : copilotHome;
  const suffix = createHash("sha1").update(suffixSeed).digest("hex").slice(0, 8);
  return {
    sessionName: `copilot-bridge-${suffix}`,
    profileDir,
    ...(executablePath ? { executablePath } : {}),
    ...(launchConfig.headed ? { headed: true } : {}),
  };
}

const openLaunches = new Map<string, ResolvedBrowserLaunch>();

/** How the target's browser runs or, when it is closed, how the next command would start it. */
export async function browserLaunchFor(
  target: BrowserTarget,
  options: { probeGraphics?: boolean } = {},
): Promise<ResolvedBrowserLaunch> {
  // A changed launch makes agent-browser restart an open browser, which loses the page.
  const open = openLaunches.get(target.sessionName);
  // As in agent-browser, asking for a window restarts one without it, never the reverse.
  if (open && (open.headed || !target.headed) && isProfileInUse(target.profileDir)) return open;
  return resolveBrowserLaunch(target, { ...options, readAgentBrowserVersion: getAgentBrowserVersion });
}

/** Where agent-browser keeps its daemons' socket, port and pid files (its `get_socket_dir`). */
function daemonStateDirectory(env: NodeJS.ProcessEnv): string {
  if (env.AGENT_BROWSER_SOCKET_DIR) return env.AGENT_BROWSER_SOCKET_DIR;
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, "agent-browser");
  return join(homedir(), ".agent-browser");
}

/** agent-browser clears state files only on name reuse, which closed targets may never see. */
async function removeDaemonStateFiles(sessionName: string, env: NodeJS.ProcessEnv): Promise<void> {
  const directory = daemonStateDirectory(env);
  try {
    const names = (await readdir(directory)).filter((name) => name.startsWith(`${sessionName}.`));
    await Promise.all(names.map((name) => rm(join(directory, name), { force: true })));
  } catch {
    // Files left behind are small and harmless.
  }
}

function logBrowser(event: string, data: Record<string, unknown>): void {
  console.log(`[browser] ${JSON.stringify({ event, ...data })}`);
}

export function safeRecordBrowserSpan(
  telemetryStore: TelemetryStore | undefined,
  name: string,
  duration: number,
  metadata: Record<string, unknown>,
): void {
  try {
    recordBrowserSpan(telemetryStore, name, duration, metadata);
  } catch (err) {
    logBrowser("telemetry.error", {
      name,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function recordBrowserSpan(
  telemetryStore: TelemetryStore | undefined,
  name: string,
  duration: number,
  metadata?: Record<string, unknown>,
): void {
  telemetryStore?.recordSpan({ name, duration, metadata, source: "server" });
}

function hostFromCommand(command: BrowserCommand): string | undefined {
  if (command[0] !== "open") return undefined;
  try {
    return new URL(command[1]).host;
  } catch {
    return undefined;
  }
}

function commandSpanName(command: BrowserCommand): string {
  if (command[0] === "open") return "browser.command.open";
  if (command[0] === "wait") return "browser.command.wait";
  if (command[0] === "snapshot") return "browser.command.snapshot";
  if (command[0] === "get" && command[1] === "title") return "browser.command.get_title";
  if (command[0] === "get" && command[1] === "url") return "browser.command.get_url";
  if (command[0] === "get" && command[1] === "cdp-url") return "browser.command.get_cdp_url";
  if (command[0] === "tab" && command[1] === "list") return "browser.command.tab_list";
  if (command[0] === "dialog" && command[1] === "status") return "browser.command.dialog_status";
  if (command[0] === "eval") return "browser.command.eval";
  if (command[0] === "stream") return "browser.command.stream";
  return "browser.command.other";
}

function failureSignature(output: string): string | null {
  for (const signature of WEDGE_SIGNATURES) {
    if (output.includes(signature)) return signature;
  }
  return null;
}

function failureCode(output: string): BrowserCommandFailureCode {
  if (/^Failed to read:.*(?:timed out|os error (?:10060|110|11|35)\b)/i.test(output)) {
    return "transport.timeout";
  }
  // Reported together with a DevToolsActivePort failure, which says nothing about the cause.
  if (output.includes(NO_USABLE_SANDBOX)) return "launch.no_usable_sandbox";
  if (output.includes("which:") || output.includes("not found")) return "binary_missing";
  if (output.includes("DevToolsActivePort")) return "launch.devtools_active_port";
  if (output.includes("Broken pipe") || output.includes("broken pipe")) return "transport.broken_pipe";
  if (
    output.includes("Failed to connect")
    || output.includes("actively refused")
    || output.includes("Connection refused")
  ) {
    return "transport.connection_refused";
  }
  if (output.includes("Chrome exited early")) return "launch.chrome_exited_early";
  if (output.toLowerCase().includes("timed out")) return "launch.timeout";
  return "unknown";
}

function summarizeCommandOutput(output: string, profileDir?: string): string | undefined {
  const compact = output.replace(/\s+/g, " ").trim();
  if (!compact) return undefined;
  const bounded = compact.length > SHUTDOWN_OUTPUT_SUMMARY_MAX_LENGTH
    ? `${compact.slice(0, SHUTDOWN_OUTPUT_SUMMARY_MAX_LENGTH)}...`
    : compact;
  if (!profileDir) return bounded;
  const normalizedProfileDir = profileDir.replaceAll("\\", "/");
  return bounded
    .split(profileDir).join("<browser-profile>")
    .split(normalizedProfileDir).join("<browser-profile>");
}

function isLaunchProfileWedge(output: string): boolean {
  const code = failureCode(output);
  return code === "launch.devtools_active_port" || code === "launch.chrome_exited_early";
}

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function looksLikeWindowsPath(value: string): boolean {
  return /^[a-z]:[\\/]/i.test(value) || value.includes("\\");
}

function normalizeComparablePath(value: string): string {
  const stripped = stripWrappingQuotes(value);
  const resolved = looksLikeWindowsPath(stripped) ? stripped : resolve(stripped);
  const normalized = resolved.replaceAll("\\", "/").replace(/\/+$/, "");
  return platform() === "win32" || looksLikeWindowsPath(stripped) ? normalized.toLowerCase() : normalized;
}

function normalizedPathBasename(value: string): string {
  const normalized = value.replaceAll("\\", "/").replace(/\/+$/, "");
  return normalized.split("/").pop() ?? normalized;
}

function splitCommandLine(commandLine: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;

  for (let index = 0; index < commandLine.length; index++) {
    const char = commandLine[index];
    if ((char === '"' || char === "'") && (!quote || quote === char)) {
      quote = quote ? null : char;
      continue;
    }
    if (!quote && /\s/.test(char)) {
      if (current) {
        parts.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }

  if (current) parts.push(current);
  return parts;
}

function browserProcessNameMatches(name: string | undefined, commandLine: string): boolean {
  const nameBase = normalizedPathBasename(name ?? "");
  if (nameBase && BROWSER_PROCESS_NAMES.has(nameBase.toLowerCase())) return true;
  const firstArg = splitCommandLine(commandLine)[0];
  const firstArgBase = normalizedPathBasename(firstArg ?? "");
  return !!firstArgBase && BROWSER_PROCESS_NAMES.has(firstArgBase.toLowerCase());
}

function extractUserDataDir(commandLine: string): string | undefined {
  const parts = splitCommandLine(commandLine);
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    if (part === "--user-data-dir") return parts[index + 1];
    if (part.startsWith("--user-data-dir=")) return part.slice("--user-data-dir=".length);
  }
  return undefined;
}

function isBrowserProcessForProfile(processInfo: BrowserProcessInfo, profileDir: string): boolean {
  if (!browserProcessNameMatches(processInfo.name, processInfo.commandLine)) return false;
  const userDataDir = extractUserDataDir(processInfo.commandLine);
  return !!userDataDir && normalizeComparablePath(userDataDir) === normalizeComparablePath(profileDir);
}

function isAgentBrowserProcess(processInfo: BrowserProcessInfo): boolean {
  return [processInfo.name, splitCommandLine(processInfo.commandLine)[0] ?? ""]
    .some((value) => normalizedPathBasename(stripWrappingQuotes(value)).toLowerCase().startsWith("agent-browser"));
}

/** A daemon parents its browser's main process; CLI clients share its name but never do. */
function findOwningDaemons(
  allProcesses: readonly BrowserProcessInfo[],
  browserProcesses: readonly BrowserProcessInfo[],
): BrowserProcessInfo[] {
  const byPid = new Map(allProcesses.map((processInfo) => [processInfo.pid, processInfo]));
  const daemons = new Map<number, BrowserProcessInfo>();
  for (const child of browserProcesses) {
    const parent = child.parentPid === undefined ? undefined : byPid.get(child.parentPid);
    if (!parent || !isAgentBrowserProcess(parent)) continue;
    // Windows keeps stale parent ids and reuses them, so the parent must be older than the child.
    if (platform() === "win32"
      && !(parent.createdAtMs !== undefined && child.createdAtMs !== undefined && parent.createdAtMs <= child.createdAtMs)) {
      continue;
    }
    daemons.set(parent.pid, parent);
  }
  return [...daemons.values()];
}

function optionalPositiveInteger(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseWindowsBrowserProcessJson(output: string): BrowserProcessInfo[] {
  const trimmed = output.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed) as unknown;
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const data = row as { ProcessId?: unknown; ParentProcessId?: unknown; Name?: unknown; CommandLine?: unknown; CreatedAtMs?: unknown };
    const pid = Number(data.ProcessId);
    if (!Number.isSafeInteger(pid) || pid <= 0 || typeof data.CommandLine !== "string") return [];
    const parentPid = optionalPositiveInteger(data.ParentProcessId);
    const createdAtMs = optionalPositiveInteger(data.CreatedAtMs);
    return [{
      pid,
      name: typeof data.Name === "string" ? data.Name : "",
      commandLine: data.CommandLine,
      ...(parentPid !== undefined ? { parentPid } : {}),
      ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    }];
  });
}

function parsePosixBrowserProcessList(output: string): BrowserProcessInfo[] {
  const rows: BrowserProcessInfo[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    const parentPid = optionalPositiveInteger(match[2]);
    rows.push({ pid, name: match[3], commandLine: match[4], ...(parentPid !== undefined ? { parentPid } : {}) });
  }
  return rows;
}

const WINDOWS_BROWSER_PROCESS_QUERY = [
  "$ErrorActionPreference = 'Stop';",
  "Get-CimInstance Win32_Process -Filter \"Name = 'chrome.exe' OR Name = 'msedge.exe' OR Name LIKE 'agent-browser%'\"",
  "| Select-Object ProcessId,ParentProcessId,Name,CommandLine,",
  "@{Name='CreatedAtMs';Expression={if ($_.CreationDate) { [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() }}}",
  "| ConvertTo-Json -Compress",
].join(" ");

/** Browser processes and agent-browser processes, with their parents. */
async function listBrowserProcesses(): Promise<BrowserProcessInfo[]> {
  if (platform() === "win32") {
    const { stdout } = await execFileAsync("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      WINDOWS_BROWSER_PROCESS_QUERY,
    ], { encoding: "utf-8", timeout: 5_000, windowsHide: true });
    return parseWindowsBrowserProcessJson(stdout);
  }

  const { stdout } = await execFileAsync("ps", ["-eo", "pid=,ppid=,comm=,args="], {
    encoding: "utf-8",
    timeout: 5_000,
  });
  return parsePosixBrowserProcessList(stdout);
}

function readLockOwner(
  profileDir: string,
): { raw: string; pid: number | null; alive: boolean; signalable: boolean } | null {
  try {
    const raw = readlinkSync(join(profileDir, "SingletonLock"));
    const pid = parseInt(raw.split("-").pop() ?? "", 10);
    if (!pid) return { raw, pid: null, alive: false, signalable: false };
    try {
      process.kill(pid, 0);
      return { raw, pid, alive: true, signalable: true };
    } catch (err) {
      if (isRecord(err) && err.code === "ESRCH") {
        return { raw, pid, alive: false, signalable: false };
      }
      return { raw, pid, alive: true, signalable: false };
    }
  } catch {
    return null;
  }
}

/** Whether a browser is running on the profile; on Windows its lock file goes when it exits. */
function isProfileInUse(profileDir: string): boolean {
  if (platform() !== "win32") return readLockOwner(profileDir)?.alive === true;
  try {
    return !!lstatSync(join(profileDir, "lockfile"));
  } catch {
    return false;
  }
}

function isLikelyChromeForProfile(pid: number, profileDir: string): boolean {
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf-8");
    const parts = cmdline.split("\0").filter(Boolean);
    const joined = parts.join(" ");
    const looksLikeChrome = parts.some((part) =>
      /(chrome|chromium|google-chrome|msedge|microsoft-edge)/i.test(part),
    );
    if (!looksLikeChrome) return false;
    const normalizedDir = profileDir.replaceAll("\\", "/");
    return joined.includes(normalizedDir) || joined.includes(`--user-data-dir=${normalizedDir}`);
  } catch {
    return false;
  }
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function withQueuedLane<T>(
  laneKey: string,
  telemetryStore: TelemetryStore | undefined,
  metadata: Record<string, unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = laneQueues.get(laneKey) ?? Promise.resolve();
  const queuedAhead = laneDepths.get(laneKey) ?? 0;
  laneDepths.set(laneKey, queuedAhead + 1);

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const current = previous.catch(() => undefined).then(() => gate);
  laneQueues.set(laneKey, current);

  const enqueuedAt = Date.now();
  await previous.catch(() => undefined);

  try {
    const waitDuration = Date.now() - enqueuedAt;
    safeRecordBrowserSpan(
      telemetryStore,
      "browser.queue.wait",
      waitDuration,
      {
        ...metadata,
        queueKey: laneKey,
        queuedAhead,
      },
    );
    return await fn();
  } finally {
    release();
    const nextDepth = Math.max(0, (laneDepths.get(laneKey) ?? 1) - 1);
    if (nextDepth === 0) laneDepths.delete(laneKey);
    else laneDepths.set(laneKey, nextDepth);
    if (laneQueues.get(laneKey) === current) {
      laneQueues.delete(laneKey);
    }
  }
}

async function runBrowserCommand(
  command: BrowserCommand,
  timeout = DEFAULT_TIMEOUT,
  options: BrowserCommandOptions = {},
): Promise<BrowserCommandResult> {
  const browserOpId = options.browserOpId ?? randomUUID();
  const browserTarget = options.browserTarget ?? getBridgeBrowserTarget();
  const spanName = commandSpanName(command);
  const metadata = {
    browserOpId,
    toolName: options.toolName,
    attempt: options.attempt ?? 1,
    timeoutMs: options.timeoutMs ?? timeout,
    browserSession: browserTarget.sessionName,
    urlHost: hostFromCommand(command),
    ...options.metadata,
  };

  logBrowser("command.start", { commandName: spanName, ...metadata });
  const startedAt = Date.now();
  const launch = await browserLaunchFor(browserTarget);
  const result = await runAgentBrowserJsonCommand(
    POINTER_COMMANDS.has(command[0]) && !command.includes("--human") ? [...command, "--human"] : command,
    timeout,
    await buildBrowserEnv(browserTarget, process.env, launch),
  );
  if (result.ok) openLaunches.set(browserTarget.sessionName, launch);
  const duration = Date.now() - startedAt;

  recordBrowserSpan(options.telemetryStore, spanName, duration, {
    ...metadata,
    success: result.ok,
    failureCode: result.ok ? undefined : failureCode(result.output),
    signature: result.ok ? undefined : failureSignature(result.output) ?? undefined,
  });
  if (!result.ok) {
    recordBrowserSpan(options.telemetryStore, `${spanName}.failed`, duration, {
      ...metadata,
      failureCode: failureCode(result.output),
      signature: failureSignature(result.output) ?? undefined,
    });
  }

  logBrowser("command.finish", {
    commandName: spanName,
    durationMs: duration,
    success: result.ok,
    failureCode: result.ok ? undefined : failureCode(result.output),
    signature: result.ok ? undefined : failureSignature(result.output) ?? undefined,
    ...metadata,
  });
  return result;
}

function agentBrowserJsonOutput(command: BrowserCommand, envelope: AgentBrowserJsonEnvelope): string {
  if (!envelope.success) {
    if (typeof envelope.error === "string") return envelope.error;
    return envelope.error ? JSON.stringify(envelope.error) : "agent-browser command failed";
  }
  const data = envelope.data;
  if (!data) return "";
  if (command[0] === "get" && command[1] === "url" && typeof data.url === "string") return data.url;
  if (command[0] === "get" && command[1] === "title" && typeof data.title === "string") return data.title;
  if (command[0] === "get" && command[1] === "text" && typeof data.text === "string") return data.text;
  if (command[0] === "snapshot" && typeof data.snapshot === "string") return data.snapshot;
  if (command[0] === "eval" && data.result !== undefined) {
    return typeof data.result === "string" ? data.result : JSON.stringify(data.result);
  }
  if (command[0] === "open") {
    const title = typeof data.title === "string" ? data.title : "";
    const url = typeof data.url === "string" ? data.url : "";
    return [title, url].filter(Boolean).join("\n");
  }
  if (typeof data.message === "string") return data.message;
  if (typeof data.state === "string") return data.state;
  // Other commands answer in their own shape; `eval` reports its page even with no script result.
  const { lifecycle: _lifecycle, ...rest } = data;
  return command[0] === "eval" || Object.keys(rest).length === 0 ? "" : JSON.stringify(rest);
}

function parseAgentBrowserEnvelope(stdout: string): AgentBrowserJsonEnvelope | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const envelope = JSON.parse(trimmed) as AgentBrowserJsonEnvelope;
    return typeof envelope.success === "boolean" ? envelope : null;
  } catch {
    return null;
  }
}

/** The CLI may linger after printing JSON: finish once stdout holds a whole value, then kill it. */
async function runAgentBrowserJsonCommand(
  command: BrowserCommand,
  timeout: number,
  env: NodeJS.ProcessEnv,
): Promise<BrowserCommandResult> {
  let stdout = "";
  let stderr = "";
  let failure: unknown;
  try {
    const invocation = agentBrowserInvocation([...command, "--json"]);
    if (!invocation) {
      return {
        ok: false,
        output: "agent-browser is started through the Windows command shell here, which cannot be given a "
          + "line break or a command this long. Reinstall agent-browser (npm install -g agent-browser) so "
          + "the Bridge finds its executable and needs no shell.",
      };
    }
    ({ stdout, stderr } = await getProcessHost().execFile(
      invocation.file,
      invocation.args,
      {
        encoding: "utf-8",
        maxBuffer: 10 * 1024 * 1024,
        env,
        windowsVerbatimArguments: invocation.verbatim,
        timeout,
        completeWhen: "stdout-json",
      },
    ));
  } catch (error) {
    failure = error;
    const commandError = error as { stdout?: unknown; stderr?: unknown };
    stdout = commandError.stdout?.toString() ?? "";
    stderr = commandError.stderr?.toString() ?? "";
  }

  const envelope = parseAgentBrowserEnvelope(stdout);
  if (envelope) {
    return {
      ok: envelope.success,
      output: agentBrowserJsonOutput(command, envelope),
      ...(envelope.success && envelope.data ? { data: envelope.data } : {}),
    };
  }
  if (failure === undefined) return { ok: true, output: (stdout || stderr).trim() };

  const timedOut = (failure as { killed?: boolean }).killed === true;
  return {
    ok: false,
    output: stderr.trim()
      || stdout.trim()
      || (timedOut ? `agent-browser command timed out after ${timeout}ms` : String(failure)),
  };
}

/** The password goes over stdin, so no argument list, process listing or error shows it. */
export async function saveAgentBrowserLogin(
  name: string,
  login: { url: string; username: string; password: string },
  browserTarget: BrowserTarget,
  timeout = 20_000,
): Promise<{ ok: boolean; output: string }> {
  const invocation = agentBrowserInvocation(
    ["auth", "save", name, "--url", login.url, "--username", login.username, "--password-stdin", "--json"],
  );
  if (!invocation) return { ok: false, output: "agent-browser cannot be given this login through the Windows command shell." };
  const child = await getProcessHost().spawn(invocation.file, invocation.args, {
    env: await buildBrowserEnv(browserTarget, process.env, await browserLaunchFor(browserTarget)),
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
    windowsVerbatimArguments: invocation.verbatim,
  });
  return new Promise((resolve) => {
    let stdout = "";
    let done = false;
    const finish = (result: { ok: boolean; output: string }): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // The client prints its result and may then linger, as for every other command.
      if (child.exitCode === null) child.kill();
      resolve(result);
    };
    const answered = (): boolean => {
      const envelope = parseAgentBrowserEnvelope(stdout);
      if (envelope) finish({ ok: envelope.success, output: agentBrowserJsonOutput(["auth", "save"], envelope) });
      return !!envelope;
    };
    const timer = setTimeout(() => finish({ ok: false, output: `agent-browser did not save the login within ${timeout}ms` }), timeout);
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
      answered();
    });
    child.on("error", () => finish({ ok: false, output: "agent-browser could not be started" }));
    child.on("close", () => {
      if (!answered()) finish({ ok: false, output: "agent-browser did not say whether the login was saved" });
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(login.password);
  });
}

export async function run(
  cmd: ShellCommand,
  timeout = DEFAULT_TIMEOUT,
  execOptions: { env?: NodeJS.ProcessEnv } = {},
): Promise<{ ok: boolean; output: string }> {
  try {
    const { stdout, stderr } = await execAsync(cmd, {
      encoding: "utf-8",
      timeout,
      maxBuffer: 10 * 1024 * 1024,
      env: execOptions.env,
    });
    const output = stdout || stderr;
    return { ok: true, output: output.trim() };
  } catch (err) {
    const stderr = isRecord(err) && typeof err.stderr === "string" ? err.stderr : "";
    const stdout = isRecord(err) && typeof err.stdout === "string" ? err.stdout : "";
    return { ok: false, output: stderr || stdout || String(err) };
  }
}

/** How to run agent-browser with these args; undefined when the Windows shell can't pass them. */
function agentBrowserInvocation(args: string[]): { file: string; args: string[]; verbatim?: true } | undefined {
  const command = getAgentBrowserCommand();
  return command.shell ? windowsShellInvocation(command.file, args) : { file: command.file, args };
}

let agentBrowserVersion: { expiresAt: number; value: Promise<string | undefined> } | undefined;

/** The installed agent-browser's version, such as "0.38.2". Undefined when it cannot be read. */
export function getAgentBrowserVersion(): Promise<string | undefined> {
  const now = Date.now();
  if (agentBrowserVersion && agentBrowserVersion.expiresAt > now) return agentBrowserVersion.value;
  const invocation = agentBrowserInvocation(["--version"])!;
  const value = execFileAsync(invocation.file, invocation.args, {
    encoding: "utf-8",
    timeout: 5_000,
    windowsVerbatimArguments: invocation.verbatim,
  }).then(
    ({ stdout, stderr }) => (stdout || stderr).match(/\d+\.\d+\.\d+/)?.[0],
    () => undefined,
  );
  agentBrowserVersion = { expiresAt: now + 60_000, value };
  return value;
}

/** Advice for a failure the user can fix, or undefined when the output says it all. */
export function browserFailureAdvice(output: string): string | undefined {
  if (failureCode(output) === "transport.timeout"
    || /^(?:CDP command timed out:|agent-browser command timed out after )/.test(output)) {
    // agent-browser's dialog dismissal can fail silently, and an open prompt hangs later reads.
    return "The local browser command timed out. After a click or navigation, a page alert or \"Leave this site?\" "
      + `prompt can cause this. It pauses the page, so reading it (url, title, snapshot, capture) hangs for up to ${DEFAULT_TIMEOUT / 1000} `
      + "seconds each, and `dialog status` does not always show it. Run `dialog accept` first, in a call with "
      + "capture off; for a \"Leave this site?\" prompt that lets the page go. Then check the tabs before repeating "
      + "an action that may already have run.";
  }
  if (failureCode(output) !== "launch.no_usable_sandbox") return undefined;
  return "Chrome cannot use its sandbox on this host. Install Google Chrome from its package so the "
    + "system allows it, or add --no-sandbox to AGENT_BROWSER_ARGS in the Bridge .env.";
}

export async function isAgentBrowserInstalled(): Promise<boolean> {
  const cmd = platform() === "win32" ? sh`where.exe agent-browser` : sh`which agent-browser`;
  return (await run(cmd, 5_000)).ok;
}

function clearProfileRuntimeFiles(profileDir: string): number {
  let removed = 0;
  for (const name of RUNTIME_FILES) {
    try {
      unlinkSync(join(profileDir, name));
      removed++;
    } catch {
      // may not exist
    }
  }
  return removed;
}

/** Remove stale Chrome profile runtime files if the owning process is gone. */
function clearStaleLocks(profileDir: string): boolean {
  try {
    const lock = readLockOwner(profileDir);
    if (!lock?.pid || lock.alive) return false;

    clearProfileRuntimeFiles(profileDir);
    return true;
  } catch {
    return false;
  }
}

/** A process that is already gone needs no report: killing a browser takes its children with it. */
function isAlreadyGone(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
}

// One look after the first round of kills, for processes that appeared in the meantime.
const DISPOSABLE_PROFILE_KILL_PASSES = 2;

/** `stopDaemons` kills the daemon first and looks again: it restarts a browser that dies. */
async function killProfileBoundBrowserProcesses(
  profileDir: string,
  metadata: Record<string, unknown>,
  options: { stopDaemons?: boolean } = {},
): Promise<{
  terminatedPids: number[];
  killedPids: number[];
  remainingPids: number[];
  stoppedDaemonPids: number[];
  processListFailed?: boolean;
}> {
  const terminatedPids: number[] = [];
  const killedPids: number[] = [];
  const remainingPids: number[] = [];
  const stoppedDaemonPids: number[] = [];
  let processListFailed = false;
  // A killed process can stay in the process table for seconds; it must not be handled twice.
  const handledPids = new Set<number>();
  const passes = options.stopDaemons ? DISPOSABLE_PROFILE_KILL_PASSES : 1;

  for (let pass = 1; pass <= passes; pass++) {
    let allProcesses: BrowserProcessInfo[];
    try {
      allProcesses = await listBrowserProcesses();
    } catch (err) {
      logBrowser("recovery.profile_process_discovery_failed", {
        ...metadata,
        error: err instanceof Error ? err.message : String(err),
      });
      processListFailed = true;
      break;
    }
    const processes = allProcesses.filter((processInfo) =>
      isBrowserProcessForProfile(processInfo, profileDir) && !handledPids.has(processInfo.pid));
    if (processes.length === 0) break;

    if (options.stopDaemons) {
      for (const daemon of findOwningDaemons(allProcesses, processes)) {
        if (handledPids.has(daemon.pid)) continue;
        handledPids.add(daemon.pid);
        try {
          process.kill(daemon.pid, "SIGKILL");
          stoppedDaemonPids.push(daemon.pid);
        } catch (err) {
          if (isAlreadyGone(err)) continue;
          logBrowser("recovery.kill_profile_daemon_failed", {
            ...metadata,
            pid: daemon.pid,
            processName: daemon.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    let terminatedThisPass = 0;
    for (const processInfo of processes) {
      handledPids.add(processInfo.pid);
      try {
        process.kill(processInfo.pid, "SIGTERM");
        terminatedPids.push(processInfo.pid);
        terminatedThisPass += 1;
      } catch (err) {
        if (isAlreadyGone(err)) continue;
        logBrowser("recovery.kill_profile_process_failed", {
          ...metadata,
          pid: processInfo.pid,
          processName: processInfo.name,
          signal: "SIGTERM",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (terminatedThisPass > 0) await delay(BROWSER_PROFILE_SIGTERM_GRACE_MS);

    for (const processInfo of processes) {
      try {
        process.kill(processInfo.pid, 0);
      } catch {
        continue;
      }
      try {
        process.kill(processInfo.pid, "SIGKILL");
        killedPids.push(processInfo.pid);
      } catch (err) {
        if (isAlreadyGone(err)) continue;
        remainingPids.push(processInfo.pid);
        logBrowser("recovery.kill_profile_process_failed", {
          ...metadata,
          pid: processInfo.pid,
          processName: processInfo.name,
          signal: "SIGKILL",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  return { terminatedPids, killedPids, remainingPids, stoppedDaemonPids, ...(processListFailed ? { processListFailed } : {}) };
}

async function forceCloseProfileBoundBrowserProcesses(
  profileDir: string,
  telemetryStore: TelemetryStore | undefined,
  metadata: Record<string, unknown>,
  options: { stopDaemons?: boolean } = {},
): Promise<BrowserProcessCleanupResult> {
  const startedAt = Date.now();
  const { stoppedDaemonPids, ...result } = await killProfileBoundBrowserProcesses(profileDir, metadata, options);
  const stoppedDaemons = stoppedDaemonPids.length > 0 ? { stoppedDaemonPids } : {};
  const clearedRuntimeFiles = result.terminatedPids.length > 0 || result.killedPids.length > 0
    ? clearProfileRuntimeFiles(profileDir)
    : 0;
  const duration = Date.now() - startedAt;
  if (result.terminatedPids.length > 0 || result.killedPids.length > 0 || result.remainingPids.length > 0) {
    logBrowser("cleanup.kill_profile_processes", {
      ...metadata,
      ...result,
      ...stoppedDaemons,
      clearedRuntimeFiles,
      durationMs: duration,
    });
    safeRecordBrowserSpan(telemetryStore, "browser.cleanup.kill_profile_processes", duration, {
      ...metadata,
      ...result,
      ...stoppedDaemons,
      clearedRuntimeFiles,
    });
  }
  return { ...result, ...stoppedDaemons, clearedRuntimeFiles };
}

function buildBrowserShutdownResult(
  closeResult: { ok: boolean; output: string },
  cleanupResult: BrowserProcessCleanupResult,
  profileDir: string,
): BrowserShutdownResult {
  const closeFailureCode = closeResult.ok ? undefined : failureCode(closeResult.output);
  const closeFailureSignature = closeResult.ok ? null : failureSignature(closeResult.output);
  const closeOutputSummary = closeResult.ok ? undefined : summarizeCommandOutput(closeResult.output, profileDir);
  const remainingPids = cleanupResult.remainingPids;
  const failureCodeValue: BrowserShutdownFailureCode | undefined = remainingPids.length > 0
    ? "profile_processes_remaining"
    : closeFailureCode;
  const outputSummary = remainingPids.length > 0
    ? `Profile-bound browser processes remain after shutdown: ${remainingPids.join(", ")}`
    : closeOutputSummary;

  return {
    ok: closeResult.ok && remainingPids.length === 0,
    ...(failureCodeValue ? { failureCode: failureCodeValue } : {}),
    ...(outputSummary ? { outputSummary } : {}),
    closeOk: closeResult.ok,
    ...(closeFailureCode ? { closeFailureCode } : {}),
    ...(closeFailureSignature ? { closeFailureSignature } : {}),
    ...(closeOutputSummary ? { closeOutputSummary } : {}),
    ...cleanupResult,
  };
}

/** Whether shutdown left no browser; without a process list, only the daemon's close says so. */
export function browserIsGone(
  shutdown: Pick<BrowserShutdownResult, "remainingPids"> & Partial<Pick<BrowserShutdownResult, "closeOk" | "processListFailed">>,
): boolean {
  return shutdown.remainingPids.length === 0 && !(shutdown.processListFailed && shutdown.closeOk === false);
}

/** Runs agent-browser on a Bridge session; a failed launch clears stuck Chrome and retries once. */
export async function ab(
  command: BrowserCommand,
  timeout = DEFAULT_TIMEOUT,
  options: BrowserCommandOptions = {},
): Promise<BrowserCommandResult> {
  const browserOpId = options.browserOpId ?? randomUUID();
  const browserTarget = options.browserTarget ?? getBridgeBrowserTarget();
  const commandName = commandSpanName(command);
  const attemptOptions = { ...options, browserTarget, browserOpId };
  const result = await runBrowserCommand(command, timeout, { ...attemptOptions, attempt: options.attempt ?? 1 });
  // Recovery kills the profile's browser, and with it the tabs of everyone else in a shared one.
  if (result.ok || options.skipRecovery || browserTarget.attachedTo) return result;

  const signature = failureSignature(result.output);
  if (!signature) return result;
  // Nothing in the profile is wrong; the host refuses the browser, and so it will again.
  if (failureCode(result.output) === "launch.no_usable_sandbox") return result;

  const recovery = {
    browserOpId,
    toolName: options.toolName,
    browserSession: browserTarget.sessionName,
    commandName,
    signature,
  };
  const record = (name: string, duration: number, metadata: Record<string, unknown> = {}): void =>
    recordBrowserSpan(options.telemetryStore, `browser.${name}`, duration, { ...recovery, ...metadata });
  /** Runs the command a second time, once whatever stood in its way has been dealt with. */
  const retry = async (failedAs?: "failed"): Promise<BrowserCommandResult> => {
    const startedAt = Date.now();
    const again = await runBrowserCommand(command, timeout, { ...attemptOptions, attempt: 2 });
    record("recovery.retry", Date.now() - startedAt, {
      retryOutcome: again.ok
        ? "succeeded"
        : failedAs ?? (failureSignature(again.output) === signature ? "failed_same_signature" : "failed_new_signature"),
    });
    return again;
  };

  if (failureCode(result.output) === "transport.connection_refused") {
    await delay(BROWSER_LOCK_OWNER_KILL_GRACE_MS);
    const again = await retry("failed");
    if (again.ok) return again;
  }

  const lock = readLockOwner(browserTarget.profileDir);
  record("recovery.detected", 0, {
    failureCode: failureCode(result.output),
    lockPid: lock?.pid ?? undefined,
    lockPidAlive: lock?.alive ?? false,
    lockPidSignalable: lock?.signalable ?? false,
  });

  if (clearStaleLocks(browserTarget.profileDir)) {
    logBrowser("recovery.clear_stale_lock", recovery);
    record("recovery.clear_stale_lock", 0);
    return retry();
  }

  if (!lock) {
    logBrowser("recovery.no_lock_file", recovery);
    if (!isLaunchProfileWedge(result.output)) return result;

    const killStartedAt = Date.now();
    // The command is retried on the same session, so its daemon stays.
    const { stoppedDaemonPids: _stoppedDaemonPids, ...killResult } =
      await killProfileBoundBrowserProcesses(browserTarget.profileDir, recovery);
    if (killResult.terminatedPids.length === 0 && killResult.killedPids.length === 0) {
      record("recovery.no_profile_processes", Date.now() - killStartedAt);
      return result;
    }
    const clearedRuntimeFiles = clearProfileRuntimeFiles(browserTarget.profileDir);
    const killDuration = Date.now() - killStartedAt;
    logBrowser("recovery.kill_profile_processes", { ...recovery, ...killResult, clearedRuntimeFiles, durationMs: killDuration });
    record("recovery.kill_profile_processes", killDuration, { ...killResult, clearedRuntimeFiles });
    return retry();
  }

  if (!lock.alive || !lock.pid) return result;

  const probeStartedAt = Date.now();
  const probe = await runBrowserCommand(["get", "url"], 5_000, {
    ...attemptOptions,
    attempt: 1,
    metadata: { ...(options.metadata ?? {}), probeFor: commandName },
  });
  record("health.probe", Date.now() - probeStartedAt, {
    success: probe.ok,
    lockPid: lock.pid,
    lockPidSignalable: lock.signalable,
  });
  if (probe.ok) return result;

  if (!lock.signalable || !isLikelyChromeForProfile(lock.pid, browserTarget.profileDir)) {
    logBrowser("recovery.skip_kill_unverified_lock_owner", { ...recovery, lockPid: lock.pid });
    record("recovery.skip_unverified_lock_owner", 0, { lockPid: lock.pid, lockPidSignalable: lock.signalable });
    return result;
  }

  const killStartedAt = Date.now();
  try {
    process.kill(lock.pid);
  } catch (err) {
    logBrowser("recovery.kill_lock_owner_failed", {
      ...recovery,
      lockPid: lock.pid,
      error: err instanceof Error ? err.message : String(err),
    });
    return result;
  }
  await delay(BROWSER_LOCK_OWNER_KILL_GRACE_MS);
  clearStaleLocks(browserTarget.profileDir);
  const killDuration = Date.now() - killStartedAt;
  logBrowser("recovery.kill_lock_owner", { ...recovery, lockPid: lock.pid, durationMs: killDuration });
  record("recovery.kill_lock_owner", killDuration, { lockPid: lock.pid, lockPidSignalable: lock.signalable });
  return retry();
}

export async function withBridgeBrowserSession<T>(
  browserTarget: BrowserTarget,
  fn: () => Promise<T>,
): Promise<T> {
  return withQueuedLane(browserTarget.sessionName, undefined, {
    browserSession: browserTarget.sessionName,
  }, fn);
}

export async function shutdownBridgeBrowser(
  browserTarget: BrowserTarget = getBridgeBrowserTarget(),
  telemetryStore?: TelemetryStore,
): Promise<BrowserShutdownResult> {
  return withBridgeBrowserSession(browserTarget, async () => {
    const startedAt = Date.now();
    const launch = await browserLaunchFor(browserTarget, { probeGraphics: false });
    const env = await buildBrowserEnv(browserTarget, process.env, launch);
    const closeResult = await runAgentBrowserJsonCommand(["close"], 10_000, env);
    openLaunches.delete(browserTarget.sessionName);
    const forceCloseResult: BrowserProcessCleanupResult = browserTarget.attachedTo
      ? { terminatedPids: [], killedPids: [], remainingPids: [], clearedRuntimeFiles: 0 }
      : await forceCloseProfileBoundBrowserProcesses(browserTarget.profileDir, telemetryStore, {
          browserSession: browserTarget.sessionName,
          ...(!closeResult.ok ? { closeFailureCode: failureCode(closeResult.output) } : {}),
          cleanupPhase: "primary_shutdown",
        }, { stopDaemons: browserTarget.stopDaemonOnShutdown === true });
    if (forceCloseResult.stoppedDaemonPids?.length) {
      await removeDaemonStateFiles(browserTarget.sessionName, env);
    }
    const shutdownResult = buildBrowserShutdownResult(closeResult, forceCloseResult, browserTarget.profileDir);
    const duration = Date.now() - startedAt;
    recordBrowserSpan(telemetryStore, "browser.lifecycle.shutdown", duration, {
      session: browserTarget.sessionName,
      success: shutdownResult.ok,
      closeOk: shutdownResult.closeOk,
      failureCode: shutdownResult.failureCode,
      closeFailureCode: shutdownResult.closeFailureCode,
      closeFailureSignature: shutdownResult.closeFailureSignature,
      terminatedPids: shutdownResult.terminatedPids,
      killedPids: shutdownResult.killedPids,
      remainingPids: shutdownResult.remainingPids,
      clearedRuntimeFiles: shutdownResult.clearedRuntimeFiles,
    });
    logBrowser("lifecycle.shutdown", {
      session: browserTarget.sessionName,
      durationMs: duration,
      success: shutdownResult.ok,
      closeOk: shutdownResult.closeOk,
      failureCode: shutdownResult.failureCode,
      closeFailureCode: shutdownResult.closeFailureCode,
      closeFailureSignature: shutdownResult.closeFailureSignature,
      terminatedPids: shutdownResult.terminatedPids,
      killedPids: shutdownResult.killedPids,
      remainingPids: shutdownResult.remainingPids,
      clearedRuntimeFiles: shutdownResult.clearedRuntimeFiles,
    });
    return shutdownResult;
  });
}
