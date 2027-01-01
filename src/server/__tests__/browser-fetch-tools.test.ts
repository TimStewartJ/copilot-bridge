import { join, sep } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FAKE_CDP_URL, FAKE_CDP_URL_OUTPUT } from "../../test-support/fake-shared-tabs.js";
import { testCopilotHome } from "./test-paths.js";

const COPILOT_HOME = testCopilotHome();
const PUBLIC_SLOT_1_PROFILE = join(COPILOT_HOME, "browser-public", "slot-1");

function createBrowserToolContext(settings = {}, telemetryStore?: { recordSpan: ReturnType<typeof vi.fn> }) {
  return {
    copilotHome: COPILOT_HOME,
    settingsStore: { getSettings: () => settings },
    ...(telemetryStore ? { telemetryStore } : {}),
  } as any;
}

const execMock = vi.fn();
const execFileMock = vi.fn();
const cpMock = vi.fn();
const mkdirMock = vi.fn();
const readdirMock = vi.fn();
const rmMock = vi.fn();
const statMock = vi.fn();
const readlinkSyncMock = vi.fn();
const readFileSyncMock = vi.fn();
const unlinkSyncMock = vi.fn();
const rmSyncMock = vi.fn();
const lstatSyncMock = vi.fn();
const killMock = vi.spyOn(process, "kill");

vi.mock("node:child_process", () => ({
  exec: execMock,
  execFile: execFileMock,
}));

vi.mock("node:fs/promises", () => ({
  cp: cpMock,
  mkdir: mkdirMock,
  readdir: readdirMock,
  rm: rmMock,
  stat: statMock,
}));

vi.mock("node:fs", () => ({
  readFileSync: readFileSyncMock,
  readlinkSync: readlinkSyncMock,
  unlinkSync: unlinkSyncMock,
  rmSync: rmSyncMock,
  lstatSync: lstatSyncMock,
}));

/** Directories that currently exist in the mocked filesystem. */
const directories = new Set<string>();

function removeDirectoryTree(target: string): void {
  for (const directory of directories) {
    if (directory === target || directory.startsWith(`${target}${sep}`)) directories.delete(directory);
  }
}

/** One agent-browser command as the Bridge issued it, without the trailing `--json`. */
interface BrowserCall {
  /** The command's name: "open", "eval", "snapshot", "close", "get url", "get title". */
  command: string;
  args: string[];
  session?: string;
  profile?: string;
  headed?: string;
  /** The DevTools address of the tabs it was run on, when they are in the shared browser. */
  tabs?: string;
}

/** What agent-browser prints for a command, or the text it fails with. */
type BrowserReply = string | { fails: string };

/** agent-browser's `--json` output for an `eval` whose script returned `result`. */
function evalOutput(result: unknown): string {
  return JSON.stringify({ success: true, data: { result }, error: null });
}

/** What the Bridge's look at a page returns; without overrides, an ordinary page. */
function look(page: { status?: number; text?: string } = {}): string {
  return evalOutput(JSON.stringify({ url: "https://shop.example.com/", title: "", status: 200, ...page }));
}

const REFUSED = { status: 403, text: "Checking your browser" };

/** Fakes the agent-browser binary and records calls; commands `reply` skips succeed. */
function mockAgentBrowser(
  reply: (call: BrowserCall, earlier: readonly BrowserCall[]) => BrowserReply | undefined = () => undefined,
): BrowserCall[] {
  const calls: BrowserCall[] = [];
  execFileMock.mockImplementation((_file: string, rawArgs: string[], options: any, cb: (err: any, result?: { stdout: string; stderr: string }) => void) => {
    // The Bridge also lists processes through execFile; every agent-browser command ends in --json.
    if (rawArgs.at(-1) !== "--json") {
      cb(null, { stdout: "ok", stderr: "" });
      return {} as any;
    }
    const args = rawArgs.slice(0, -1);
    const call: BrowserCall = {
      command: args[0] === "get" ? `get ${args[1]}` : args[0],
      args,
      session: options?.env?.AGENT_BROWSER_SESSION,
      profile: options?.env?.AGENT_BROWSER_PROFILE,
      headed: options?.env?.AGENT_BROWSER_HEADED,
      tabs: options?.env?.AGENT_BROWSER_CDP,
    };
    const answer = reply(call, calls) ?? defaultReply(call);
    calls.push(call);
    if (typeof answer === "string") cb(null, { stdout: answer, stderr: "" });
    else cb({ stderr: answer.fails });
    return {} as any;
  });
  return calls;
}

function defaultReply(call: BrowserCall): BrowserReply {
  if (call.command === "eval") return look();
  if (call.command === "get url") return "about:blank";
  if (call.command === "get cdp-url") return FAKE_CDP_URL_OUTPUT;
  if (call.command === "get title") return "";
  if (call.command === "open") return "opened";
  if (call.command === "snapshot") return "snapshot";
  if (call.command === "close") return "closed";
  return "ok";
}

