// The one place that picks browser executable, args and session for every agent-browser command.

import { homedir, platform } from "node:os";
import path from "node:path";

import type {
  BrowserBuildDiagnostics,
  BrowserBuildKind,
  BrowserExecutableSource,
  BrowserLaunchDiagnostics,
} from "../shared/browser-diagnostics.js";
import { isVersionBelow } from "../shared/browser-diagnostics.js";
import {
  findDownloadedBrowser,
  isExecutableFile,
  readBrowserVersion,
  readJsonFile,
  readModifiedAt,
  readWebGlRenderer,
} from "./browser-launch-host.js";

export interface BrowserTarget {
  sessionName: string;
  profileDir: string;
  executablePath?: string;
  headed?: boolean;
  /** Counts from the last command, so it must exceed any single command's duration. */
  idleTimeoutMs?: number;
  /** Shutdown also stops the daemon, which would idle on for a browser closed after each use. */
  stopDaemonOnShutdown?: boolean;
  /** DevTools address of tabs in a browser others use too, which commands must never close. */
  attachedTo?: string;
}

export interface BrowserLaunchConfig {
  executablePath?: string;
  masterProfileDirectory?: string;
  headed?: boolean;
}

export interface ResolvedBrowserExecutable {
  /** Absent when the choice is left to agent-browser, which uses the Chrome it downloaded. */
  path?: string;
  source: BrowserExecutableSource;
}

/** How a browser starts, once Settings, the environment and agent-browser's config are combined. */
export interface ResolvedBrowserLaunch extends BrowserLaunchDiagnostics {
  executable: ResolvedBrowserExecutable;
  headed: boolean;
  /** The one sites see. Absent when it is the browser's own and its version cannot be read. */
  userAgent?: string;
  /** Set when agent-browser must replace it, which also empties the browser's brand list. */
  userAgentOverride?: string;
}

export interface ResolveBrowserLaunchOptions {
  env?: NodeJS.ProcessEnv;
  readAgentBrowserVersion?: () => Promise<string | undefined>;
  /** False: do not start a browser to test the graphics card, for a caller that only closes one. */
  probeGraphics?: boolean;
}

type PlatformName = ReturnType<typeof platform>;

/** Allows software WebGL without a GPU, as no WebGL looks unlike any desktop; a GPU still wins. */
const BRIDGE_BROWSER_ARGS = ["--enable-unsafe-swiftshader"] as const;
/** While this Blink feature is on, `navigator.webdriver` is true and most bot checks stop there. */
const AUTOMATION_CONTROLLED = "AutomationControlled";
const DISABLE_BLINK_FEATURES = "--disable-blink-features=";
/** Edge's new-tab page is a news feed that keeps a processor busy for as long as it is open. */
const BLANK_START_PAGE = "about:blank";
const USER_AGENT_SWITCH = "--user-agent=";
/** Older ones split arguments at every comma, and every User-Agent has one. */
const COMMA_SAFE_ARGS_VERSION = "0.39.2";
/** Reaches the graphics card where Chrome's own choice does not, such as under Xvfb. */
const HARDWARE_WEBGL_SWITCH = "--use-angle=vulkan";
// agent-text-audit: format (Chrome's command line switches)
const GRAPHICS_SWITCH = /^--(?:use-(?:angle|gl|vulkan)|disable-(?:gpu|webgl|3d-apis))(?:=|$)/;

/** Fits nearly every screen, and shows about as much of a page as a headless browser does. */
const WINDOW_SIZE_SWITCH = "--window-size=1280,800";
// agent-text-audit: format (Chrome's command line switches)
const WINDOW_SWITCH = /^--(?:window-(?:size|position)|start-(?:maximized|fullscreen)|kiosk)(?:=|$)/;

const SYSTEM_BROWSER_CACHE_MS = 60_000;
const AGENT_BROWSER_CONFIG_CACHE_MS = 5_000;

function normalizeConfiguredPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

