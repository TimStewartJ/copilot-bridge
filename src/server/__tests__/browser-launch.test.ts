import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { testPath, testPosixPath, testWindowsPath } from "./test-paths.js";

// Re-mocks vitest-setup's host lookups with steerable mocks; browser-launch is fresh per test.
const isExecutableFile = vi.fn<(file: string) => Promise<boolean>>();
const readJsonFile = vi.fn<(file: string) => Promise<unknown>>();
const readModifiedAt = vi.fn<(file: string) => Promise<number | undefined>>();
const readBrowserVersion = vi.fn<(file: string) => Promise<string | undefined>>();
const findDownloadedBrowser = vi.fn<() => Promise<string | undefined>>();
const readWebGlRenderer = vi.fn<(file: string, args: readonly string[]) => Promise<string | undefined>>();

let launch: typeof import("../browser-launch.js");

const BLINK_DEFAULT = "--disable-blink-features=AutomationControlled";
const SWIFTSHADER = "--enable-unsafe-swiftshader";
const BLANK = "about:blank";
const DEFAULT_ARGS = [BLINK_DEFAULT, SWIFTSHADER, BLANK];

const USER_CONFIG = path.join(os.homedir(), ".agent-browser", "config.json");
const PROJECT_CONFIG = path.resolve("agent-browser.json");

/** Answers `readJsonFile` from a table of file contents; any other file is missing. */
function mockConfigFiles(files: Record<string, unknown>): void {
  readJsonFile.mockImplementation(async (file) => files[file]);
}

/** A path with no browser name in it, whatever the host's temp or home directory is called. */
function neutralBinary(name = "app"): string {
  return path.join(path.sep, "srv", "acme", name);
}