/** Fakes the clock so that waiting for a refused or blank page takes no time. */
async function withoutWaits<T>(fetch: () => T | Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    let settled = false;
    const outcome = Promise.resolve(fetch()).finally(() => {
      settled = true;
    });
    outcome.catch(() => undefined);
    while (!settled) {
      await vi.advanceTimersToNextTimerAsync();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return await outcome;
  } finally {
    vi.useRealTimers();
  }
}

describe("browser_fetch tool", () => {
  beforeEach(() => {
    vi.resetModules();
    execMock.mockReset();
    execFileMock.mockReset();
    cpMock.mockReset();
    mkdirMock.mockReset();
    readdirMock.mockReset();
    rmMock.mockReset();
    statMock.mockReset();
    readlinkSyncMock.mockReset();
    readFileSyncMock.mockReset();
    unlinkSyncMock.mockReset();
    rmSyncMock.mockReset();
    lstatSyncMock.mockReset();
    killMock.mockReset();
    killMock.mockImplementation(((pid: number, signal?: number | NodeJS.Signals) => {
      if (signal === 0) return true as never;
      return true as never;
    }) as any);
    directories.clear();
    cpMock.mockResolvedValue(undefined);
    mkdirMock.mockImplementation(async (directory: string) => {
      directories.add(directory);
    });
    readdirMock.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    rmMock.mockImplementation(async (target: string) => removeDirectoryTree(target));
    rmSyncMock.mockImplementation((target: string) => removeDirectoryTree(target));
    lstatSyncMock.mockImplementation((target: string, options?: { throwIfNoEntry?: boolean }) => {
      if (directories.has(target)) return { isDirectory: () => true };
      if (options?.throwIfNoEntry === false) return undefined;
      throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${target}'`), { code: "ENOENT" });
    });
    statMock.mockResolvedValue({ mtimeMs: Date.now() });
    execMock.mockImplementation((_cmd: string, _options: any, cb: (err: any, result?: { stdout: string; stderr: string }) => void) => {
      cb(null, { stdout: "agent-browser\n", stderr: "" });
      return {} as any;
    });
  });

  async function loadBrowserFetch(settings = {}, telemetryStore?: { recordSpan: ReturnType<typeof vi.fn> }) {
    const mod = await import("../browser-fetch-tools.js");
    const tool = mod.createBrowserFetchTools(createBrowserToolContext(settings, telemetryStore)).find((entry) => entry.name === "browser_fetch")!;
    return { tool };
  }

  it("requires a reason for authenticated fetches", async () => {
    const { tool } = await loadBrowserFetch();

    const result = await tool.handler({
      url: "https://exampleorg.visualstudio.com/One/",
      context: "authenticated",
    }, {} as any);

    expect(result).toMatchObject({
      resultType: "failure",
      textResultForLlm: "reason is required for authenticated browser access",
    });
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("returns an install error when agent-browser is unavailable", async () => {
    execMock.mockImplementation((_cmd: string, _options: any, cb: (err: any) => void) => {
      cb(new Error("missing"));
      return {} as any;
    });
    const calls = mockAgentBrowser();
    const { tool } = await loadBrowserFetch();

    const result = await tool.handler({ url: "https://example.com/" }, {} as any) as any;

    expect(result.resultType).toBe("failure");
    expect(result.textResultForLlm).toContain("npm install -g agent-browser");
    expect(calls).toEqual([]);
  });

  it("fetches an authenticated page in the signed-in browser, headed when the setting says so", async () => {
    const calls = mockAgentBrowser((call) => {
      if (call.command === "get url") return "https://dev.azure.com/acme/_git/app";
      return call.command === "get title" ? "app - Repos" : undefined;
    });
    const { tool } = await loadBrowserFetch({ browser: { headed: true } });

    const result = await tool.handler({
      url: "https://dev.azure.com/acme/_git/app",
      context: "authenticated",
      reason: "Read the repository page",
    }, {} as any) as any;

    expect(result).toEqual({
      url: "https://dev.azure.com/acme/_git/app",
      title: "app - Repos",
      snapshot: "snapshot",
      context: "authenticated",
    });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.headed === "true")).toBe(true);
    expect(calls.every((call) => !call.session?.includes("copilot-bridge-public-"))).toBe(true);
    expect(calls.every((call) => call.profile === join(COPILOT_HOME, "browser-profile"))).toBe(true);
  });

  it.each([
    ["cannot be opened", "open", "net::ERR_NAME_NOT_RESOLVED", "Failed to open URL: net::ERR_NAME_NOT_RESOLVED"],
    ["cannot be captured", "snapshot", "snapshot failed", "Failed to capture page: snapshot failed"],
  ])("fails for a page that %s, in the public browser, and keeps its profile", async (_name, command, error, message) => {
    const calls = mockAgentBrowser((call) => (call.command === command ? { fails: error } : undefined));
    const { tool } = await loadBrowserFetch();

    const result = await tool.handler({ url: "https://nowhere.invalid/", selector: "#content" }, {} as any) as any;

    expect(result).toMatchObject({ resultType: "failure", textResultForLlm: message });
    // The session log, which the user can open, says what was asked for.
    expect(result.sessionLog).toContain("https://nowhere.invalid/");
    expect(result.sessionLog).toContain("#content");
    expect(calls.find((call) => call.command === "get cdp-url")).toMatchObject({ profile: PUBLIC_SLOT_1_PROFILE });
    expect(calls.find((call) => call.command === "open")).toMatchObject({ tabs: `${FAKE_CDP_URL}-tabs-1` });
    expect(calls.at(-1)).toMatchObject({ command: "close", tabs: `${FAKE_CDP_URL}-tabs-1` });
    expect(directories).toContain(PUBLIC_SLOT_1_PROFILE);
    expect(rmSyncMock).not.toHaveBeenCalled();
  });

  it("says so when the page that could not be opened is the site's refusal", async () => {
    // A refusal without a body fails the navigation; the browser still shows a page for it.
    mockAgentBrowser((call) => {
      if (call.command === "open") return { fails: "Navigation failed: net::ERR_HTTP_RESPONSE_CODE_FAILURE" };
      if (call.command === "eval") return look(REFUSED);
      return undefined;
    });
    const { tool } = await loadBrowserFetch();

    const result = await tool.handler({ url: "https://shop.example.com/" }, {} as any) as any;

    expect(result.resultType).toBe("failure");
    // The model reads only the text of a failure.
    expect(result.textResultForLlm).toContain("Failed to open URL");
    expect(result.textResultForLlm).toContain(result.blocked);
    expect(result.textResultForLlm).toContain(REFUSED.text);
  });

  it("closes its tabs after each fetch and uses the same public browser for the next", async () => {
    const calls = mockAgentBrowser((call) => {
      if (call.command === "get url") return "https://example.com/articles/42";
      return call.command === "get title" ? "Article 42" : undefined;
    });
    const { tool } = await loadBrowserFetch();

    const first = await tool.handler({ url: "https://example.com/first" }, {} as any);
    expect(first).toEqual({ url: "https://example.com/articles/42", title: "Article 42", snapshot: "snapshot", context: "public" });
    const firstFetchCalls = calls.length;
    await tool.handler({ url: "https://example.com/second" }, {} as any);

    const opens = calls.filter((call) => call.command === "open");
    expect(opens.map((call) => call.args[1])).toEqual(["https://example.com/first", "https://example.com/second"]);
    expect(opens.map((call) => call.tabs)).toEqual([`${FAKE_CDP_URL}-tabs-1`, `${FAKE_CDP_URL}-tabs-2`]);
    expect(calls[firstFetchCalls - 1]).toMatchObject({ command: "close", tabs: opens[0].tabs });
    expect(calls.at(-1)).toMatchObject({ command: "close", tabs: opens[1].tabs });
    // The browser was started once and never closed.
    expect(calls.filter((call) => call.command === "get cdp-url")).toHaveLength(1);
    expect(calls.slice(0, firstFetchCalls).filter((call) => call.command === "close" && !call.tabs)).toHaveLength(1);
    expect(calls.slice(firstFetchCalls).every((call) => call.tabs)).toBe(true);
    expect([...directories].filter((directory) => directory.includes("browser-public"))).toEqual([PUBLIC_SLOT_1_PROFILE]);
    expect(rmSyncMock).not.toHaveBeenCalled();
  });

  it("returns the requested address and no title when the browser cannot tell", async () => {
    let opened = false;
    mockAgentBrowser((call) => {
      if (call.command === "open") opened = true;
      if (call.command === "eval") return { fails: "Execution context was destroyed" };
      return opened && call.command.startsWith("get ") ? { fails: "No page" } : undefined;
    });
    const { tool } = await loadBrowserFetch();

    await expect(tool.handler({ url: "https://example.com/start" }, {} as any)).resolves.toEqual({
      url: "https://example.com/start",
      title: undefined,
      snapshot: "snapshot",
      context: "public",
    });
  });

  it("returns the text of a page that says next to nothing, which its snapshot leaves out", async () => {
    mockAgentBrowser((call) => (call.command === "eval" ? look({ text: "Automated agents may not use this site." }) : undefined));
    const { tool } = await loadBrowserFetch();

    await expect(tool.handler({ url: "https://shop.example.com/" }, {} as any)).resolves.toMatchObject({
      pageText: "Automated agents may not use this site.",
      snapshot: "snapshot",
    });
  });

  it("returns the page behind a refusal that passes by itself, and counts no block", async () => {
    const telemetryStore = { recordSpan: vi.fn() };
    let looks = 0;
    mockAgentBrowser((call) => (call.command === "eval" ? look(looks++ < 3 ? REFUSED : {}) : undefined));
    const { tool } = await loadBrowserFetch({}, telemetryStore);

    const result = await withoutWaits(() => tool.handler({ url: "https://shop.example.com/cart" }, {} as any)) as any;

    expect(result).toEqual({ url: "about:blank", title: "", snapshot: "snapshot", context: "public" });
    const recorded = telemetryStore.recordSpan.mock.calls.map(([span]: any[]) => span.name);
    expect(recorded).not.toContain("browser.page.blocked");
  });
});