export function getBrowserLaunchConfig(settings?: {
  browser?: BrowserLaunchConfig | null;
}): BrowserLaunchConfig {
  const executablePath = normalizeConfiguredPath(settings?.browser?.executablePath);
  const masterProfileDirectory = normalizeConfiguredPath(settings?.browser?.masterProfileDirectory);
  const headed = settings?.browser?.headed === true;
  return {
    ...(executablePath ? { executablePath } : {}),
    ...(masterProfileDirectory ? { masterProfileDirectory } : {}),
    ...(headed ? { headed } : {}),
  };
}

/** Release-channel, self-updating browsers, best first; sites distrust Chrome for Testing. */
export function systemBrowserCandidates(
  platformName: PlatformName,
  env: NodeJS.ProcessEnv,
  home = homedir(),
): string[] {
  if (platformName === "win32") {
    const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA]
      .filter((root): root is string => !!root?.trim());
    return [
      ...roots.map((root) => path.win32.join(root, "Google", "Chrome", "Application", "chrome.exe")),
      ...roots.map((root) => path.win32.join(root, "Microsoft", "Edge", "Application", "msedge.exe")),
    ];
  }
  if (platformName === "darwin") {
    const chrome = path.posix.join("Google Chrome.app", "Contents", "MacOS", "Google Chrome");
    const edge = path.posix.join("Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge");
    return [
      path.posix.join("/Applications", chrome),
      path.posix.join(home, "Applications", chrome),
      path.posix.join("/Applications", edge),
    ];
  }
  // Package installs first, so one made later takes over from a copy in the user's own folders.
  const onPath = (env.PATH ?? "").split(path.posix.delimiter).filter(Boolean).flatMap((directory) =>
    ["google-chrome-stable", "google-chrome", "microsoft-edge-stable"]
      .map((name) => path.posix.join(directory, name)));
  return [
    "/opt/google/chrome/chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
    "/opt/microsoft/msedge/msedge",
    "/usr/bin/microsoft-edge-stable",
    ...onPath,
  ];
}

let systemBrowser: { key: string; expiresAt: number; path: Promise<string | undefined> } | undefined;

function findSystemBrowser(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const candidates = systemBrowserCandidates(platform(), env);
  const key = candidates.join("\n");
  const now = Date.now();
  if (systemBrowser?.key === key && systemBrowser.expiresAt > now) return systemBrowser.path;
  const found = (async () => {
    for (const candidate of candidates) {
      if (await isExecutableFile(candidate)) return candidate;
    }
    return undefined;
  })();
  systemBrowser = { key, expiresAt: now + SYSTEM_BROWSER_CACHE_MS, path: found };
  return found;
}

let downloadedBrowser: { expiresAt: number; path: Promise<string | undefined> } | undefined;

function findDownloadedBrowserCached(): Promise<string | undefined> {
  const now = Date.now();
  if (downloadedBrowser && downloadedBrowser.expiresAt > now) return downloadedBrowser.path;
  downloadedBrowser = { expiresAt: now + SYSTEM_BROWSER_CACHE_MS, path: findDownloadedBrowser() };
  return downloadedBrowser.path;
}