beforeEach(async () => {
  isExecutableFile.mockReset().mockResolvedValue(false);
  readJsonFile.mockReset().mockResolvedValue(undefined);
  readModifiedAt.mockReset().mockResolvedValue(undefined);
  readBrowserVersion.mockReset().mockResolvedValue(undefined);
  findDownloadedBrowser.mockReset().mockResolvedValue(undefined);
  readWebGlRenderer.mockReset().mockResolvedValue(undefined);
  vi.doMock("../browser-launch-host.js", () => ({
    isExecutableFile,
    readJsonFile,
    readModifiedAt,
    readBrowserVersion,
    findDownloadedBrowser,
    readWebGlRenderer,
  }));
  vi.resetModules();
  launch = await import("../browser-launch.js");
  launch.resetBrowserLaunchCachesForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("parseBrowserArgs", () => {

  it("accepts Windows line endings", () => {
    expect(launch.parseBrowserArgs("--window-size=1280,720\r\n--no-sandbox\r\n")).toEqual([
      "--window-size=1280,720",
      "--no-sandbox",
    ]);
  });

  it("keeps the comma of a size or position in a list separated by commas", () => {
    expect(launch.parseBrowserArgs("--no-sandbox,--window-size=1600,900,--window-position=0,0,about:blank"))
      .toEqual(["--no-sandbox", "--window-size=1600,900", "--window-position=0,0", "about:blank"]);
  });

  it("takes the strings of an array as they are and drops everything else", () => {
    expect(launch.parseBrowserArgs(["--window-size=1280,720", 7, null, undefined, { arg: "--x" }, "--no-sandbox"]))
      .toEqual(["--window-size=1280,720", "--no-sandbox"]);
  });

  it("trims each argument and drops blank ones", () => {
    expect(launch.parseBrowserArgs("  --no-sandbox , ,, --lang=en-US  ,")).toEqual(["--no-sandbox", "--lang=en-US"]);
    expect(launch.parseBrowserArgs("\n  --no-sandbox  \n\n \n--lang=en-US\n")).toEqual(["--no-sandbox", "--lang=en-US"]);
    expect(launch.parseBrowserArgs(["  --no-sandbox  ", "", "   "])).toEqual(["--no-sandbox"]);
  });
});

describe("formatBrowserArgs", () => {

  it("round-trips what the Bridge composes around a single argument with a comma", () => {
    const composed = launch.composeBrowserLaunchArgs(["--window-size=1280,720"]);
    expect(launch.parseBrowserArgs(launch.formatBrowserArgs(composed))).toEqual(composed);
  });
});

describe("composeBrowserLaunchArgs", () => {

  it("adds AutomationControlled to an existing list of disabled Blink features instead of a second switch", () => {
    expect(launch.composeBrowserLaunchArgs(["--disable-blink-features=Foo,Bar", "--no-sandbox"])).toEqual([
      "--disable-blink-features=Foo,Bar,AutomationControlled",
      "--no-sandbox",
      SWIFTSHADER,
      BLANK,
    ]);
  });

  it("extends the last list even when only an earlier one names AutomationControlled", () => {
    expect(launch.composeBrowserLaunchArgs([
      "--disable-blink-features=AutomationControlled",
      "--disable-blink-features=Foo",
    ])).toEqual([
      "--disable-blink-features=AutomationControlled",
      "--disable-blink-features=Foo,AutomationControlled",
      SWIFTSHADER,
      BLANK,
    ]);
  });

  it("does not repeat AutomationControlled when the list already has it", () => {
    expect(launch.composeBrowserLaunchArgs(["--disable-blink-features=AutomationControlled,Foo"])).toEqual([
      "--disable-blink-features=AutomationControlled,Foo",
      SWIFTSHADER,
      BLANK,
    ]);
    expect(launch.composeBrowserLaunchArgs([BLINK_DEFAULT])).toEqual(DEFAULT_ARGS);
  });

  it("does not repeat the software WebGL switch when it is inherited", () => {
    expect(launch.composeBrowserLaunchArgs([SWIFTSHADER, "--no-sandbox"])).toEqual([
      SWIFTSHADER,
      "--no-sandbox",
      BLINK_DEFAULT,
      BLANK,
    ]);
  });

  it("puts the blank start page last, once, wherever the inherited arguments had it", () => {
    const composed = launch.composeBrowserLaunchArgs(["--no-sandbox", "about:blank", "--lang=en-US", "about:blank"]);
    expect(composed).toEqual(["--no-sandbox", "--lang=en-US", ...DEFAULT_ARGS]);
    expect(composed.filter((arg) => arg === "about:blank")).toHaveLength(1);
    expect(composed.at(-1)).toBe("about:blank");
  });

  it("is idempotent for several lists of disabled Blink features", () => {
    const once = launch.composeBrowserLaunchArgs(["--disable-blink-features=Foo", "--disable-blink-features=Bar"]);
    expect(launch.composeBrowserLaunchArgs(once)).toEqual(once);
  });
});

describe("inherited launch arguments", () => {
  async function launchArgs(env: NodeJS.ProcessEnv) {
    const { args, inheritedFrom } = await launch.resolveBrowserLaunch({}, { env });
    return { args, inheritedFrom };
  }

  it("has no inherited arguments when the file AGENT_BROWSER_CONFIG names is missing", async () => {
    const explicit = testPath("agent-browser", "missing.json");
    mockConfigFiles({ [USER_CONFIG]: { args: ["--from-user-config"] } });

    await expect(launchArgs({ AGENT_BROWSER_CONFIG: explicit })).resolves.toEqual({
      args: DEFAULT_ARGS,
      inheritedFrom: "none",
    });
    expect(readJsonFile.mock.calls).toEqual([[explicit]]);
  });

  it("inherits the user config arguments when both the environment and project leave them unset", async () => {
    mockConfigFiles({ [USER_CONFIG]: { args: "--no-sandbox, --lang=en-US" }, [PROJECT_CONFIG]: { headed: true } });

    await expect(launchArgs({ AGENT_BROWSER_ARGS: "  \n " })).resolves.toEqual({
      args: ["--no-sandbox", "--lang=en-US", ...DEFAULT_ARGS],
      inheritedFrom: "agent-browser-config",
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ["`args` is not a list of arguments", { [USER_CONFIG]: { args: 7 } }],
    ["the files do not hold an object", { [USER_CONFIG]: "--no-sandbox", [PROJECT_CONFIG]: null }],
  ])("has only the Bridge's own arguments when %s", async (_label, files) => {
    mockConfigFiles(files);

    await expect(launchArgs({})).resolves.toEqual({
      args: DEFAULT_ARGS,
      inheritedFrom: "none",
    });
  });

  it("does not answer a different environment from the cache", async () => {
    const explicit = testPath("agent-browser", "custom.json");
    mockConfigFiles({
      [USER_CONFIG]: { args: ["--from-user-config"] },
      [PROJECT_CONFIG]: { args: ["--from-project"] },
      [explicit]: { args: ["--from-explicit"] },
    });

    const fromFiles = await launchArgs({});
    expect(fromFiles).toEqual({ args: ["--from-project", ...DEFAULT_ARGS], inheritedFrom: "agent-browser-config" });
    readJsonFile.mockClear();
    const fromExplicit = await launchArgs({ AGENT_BROWSER_CONFIG: `  ${explicit}  ` });
    expect(readJsonFile.mock.calls).toEqual([[explicit]]);
    const fromEnvironment = await launchArgs({ AGENT_BROWSER_ARGS: "--from-environment" });

    expect(fromExplicit).toEqual({ args: ["--from-explicit", ...DEFAULT_ARGS], inheritedFrom: "agent-browser-config" });
    expect(fromEnvironment).toEqual({ args: ["--from-environment", ...DEFAULT_ARGS], inheritedFrom: "environment" });
  });

  it("reads the files again after the cached answer has gone stale", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-10T12:00:00Z"));
    mockConfigFiles({ [USER_CONFIG]: { args: ["--no-sandbox"] } });
    await launchArgs({});
    mockConfigFiles({ [USER_CONFIG]: { args: ["--changed"] } });

    vi.setSystemTime(new Date("2026-03-10T13:00:00Z"));

    await expect(launchArgs({})).resolves.toMatchObject({ args: ["--changed", ...DEFAULT_ARGS] });
  });
});

describe("systemBrowserCandidates", () => {
  const chromeExe = ["Google", "Chrome", "Application", "chrome.exe"];
  const edgeExe = ["Microsoft", "Edge", "Application", "msedge.exe"];

  it("lists Chrome under every Windows install root before Edge", () => {
    const programFiles = testWindowsPath("Program Files");
    const programFilesX86 = testWindowsPath("Program Files (x86)");
    const localAppData = testWindowsPath("Users", "tester", "AppData", "Local");

    expect(launch.systemBrowserCandidates("win32", {
      ProgramFiles: programFiles,
      "ProgramFiles(x86)": programFilesX86,
      LOCALAPPDATA: localAppData,
    })).toEqual([
      path.win32.join(programFiles, ...chromeExe),
      path.win32.join(programFilesX86, ...chromeExe),
      path.win32.join(localAppData, ...chromeExe),
      path.win32.join(programFiles, ...edgeExe),
      path.win32.join(programFilesX86, ...edgeExe),
      path.win32.join(localAppData, ...edgeExe),
    ]);
  });

  it("skips Windows install roots that are missing or blank", () => {
    const programFiles = testWindowsPath("Program Files");

    expect(launch.systemBrowserCandidates("win32", { ProgramFiles: programFiles, "ProgramFiles(x86)": "   " })).toEqual([
      path.win32.join(programFiles, ...chromeExe),
      path.win32.join(programFiles, ...edgeExe),
    ]);
    expect(launch.systemBrowserCandidates("win32", {})).toEqual([]);
  });

  it("lists the system's Chrome, the user's Chrome and the system's Edge on macOS", () => {
    const home = testPosixPath("Users", "tester");
    const chromeApp = ["Google Chrome.app", "Contents", "MacOS", "Google Chrome"];
    const edgeApp = ["Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge"];

    expect(launch.systemBrowserCandidates("darwin", { PATH: testPosixPath("opt", "tools", "bin") }, home)).toEqual([
      path.posix.join(path.posix.sep, "Applications", ...chromeApp),
      path.posix.join(home, "Applications", ...chromeApp),
      path.posix.join(path.posix.sep, "Applications", ...edgeApp),
    ]);
  });

  describe("on Linux", () => {
    const packageInstalls = [
      testPosixPath("opt", "google", "chrome", "chrome"),
      testPosixPath("usr", "bin", "google-chrome-stable"),
      testPosixPath("usr", "bin", "google-chrome"),
      testPosixPath("opt", "microsoft", "msedge", "msedge"),
      testPosixPath("usr", "bin", "microsoft-edge-stable"),
    ];

    it("lists the package installs first, then every PATH directory", () => {
      const first = testPosixPath("home", "tester", ".local", "bin");
      const second = testPosixPath("opt", "tools", "bin");

      expect(launch.systemBrowserCandidates("linux", { PATH: ["", first, "", second, ""].join(path.posix.delimiter) })).toEqual([
        ...packageInstalls,
        path.posix.join(first, "google-chrome-stable"),
        path.posix.join(first, "google-chrome"),
        path.posix.join(first, "microsoft-edge-stable"),
        path.posix.join(second, "google-chrome-stable"),
        path.posix.join(second, "google-chrome"),
        path.posix.join(second, "microsoft-edge-stable"),
      ]);
    });

    it("lists only the package installs without a PATH", () => {
      expect(launch.systemBrowserCandidates("linux", {})).toEqual(packageInstalls);
      expect(launch.systemBrowserCandidates("linux", { PATH: "" })).toEqual(packageInstalls);
    });
  });
});

describe("resolveBrowserExecutable", () => {
  // Gives every platform candidates of its own, so the host this runs on decides nothing.
  const detectionEnv: NodeJS.ProcessEnv = {
    ProgramFiles: testWindowsPath("Program Files"),
    "ProgramFiles(x86)": testWindowsPath("Program Files (x86)"),
    LOCALAPPDATA: testWindowsPath("Users", "tester", "AppData", "Local"),
    PATH: [testPosixPath("home", "tester", ".local", "bin"), testPosixPath("opt", "tools", "bin")]
      .join(path.posix.delimiter),
  };

  function hostCandidates(): string[] {
    const candidates = launch.systemBrowserCandidates(os.platform(), detectionEnv);
    expect(candidates.length).toBeGreaterThanOrEqual(3);
    return candidates;
  }

  it("uses AGENT_BROWSER_EXECUTABLE_PATH when Settings has a blank path", async () => {
    const fromEnvironment = testPath("browsers", "from-env");
    isExecutableFile.mockResolvedValue(true);

    await expect(launch.resolveBrowserExecutable(
      { executablePath: "   " },
      { ...detectionEnv, AGENT_BROWSER_EXECUTABLE_PATH: ` ${fromEnvironment} ` },
    )).resolves.toStrictEqual({ path: fromEnvironment, source: "environment" });
    expect(isExecutableFile).not.toHaveBeenCalled();
  });

  it("uses the first installed system browser, in candidate order", async () => {
    const candidates = hostCandidates();
    const installed = new Set([candidates[1], candidates[2]]);
    isExecutableFile.mockImplementation(async (file) => installed.has(file));

    await expect(launch.resolveBrowserExecutable({}, detectionEnv))
      .resolves.toStrictEqual({ path: candidates[1], source: "system" });
    // Candidates after the first installed one play no part.
    expect(isExecutableFile.mock.calls).toEqual([[candidates[0]], [candidates[1]]]);
  });

  it("names agent-browser's newest download only when no system browser is installed", async () => {
    const downloaded = testPath("home", ".agent-browser", "browsers", "chrome-153.0.8010.52", "chrome");
    findDownloadedBrowser.mockResolvedValue(downloaded);

    await expect(launch.resolveBrowserExecutable({}, detectionEnv))
      .resolves.toStrictEqual({ path: downloaded, source: "downloaded" });

    launch.resetBrowserLaunchCachesForTests();
    findDownloadedBrowser.mockResolvedValue(undefined);
    await expect(launch.resolveBrowserExecutable({}, detectionEnv)).resolves.toStrictEqual({ source: "auto-detect" });
  });
});

describe("browserUserAgent", () => {
  const tail = "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36";

  it.each([
    ["edge", "win32", "Microsoft Edge 157.0.4341.46", `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${tail} Edg/157.0.0.0`],
    ["chrome", "darwin", "Google Chrome 157.0.7390.37", `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${tail}`],
    ["chrome-for-testing", "linux", "157.0.7390.37", `Mozilla/5.0 (X11; Linux x86_64) ${tail}`],
  ] as const)("is what a person's %s on %s sends, with only the major version", (kind, platformName, version, expected) => {
    expect(launch.browserUserAgent({ kind, version }, platformName)).toBe(expected);
  });

  it("is undefined when the version is unknown, rather than naming a wrong one", () => {
    expect(launch.browserUserAgent({ kind: "edge" }, "win32")).toBeUndefined();
    expect(launch.browserUserAgent({ kind: "unknown", version: "Vivaldi" }, "linux")).toBeUndefined();
  });
});

describe("buildBrowserEnv", () => {
  const target = {
    sessionName: "bridge-public-3",
    profileDir: testPath("browser-profiles", "public-3"),
  };

  it("builds an isolated headless launch environment using the target's settings", async () => {
    const executablePath = testPath("browsers", "chrome");
    const baseEnv = Object.freeze({
      KEEP_ME: "1",
      AGENT_BROWSER_HEADED: "1",
      AGENT_BROWSER_NAMESPACE: "someone-else",
      AGENT_BROWSER_SESSION: "default",
      AGENT_BROWSER_PROFILE: testPath("another-profile"),
      AGENT_BROWSER_EXECUTABLE_PATH: testPath("browsers", "from-env"),
      AGENT_BROWSER_IDLE_TIMEOUT_MS: "5000",
      AGENT_BROWSER_ARGS: "--no-sandbox,--lang=en-US",
    });
    const before = { ...baseEnv };
    const env = await launch.buildBrowserEnv({ ...target, headed: false, executablePath, idleTimeoutMs: 90_000 }, baseEnv);

    expect(env).toMatchObject({
      KEEP_ME: "1",
      AGENT_BROWSER_NAMESPACE: "copilot-bridge",
      AGENT_BROWSER_SESSION: "bridge-public-3",
      AGENT_BROWSER_PROFILE: target.profileDir,
      AGENT_BROWSER_EXECUTABLE_PATH: executablePath,
      AGENT_BROWSER_IDLE_TIMEOUT_MS: "90000",
      AGENT_BROWSER_ARGS: ["--no-sandbox", "--lang=en-US", ...DEFAULT_ARGS].join("\n"),
    });
    expect(env).not.toHaveProperty("AGENT_BROWSER_HEADED");
    expect(env).not.toBe(baseEnv);
    expect(baseEnv).toStrictEqual(before);
  });

  it("connects to a shared browser's tabs instead of starting a browser on the profile", async () => {
    const attachedTo = "ws://127.0.0.1:9333/devtools/browser/tabs";

    const env = await launch.buildBrowserEnv({ ...target, attachedTo }, { AGENT_BROWSER_PROFILE: testPath("another-profile") });

    expect(env).toMatchObject({ AGENT_BROWSER_SESSION: target.sessionName, AGENT_BROWSER_CDP: attachedTo });
    expect(env).not.toHaveProperty("AGENT_BROWSER_PROFILE");
  });

  it("inherits the executable and idle timeout when neither is set on the target", async () => {
    const fromEnvironment = testPath("browsers", "from-env");

    const env = await launch.buildBrowserEnv(target, {
      AGENT_BROWSER_EXECUTABLE_PATH: fromEnvironment,
      AGENT_BROWSER_IDLE_TIMEOUT_MS: "120000",
      AGENT_BROWSER_HEADED: "1",
    });

    expect(env.AGENT_BROWSER_IDLE_TIMEOUT_MS).toBe("120000");
    expect(env).not.toHaveProperty("AGENT_BROWSER_HEADED");
    expect(env.AGENT_BROWSER_EXECUTABLE_PATH).toBe(fromEnvironment);
  });

  it("sets the system browser when one is installed and nothing else names an executable", async () => {
    const baseEnv = {
      AGENT_BROWSER_IDLE_TIMEOUT_MS: "   ",
      ProgramFiles: testWindowsPath("Program Files"),
      PATH: testPosixPath("opt", "tools", "bin"),
    };
    const [firstCandidate] = launch.systemBrowserCandidates(os.platform(), baseEnv);
    isExecutableFile.mockImplementation(async (file) => file === firstCandidate);

    const env = await launch.buildBrowserEnv(target, baseEnv);

    expect(env).not.toHaveProperty("AGENT_BROWSER_IDLE_TIMEOUT_MS");
    expect(firstCandidate).toBeTruthy();
    expect(env.AGENT_BROWSER_EXECUTABLE_PATH).toBe(firstCandidate);
  });

  it("sends the running browser's own User-Agent without HeadlessChrome, and drops a stale inherited one", async () => {
    const executablePath = testPath("Microsoft", "Edge", "Application", "msedge.exe");
    readModifiedAt.mockResolvedValue(Date.now());
    readBrowserVersion.mockResolvedValue("157.0.4341.46");

    const env = await launch.buildBrowserEnv({ ...target, executablePath }, {});
    expect(env.AGENT_BROWSER_USER_AGENT).toBe(launch.browserUserAgent({ kind: "edge", version: "157.0.4341.46" }));
    expect(env.AGENT_BROWSER_USER_AGENT).not.toMatch(/Headless/);

    readBrowserVersion.mockResolvedValue(undefined);
    launch.resetBrowserLaunchCachesForTests();
    const unknown = await launch.buildBrowserEnv({ ...target, executablePath }, { AGENT_BROWSER_USER_AGENT: "  " });
    expect(unknown).not.toHaveProperty("AGENT_BROWSER_USER_AGENT");
  });

  it("keeps a User-Agent the deployment sets itself", async () => {
    readModifiedAt.mockResolvedValue(Date.now());
    readBrowserVersion.mockResolvedValue("157.0.4341.46");

    const env = await launch.buildBrowserEnv(
      { ...target, executablePath: testPath("Microsoft", "Edge", "Application", "msedge.exe") },
      { AGENT_BROWSER_USER_AGENT: " Custom/1.0 " },
    );

    expect(env.AGENT_BROWSER_USER_AGENT).toBe("Custom/1.0");
  });

});

describe("resolveBrowserLaunch", () => {
  const executablePath = testPath("browsers", "chrome");
  const HARDWARE = "--use-angle=vulkan";
  const NVIDIA = "ANGLE (NVIDIA, Vulkan 1.4.325 (NVIDIA Example 500 (0x00001234)), NVIDIA)";

  beforeEach(() => {
    readModifiedAt.mockResolvedValue(Date.now());
    readBrowserVersion.mockResolvedValue("Google Chrome 157.0.7390.37");
  });

  afterEach(() => {
    vi.doUnmock("node:os");
  });

  async function useHost(platformName: NodeJS.Platform): Promise<void> {
    vi.doMock("node:os", async (importOriginal) => ({
      ...(await importOriginal<typeof import("node:os")>()),
      platform: () => platformName,
    }));
    vi.resetModules();
    launch = await import("../browser-launch.js");
  }

  describe("identity", () => {
    const configured = "Configured/1.0";
    // The Bridge's own User-Agent for the browser above, whatever the host.
    const own = () => launch.browserUserAgent({ kind: "chrome", version: "157.0.7390.37" })!;

    it.each<[string, { headed?: boolean; config?: object; env?: NodeJS.ProcessEnv; version?: string }, { headed: boolean; sees: "own" | string; via: "browser" | "switch" | "override" }]>([
      ["a window from Settings", { headed: true, version: "0.39.2" }, { headed: true, sees: "own", via: "browser" }],
      ["a window from agent-browser's config", { config: { headed: true }, version: "0.38.2" }, { headed: true, sees: "own", via: "browser" }],
      ["a window that extensions need", { config: { extensions: ["/ext"] }, version: "0.38.2" }, { headed: true, sees: "own", via: "browser" }],
      ["no window after all", { config: { headed: true }, env: { AGENT_BROWSER_ARGS: "--headless=new" }, version: "0.40.0" }, { headed: false, sees: "own", via: "switch" }],
      ["no window", { version: "0.39.2" }, { headed: false, sees: "own", via: "switch" }],
      ["no window and arguments split at commas", { version: "0.39.1" }, { headed: false, sees: "own", via: "override" }],
      ["no window and an unknown agent-browser", {}, { headed: false, sees: "own", via: "override" }],
      ["the deployment's User-Agent", { headed: true, env: { AGENT_BROWSER_USER_AGENT: configured }, version: "0.40.0" }, { headed: true, sees: configured, via: "override" }],
      ["the config's User-Agent", { config: { userAgent: configured }, version: "0.40.0" }, { headed: false, sees: configured, via: "override" }],
      ["the deployment's own switch", { env: { AGENT_BROWSER_ARGS: `--user-agent=${configured}` }, version: "0.40.0" }, { headed: false, sees: configured, via: "switch" }],
    ])("with %s", async (_label, given, expected) => {
      mockConfigFiles({ [USER_CONFIG]: given.config });
      const target = { sessionName: "s", profileDir: testPath("profile"), executablePath, headed: given.headed };
      const env = given.env ?? {};

      const resolved = await launch.resolveBrowserLaunch(target, { env, readAgentBrowserVersion: async () => given.version });
      const commandEnv = await launch.buildBrowserEnv(target, env, resolved);

      const userAgent = expected.sees === "own" ? own() : expected.sees;
      expect(resolved).toMatchObject({ headed: expected.headed, userAgent });
      expect(commandEnv.AGENT_BROWSER_HEADED).toBe(expected.headed ? "true" : undefined);
      expect(commandEnv.AGENT_BROWSER_USER_AGENT).toBe(expected.via === "override" ? userAgent : undefined);
      expect(resolved.args.filter((arg) => arg.startsWith("--user-agent=")))
        .toEqual(expected.via === "switch" ? [`--user-agent=${userAgent}`] : []);
    });
  });

  describe("graphics card", () => {
    it.each([
      [NVIDIA, true],
      ["ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)", false],
      ["ANGLE (Mesa, Vulkan 1.4.318 (llvmpipe (LLVM 20.1.2 256 bits) (0x00000000)), llvmpipe)", false],
      ["none", false],
      [undefined, false],
    ])("on Linux, drawing with %s, uses the card: %s", async (renderer, used) => {
      await useHost("linux");
      readWebGlRenderer.mockResolvedValue(renderer);

      const { args } = await launch.resolveBrowserLaunch({ executablePath }, { env: { AGENT_BROWSER_ARGS: "--no-sandbox" } });

      expect(args.includes(HARDWARE)).toBe(used);
      expect(args.at(-1)).toBe(BLANK);
      // The probe runs with the browser's own switches, and opens no page but its own.
      expect(readWebGlRenderer.mock.calls).toEqual([[executablePath, ["--no-sandbox", HARDWARE, BLINK_DEFAULT, SWIFTSHADER]]]);
    });

    it.each<[string, NodeJS.Platform, string]>([
      ["Windows chooses the card itself", "win32", "--no-sandbox"],
      ["macOS chooses the card itself", "darwin", "--no-sandbox"],
      ["the deployment chose how to draw", "linux", "--use-angle=gl-egl"],
      ["the deployment turned the card off", "linux", "--disable-gpu"],
    ])("is left alone when %s", async (_label, platformName, args) => {
      await useHost(platformName);
      readWebGlRenderer.mockResolvedValue(NVIDIA);

      const resolved = await launch.resolveBrowserLaunch({ executablePath }, { env: { AGENT_BROWSER_ARGS: args } });

      expect(resolved.args).toEqual([args, ...DEFAULT_ARGS]);
      expect(readWebGlRenderer).not.toHaveBeenCalled();
    });

    it("is tested once while the server runs, and never for a caller that only closes a browser", async () => {
      await useHost("linux");
      readWebGlRenderer.mockResolvedValueOnce(NVIDIA);
      const resolve = async (probeGraphics?: boolean) =>
        (await launch.resolveBrowserLaunch({ executablePath }, { env: {}, probeGraphics })).args.includes(HARDWARE);

      expect(await resolve(false)).toBe(false);
      expect(readWebGlRenderer).not.toHaveBeenCalled();
      expect(await Promise.all([resolve(), resolve()])).toEqual([true, true]);
      expect(await resolve(false)).toBe(true);
      expect(readWebGlRenderer).toHaveBeenCalledTimes(1);
    });
  });

  it.each<[string, NodeJS.Platform, { headed?: boolean; env?: NodeJS.ProcessEnv; version?: string }, boolean]>([
    ["gets one on a Linux display", "linux", {}, true],
    ["keeps the deployment's", "linux", { env: { AGENT_BROWSER_ARGS: "--start-maximized" } }, false],
    ["is agent-browser's own small screen without a display", "linux", { env: { DISPLAY: "" } }, false],
    ["cannot be passed to a version that splits it at the comma", "linux", { version: "0.38.2" }, false],
    ["is the headless one without a window", "linux", { headed: false }, false],
    ["is the person's own elsewhere", "darwin", {}, false],
  ])("a window size: %s", async (_label, platformName, given, set) => {
    await useHost(platformName);

    const { args } = await launch.resolveBrowserLaunch(
      { executablePath, headed: given.headed ?? true },
      { env: { DISPLAY: ":1", ...given.env }, readAgentBrowserVersion: async () => given.version ?? "0.39.2" },
    );

    expect(args.includes("--window-size=1280,800")).toBe(set);
  });
});

describe("describeBrowserBuild", () => {
  const NOW = new Date("2026-03-10T12:00:00Z").getTime();
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  it("calls agent-browser's download Chrome for Testing even when its version names no build", async () => {
    readModifiedAt.mockResolvedValue(NOW);
    readBrowserVersion.mockResolvedValue("153.0.8010.52");

    await expect(launch.describeBrowserBuild({ path: neutralBinary("chrome"), source: "downloaded" }))
      .resolves.toMatchObject({ kind: "chrome-for-testing", version: "153.0.8010.52" });
  });

  it("tells only the kind (chromium) from the path of chromium-browser when the file cannot be read", async () => {
    const executablePath = testPosixPath("snap", "bin", "chromium-browser");
    readBrowserVersion.mockResolvedValue("Google Chrome for Testing 1.2.3.4");

    await expect(launch.describeBrowserBuild({ path: executablePath, source: "settings" }))
      .resolves.toStrictEqual({ kind: "chromium" });
    expect(readModifiedAt).toHaveBeenCalledWith(executablePath);
    expect(readBrowserVersion).not.toHaveBeenCalled();
  });

  it("recognises Chrome for Testing by its version even when it is installed as chrome", async () => {
    readModifiedAt.mockResolvedValue(NOW);
    readBrowserVersion.mockResolvedValue("Google Chrome for Testing 1.2.3.4");

    await expect(launch.describeBrowserBuild({ path: neutralBinary("chrome"), source: "environment" }))
      .resolves.toMatchObject({ kind: "chrome-for-testing", version: "Google Chrome for Testing 1.2.3.4" });
  });

  it("tells chrome from the path when the version is only a number, as on Windows", async () => {
    readModifiedAt.mockResolvedValue(NOW);
    readBrowserVersion.mockResolvedValue("154.0.8037.97");

    await expect(launch.describeBrowserBuild({
      path: path.win32.join(testWindowsPath("Program Files"), "Google", "Chrome", "Application", "chrome.exe"),
      source: "system",
    })).resolves.toStrictEqual({ kind: "chrome", version: "154.0.8037.97", installedDaysAgo: 0 });
  });

  it("leaves the version out when the browser does not report one", async () => {
    readModifiedAt.mockResolvedValue(NOW - 2 * DAY);

    await expect(launch.describeBrowserBuild({ path: neutralBinary("msedge"), source: "system" }))
      .resolves.toStrictEqual({ kind: "edge", installedDaysAgo: 2 });
  });

  it("never reports a negative age for a file dated in the future", async () => {
    readModifiedAt.mockResolvedValue(NOW + 3 * DAY);

    const build = await launch.describeBrowserBuild({ path: neutralBinary(), source: "system" });

    expect(build).toMatchObject({ kind: "unknown", installedDaysAgo: 0 });
  });

  it("reuses the version until the executable is replaced but calculates its age on every read", async () => {
    const executable = { path: neutralBinary(), source: "system" as const };
    readModifiedAt.mockResolvedValue(NOW - DAY);
    readBrowserVersion.mockResolvedValue("Chromium 1.2.3.4");

    const first = await launch.describeBrowserBuild(executable);
    vi.setSystemTime(NOW + 2 * DAY);
    const second = await launch.describeBrowserBuild(executable);

    expect(readBrowserVersion).toHaveBeenCalledTimes(1);
    expect(first).toStrictEqual({ kind: "chromium", version: "Chromium 1.2.3.4", installedDaysAgo: 1 });
    // The age is worked out on every call; only the version is remembered.
    expect(second).toStrictEqual({ kind: "chromium", version: "Chromium 1.2.3.4", installedDaysAgo: 3 });

    readModifiedAt.mockResolvedValue(Date.now() - HOUR);
    readBrowserVersion.mockResolvedValue("Chromium 1.2.3.5");
    await expect(launch.describeBrowserBuild(executable))
      .resolves.toStrictEqual({ kind: "chromium", version: "Chromium 1.2.3.5", installedDaysAgo: 0 });
    expect(readBrowserVersion).toHaveBeenCalledTimes(2);
  });

  it("asks each executable for its own version", async () => {
    const other = neutralBinary("first");
    const edge = path.win32.join(testWindowsPath("Program Files"), "Microsoft", "Edge", "Application", "msedge.exe");
    readModifiedAt.mockResolvedValue(NOW);
    readBrowserVersion.mockImplementation(async (file) => (file === other ? "Vivaldi 1.2.3.4" : "5.6.7.8"));

    const first = await launch.describeBrowserBuild({ path: other, source: "system" });
    const second = await launch.describeBrowserBuild({ path: edge, source: "system" });
    expect([first.version, second.version]).toEqual(["Vivaldi 1.2.3.4", "5.6.7.8"]);
    // Neither standard installation should trigger the automation-build warning.
    expect([first.kind, second.kind]).not.toContain("chromium");
    expect([first.kind, second.kind]).not.toContain("chrome-for-testing");
  });

});

describe("getBrowserLaunchConfig", () => {
  it("trims the configured paths", () => {
    const executablePath = testPath("browsers", "chrome");
    const masterProfileDirectory = testPath("profiles", "master");

    expect(launch.getBrowserLaunchConfig({
      browser: {
        executablePath: `  ${executablePath}\n`,
        masterProfileDirectory: `\t${masterProfileDirectory}  `,
        headed: true,
      },
    })).toStrictEqual({ executablePath, masterProfileDirectory, headed: true });
  });

  it("drops blank paths", () => {
    expect(launch.getBrowserLaunchConfig({ browser: { executablePath: "", masterProfileDirectory: "   " } }))
      .toStrictEqual({});
  });

  it("drops paths that are not strings", () => {
    const browser = { executablePath: 7, masterProfileDirectory: ["profiles"] } as unknown as { executablePath: string };

    expect(launch.getBrowserLaunchConfig({ browser })).toStrictEqual({});
  });

  it("is not headed when `headed` is the string \"true\"", () => {
    const browser = { headed: "true" } as unknown as { headed?: boolean };

    expect(launch.getBrowserLaunchConfig({ browser })).toStrictEqual({});
  });

  it.each<[string, Parameters<typeof launch.getBrowserLaunchConfig>[0]]>([
    ["no settings", undefined],
    ["a null browser section", { browser: null }],
  ])("is empty for %s", (_label, settings) => {
    expect(launch.getBrowserLaunchConfig(settings)).toStrictEqual({});
  });
});