/** Settings, env, system browser, then newest downloaded CfT; we pick so we know the version. */
export async function resolveBrowserExecutable(
  launchConfig: BrowserLaunchConfig = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedBrowserExecutable> {
  const settingsPath = normalizeConfiguredPath(launchConfig.executablePath);
  if (settingsPath) return { path: settingsPath, source: "settings" };
  const environmentPath = normalizeConfiguredPath(env.AGENT_BROWSER_EXECUTABLE_PATH);
  if (environmentPath) return { path: environmentPath, source: "environment" };
  const systemPath = await findSystemBrowser(env);
  if (systemPath) return { path: systemPath, source: "system" };
  const downloadedPath = await findDownloadedBrowserCached();
  return downloadedPath ? { path: downloadedPath, source: "downloaded" } : { source: "auto-detect" };
}

/** What the browser's own window would say it is running on; Chrome reports these fixed values. */
function userAgentPlatform(platformName: PlatformName): string {
  if (platformName === "win32") return "Windows NT 10.0; Win64; x64";
  if (platformName === "darwin") return "Macintosh; Intel Mac OS X 10_15_7";
  return "X11; Linux x86_64";
}

/** Real User-Agent, no HeadlessChrome; undefined if version unknown, as a wrong one flags bots. */
export function browserUserAgent(build: BrowserBuildDiagnostics, platformName: PlatformName = platform()): string | undefined {
  const major = build.version?.match(/(\d+)(?:\.\d+)+/)?.[1];
  if (!major) return undefined;
  const version = `${major}.0.0.0`;
  const base = `Mozilla/5.0 (${userAgentPlatform(platformName)}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`;
  return build.kind === "edge" ? `${base} Edg/${version}` : base;
}

/** Split at newlines when there are any, else at commas, except the one in `1280,800`. */
export function parseBrowserArgs(value: unknown): string[] {
  const parts = Array.isArray(value)
    ? value.filter((part): part is string => typeof part === "string")
    : typeof value === "string"
      ? value.split(value.includes("\n") ? /\r?\n/ : /(?<!=\d+),|,(?!\d+\s*(?:,|$))/)
      : [];
  return parts.map((part) => part.trim()).filter(Boolean);
}

/** Newline-separated, so an argument may itself contain commas. */
export function formatBrowserArgs(args: readonly string[]): string {
  return args.join("\n");
}

/** The arguments the deployment asked for, completed with the ones every Bridge browser gets. */
export function composeBrowserLaunchArgs(inherited: readonly string[]): string[] {
  const args = inherited.filter((arg) => arg !== BLANK_START_PAGE);
  // Chrome honours only the last occurrence of a switch, so the feature joins an existing list.
  const blinkIndex = args.reduce((last, arg, index) => (arg.startsWith(DISABLE_BLINK_FEATURES) ? index : last), -1);
  if (blinkIndex === -1) {
    args.push(`${DISABLE_BLINK_FEATURES}${AUTOMATION_CONTROLLED}`);
  } else {
    const features = args[blinkIndex].slice(DISABLE_BLINK_FEATURES.length).split(",").filter(Boolean);
    if (!features.includes(AUTOMATION_CONTROLLED)) {
      args[blinkIndex] = `${DISABLE_BLINK_FEATURES}${[...features, AUTOMATION_CONTROLLED].join(",")}`;
    }
  }
  for (const arg of BRIDGE_BROWSER_ARGS) {
    if (!args.includes(arg)) args.push(arg);
  }
  args.push(BLANK_START_PAGE);
  return args;
}

interface AgentBrowserConfig {
  args?: string[];
  headed?: boolean;
  extensions?: boolean;
  userAgent?: string;
}

/** The settings in agent-browser's own config files that decide how the browser starts. */
async function readAgentBrowserConfig(explicit: string | undefined): Promise<AgentBrowserConfig> {
  // The project file overrides the user's, as it does in agent-browser.
  const files = explicit
    ? [explicit]
    : [path.join(homedir(), ".agent-browser", "config.json"), path.resolve("agent-browser.json")];
  const config: AgentBrowserConfig = {};
  for (const file of files) {
    // A missing or unreadable file configures nothing, as for agent-browser.
    const parsed = await readJsonFile(file) as Record<keyof AgentBrowserConfig, unknown> | null | undefined;
    if (!parsed || typeof parsed !== "object") continue;
    if (parsed.args !== undefined) config.args = parseBrowserArgs(parsed.args);
    if (typeof parsed.headed === "boolean") config.headed = parsed.headed;
    if (Array.isArray(parsed.extensions) && parsed.extensions.length > 0) config.extensions = true;
    config.userAgent = normalizeConfiguredPath(parsed.userAgent) ?? config.userAgent;
  }
  return config;
}

let agentBrowserConfig: { key: string; expiresAt: number; value: Promise<AgentBrowserConfig> } | undefined;

function readAgentBrowserConfigCached(env: NodeJS.ProcessEnv): Promise<AgentBrowserConfig> {
  const explicit = normalizeConfiguredPath(env.AGENT_BROWSER_CONFIG);
  const key = explicit ?? "";
  const now = Date.now();
  if (agentBrowserConfig?.key === key && agentBrowserConfig.expiresAt > now) return agentBrowserConfig.value;
  const value = readAgentBrowserConfig(explicit);
  agentBrowserConfig = { key, expiresAt: now + AGENT_BROWSER_CONFIG_CACHE_MS, value };
  return value;
}

/** AGENT_BROWSER_ARGS replaces config-file args, so those are carried over (e.g. --no-sandbox). */
function inheritedLaunchArgs(env: NodeJS.ProcessEnv, config: AgentBrowserConfig): BrowserLaunchDiagnostics {
  const fromEnvironment = env.AGENT_BROWSER_ARGS?.trim();
  if (fromEnvironment) return { args: parseBrowserArgs(fromEnvironment), inheritedFrom: "environment" };
  return config.args?.length
    ? { args: config.args, inheritedFrom: "agent-browser-config" }
    : { args: [], inheritedFrom: "none" };
}

// Kept while the server runs, failures too: an answer that changed would restart open browsers.
const hardwareWebGl = new Map<string, Promise<boolean>>();

/** Whether the browser really draws WebGL on a graphics card with these arguments. */
async function hasHardwareWebGl(executablePath: string, args: readonly string[], probe: boolean): Promise<boolean> {
  // Only switches: the probe opens a page of its own.
  const switches = args.filter((arg) => arg.startsWith("--"));
  const key = [executablePath, await readModifiedAt(executablePath), ...switches].join("\u0000");
  let result = hardwareWebGl.get(key);
  if (!result) {
    if (!probe) return false;
    result = readWebGlRenderer(executablePath, switches).then((renderer) =>
      // agent-text-audit: tool-output (the graphics driver names itself)
      !!renderer?.startsWith("ANGLE (") && !/swiftshader|llvmpipe|lavapipe/i.test(renderer));
    hardwareWebGl.set(key, result);
  }
  return result;
}

/** Combines everything that decides how a browser on the target starts and what sites see. */
export async function resolveBrowserLaunch(
  target: Pick<BrowserTarget, "executablePath" | "headed">,
  options: ResolveBrowserLaunchOptions = {},
): Promise<ResolvedBrowserLaunch> {
  const env = options.env ?? process.env;
  const [executable, config] = await Promise.all([
    resolveBrowserExecutable({ executablePath: target.executablePath }, env),
    readAgentBrowserConfigCached(env),
  ]);
  const inherited = inheritedLaunchArgs(env, config);
  const args = [...inherited.args];
  // agent-browser loads extensions only in a browser with a window.
  const extensions = config.extensions === true || !!env.AGENT_BROWSER_EXTENSIONS?.trim();
  const headed = (target.headed === true || config.headed === true || extensions)
    && !args.some((arg) => arg === "--headless" || arg.startsWith("--headless="));

  // Windows and macOS choose the graphics card by themselves.
  if (platform() === "linux" && executable.path && !args.some((arg) => GRAPHICS_SWITCH.test(arg))) {
    const withHardware = [...args, HARDWARE_WEBGL_SWITCH];
    if (await hasHardwareWebGl(executable.path, composeBrowserLaunchArgs(withHardware), options.probeGraphics !== false)) {
      args.push(HARDWARE_WEBGL_SWITCH);
    }
  }

  const splitsAtCommas = async (): Promise<boolean> => {
    const version = await options.readAgentBrowserVersion?.();
    return !version || isVersionBelow(version, COMMA_SAFE_ARGS_VERSION);
  };
  // Left alone, Chrome opens the size this profile had last, or a narrow upright one under Xvfb.
  if (platform() === "linux" && headed && env.DISPLAY && !args.some((arg) => WINDOW_SWITCH.test(arg)) && !await splitsAtCommas()) {
    args.push(WINDOW_SIZE_SWITCH);
  }

  let userAgentOverride = env.AGENT_BROWSER_USER_AGENT?.trim() || config.userAgent;
  const ownSwitch = args.filter((arg) => arg.startsWith(USER_AGENT_SWITCH)).at(-1);
  let userAgent = userAgentOverride ?? ownSwitch?.slice(USER_AGENT_SWITCH.length);
  if (!userAgent) {
    userAgent = browserUserAgent(await describeBrowserBuild(executable));
    // A browser with a window sends this by itself; only a headless one calls itself that.
    if (userAgent && !headed) {
      if (await splitsAtCommas()) {
        userAgentOverride = userAgent;
      } else {
        args.push(`${USER_AGENT_SWITCH}${userAgent}`);
      }
    }
  }
  return {
    executable,
    headed,
    args: composeBrowserLaunchArgs(args),
    inheritedFrom: inherited.inheritedFrom,
    ...(userAgent ? { userAgent } : {}),
    ...(userAgentOverride ? { userAgentOverride } : {}),
  };
}

/** The environment of an agent-browser command that acts on the given target. */
export async function buildBrowserEnv(
  target: BrowserTarget,
  baseEnv: NodeJS.ProcessEnv = process.env,
  resolvedLaunch?: ResolvedBrowserLaunch,
): Promise<NodeJS.ProcessEnv> {
  const launch = resolvedLaunch ?? await resolveBrowserLaunch(target, { env: baseEnv });
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    AGENT_BROWSER_NAMESPACE: "copilot-bridge",
    AGENT_BROWSER_SESSION: target.sessionName,
    AGENT_BROWSER_PROFILE: target.profileDir,
    AGENT_BROWSER_ARGS: formatBrowserArgs(launch.args),
    ...(launch.executable.path ? { AGENT_BROWSER_EXECUTABLE_PATH: launch.executable.path } : {}),
    ...(target.idleTimeoutMs !== undefined ? { AGENT_BROWSER_IDLE_TIMEOUT_MS: String(target.idleTimeoutMs) } : {}),
  };
  if (target.attachedTo) {
    env.AGENT_BROWSER_CDP = target.attachedTo;
    delete env.AGENT_BROWSER_PROFILE;
  }
  if (launch.userAgentOverride) {
    env.AGENT_BROWSER_USER_AGENT = launch.userAgentOverride;
  } else {
    delete env.AGENT_BROWSER_USER_AGENT;
  }
  if (launch.headed) {
    env.AGENT_BROWSER_HEADED = "true";
  } else {
    delete env.AGENT_BROWSER_HEADED;
  }
  // A blank value, as in a copied .env.example, means no setting rather than a setting of nothing.
  if (!env.AGENT_BROWSER_IDLE_TIMEOUT_MS?.trim()) delete env.AGENT_BROWSER_IDLE_TIMEOUT_MS;
  return env;
}

function browserBuildKind(description: string): BrowserBuildKind {
  // agent-text-audit: tool-output (browser names the OS reports)
  if (/for testing/i.test(description)) return "chrome-for-testing";
  if (/edge/i.test(description)) return "edge";
  if (/chromium/i.test(description)) return "chromium";
  if (/chrome/i.test(description)) return "chrome";
  return "unknown";
}

const browserBuilds = new Map<string, Promise<BrowserBuildDiagnostics>>();

/** What the browser is and how fresh, for the diagnostics page. */
export async function describeBrowserBuild(executable: ResolvedBrowserExecutable): Promise<BrowserBuildDiagnostics> {
  if (!executable.path) return { kind: "chrome-for-testing" };
  const executablePath = executable.path;
  // agent-browser downloads only Chrome for Testing, whose Windows build names no version banner.
  const kindOf = (description: string): BrowserBuildKind =>
    executable.source === "downloaded" ? "chrome-for-testing" : browserBuildKind(description);
  const modifiedAtMs = await readModifiedAt(executablePath);
  if (modifiedAtMs === undefined) return { kind: kindOf(executablePath) };
  const key = `${executablePath}\u0000${modifiedAtMs}`;
  let build = browserBuilds.get(key);
  if (!build) {
    build = (async (): Promise<BrowserBuildDiagnostics> => {
      const version = await readBrowserVersion(executablePath);
      return {
        kind: kindOf(`${version ?? ""} ${executablePath}`),
        ...(version ? { version } : {}),
      };
    })();
    browserBuilds.clear();
    browserBuilds.set(key, build);
  }
  return {
    ...(await build),
    installedDaysAgo: Math.max(0, Math.floor((Date.now() - modifiedAtMs) / 86_400_000)),
  };
}

export function resetBrowserLaunchCachesForTests(): void {
  systemBrowser = undefined;
  downloadedBrowser = undefined;
  agentBrowserConfig = undefined;
  browserBuilds.clear();
  hardwareWebGl.clear();
}
