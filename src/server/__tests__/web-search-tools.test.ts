import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FAKE_CDP_URL, FAKE_CDP_URL_OUTPUT } from "../../test-support/fake-shared-tabs.js";
import { testCopilotHome } from "./test-paths.js";

const COPILOT_HOME = testCopilotHome();

function createBrowserToolContext(telemetryStore?: { recordSpan: ReturnType<typeof vi.fn> }) {
  return {
    copilotHome: COPILOT_HOME,
    settingsStore: { getSettings: () => ({}) },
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
}));

type Engine = "google" | "bing" | "duckduckgo";

/** One agent-browser command as the Bridge issued it, without the trailing `--json`. */
interface BrowserCall {
  /** The command's name: "open", "eval", "snapshot", "close", "get url", "get title". */
  command: string;
  args: string[];
  session?: string;
  /** The DevTools address of the tabs it was run on, when they are in the shared browser. */
  tabs?: string;
  /** The search engine whose page was open when the command ran. */
  engine?: Engine;
}

/** What agent-browser prints for a command, or the text it fails with. */
type BrowserReply = string | { fails: string };

/** What a search engine answers a query with, as far as the browser can tell. */
interface EnginePage {
  /** What a look at the page reads; an ordinary page reports no text. */
  look?: { status: number; text?: string };
  /** The snapshot of the results area. Recognisable results unless a test says otherwise. */
  snapshot?: BrowserReply;
}

const ALL_PROVIDERS_BLOCKED = "All browser web search providers refused this browser or are cooling down after they did. Do not retry browser_web_search";

const REFUSED = { look: { status: 429, text: "You have sent too many requests." } };

function resultsSnapshot(engine: string): string {
  return [
    `heading ${engine} Result`,
    `- link ${engine} Result`,
    "heading Another Result",
    "- link Another Result",
    "- link Third Result",
  ].join("\n");
}

/** A results area with too little in it to be search results. */
const NO_RESULTS_SNAPSHOT = "heading No results\n- link Search help";

/** agent-browser's `--json` output for an `eval` whose script returned `result`. */
function evalOutput(result: unknown): string {
  return JSON.stringify({ success: true, data: { result }, error: null });
}

function engineOf(url: string): Engine | undefined {
  const host = new URL(url).hostname;
  if (host.endsWith("google.com")) return "google";
  if (host.endsWith("bing.com")) return "bing";
  if (host.endsWith("duck.com")) return "duckduckgo";
  return undefined;
}

/** Fakes agent-browser over three engines; `pages` is read per command, so tests can change it. */
function mockSearchEngines(pages: Partial<Record<Engine, EnginePage>> = {}): BrowserCall[] {
  const calls: BrowserCall[] = [];
  let engine: Engine | undefined;
  execFileMock.mockImplementation((_file: string, rawArgs: string[], options: any, cb: (err: any, result?: { stdout: string; stderr: string }) => void) => {
    // The Bridge also lists processes through execFile; every agent-browser command ends in --json.
    if (rawArgs.at(-1) !== "--json") {
      cb(null, { stdout: "ok", stderr: "" });
      return {} as any;
    }
    const args = rawArgs.slice(0, -1);
    const command = args[0] === "get" ? `get ${args[1]}` : args[0];
    if (command === "open") engine = engineOf(args[1]);
    if (command === "close") engine = undefined;
    calls.push({ command, args, session: options?.env?.AGENT_BROWSER_SESSION, tabs: options?.env?.AGENT_BROWSER_CDP, engine });

    const page = (engine && pages[engine]) || {};
    let answer: BrowserReply = "ok";
    if (command === "open") answer = "opened";
    else if (command === "close") answer = "closed";
    else if (command === "get cdp-url") answer = FAKE_CDP_URL_OUTPUT;
    else if (command === "eval") answer = evalOutput(JSON.stringify({ url: "https://search.example.com/", title: "", ...(page.look ?? { status: 200 }) }));
    else if (command === "snapshot") answer = page.snapshot ?? resultsSnapshot(engine ?? "");

    if (typeof answer === "string") cb(null, { stdout: answer, stderr: "" });
    else cb({ stderr: answer.fails });
    return {} as any;
  });
  return calls;
}

/** Skips the wait for a refused page with a fake clock; a test's own fake clock is kept. */
async function withoutWaits<T>(search: () => T | Promise<T>): Promise<T> {
  const ownClock = vi.isFakeTimers();
  if (!ownClock) vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    let settled = false;
    const outcome = Promise.resolve(search()).finally(() => {
      settled = true;
    });
    outcome.catch(() => undefined);
    while (!settled) {
      await vi.advanceTimersToNextTimerAsync();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return await outcome;
  } finally {
    if (!ownClock) vi.useRealTimers();
  }
}

/** The engines whose results page was opened, in order. */
function openedEngines(calls: readonly BrowserCall[]): Array<Engine | undefined> {
  return calls.filter((call) => call.command === "open").map((call) => call.engine);
}

function spans(telemetryStore: { recordSpan: ReturnType<typeof vi.fn> }, name: string): any[] {
  return telemetryStore.recordSpan.mock.calls
    .map(([span]: any[]) => span)
    .filter((span: any) => span.name === name);
}

describe("browser_web_search tool", () => {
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
    killMock.mockReset();
    killMock.mockImplementation(((pid: number, signal?: number | NodeJS.Signals) => {
      if (signal === 0) return true as never;
      return true as never;
    }) as any);
    cpMock.mockResolvedValue(undefined);
    mkdirMock.mockResolvedValue(undefined);
    readdirMock.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    rmMock.mockResolvedValue(undefined);
    statMock.mockResolvedValue({ mtimeMs: Date.now() });
    execMock.mockImplementation((_cmd: string, _options: any, cb: (err: any, result?: { stdout: string; stderr: string }) => void) => {
      cb(null, { stdout: "agent-browser\n", stderr: "" });
      return {} as any;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function loadWebSearch(telemetryStore?: { recordSpan: ReturnType<typeof vi.fn> }) {
    const mod = await import("../web-search-tools.js");
    const tool = mod.createWebSearchTools(createBrowserToolContext(telemetryStore)).find((entry) => entry.name === "browser_web_search")!;
    return (query = "copilot bridge"): Promise<any> => withoutWaits(() => tool.handler({ query }, {} as any));
  }

  /** A provider's recorded failure codes. */
  function failureCodes(telemetryStore: { recordSpan: ReturnType<typeof vi.fn> }, engine: Engine): string[] {
    return spans(telemetryStore, `browser.tool.browser_web_search.${engine}.failed`)
      .map((span) => span.metadata.failureCode);
  }

  it("returns Google's results, from the public browser", async () => {
    const calls = mockSearchEngines();
    const search = await loadWebSearch();

    const result = await search();

    expect(result).toEqual({
      ok: true,
      source: "google",
      query: "copilot bridge",
      url: "https://www.google.com/search?q=copilot%20bridge",
      snapshot: resultsSnapshot("google"),
    });
    expect(openedEngines(calls)).toEqual(["google"]);
    expect(calls.find((call) => call.command === "get cdp-url")?.session).toContain("copilot-bridge-public-");
    expect(calls.find((call) => call.command === "open")?.tabs).toBe(`${FAKE_CDP_URL}-tabs-1`);
  });

  it.each([
    ["has no recognisable results", { snapshot: NO_RESULTS_SNAPSHOT }, "search.no_results"],
    ["cannot be captured", { snapshot: { fails: "snapshot failed" } }, "extraction.snapshot_failed"],
  ] as const)("falls through to the next provider, without a cooldown, when a results page %s", async (_name, page, failureCode) => {
    const telemetryStore = { recordSpan: vi.fn() };
    const calls = mockSearchEngines({ google: page });
    const search = await loadWebSearch(telemetryStore);

    const result = await search();

    expect(result).toMatchObject({ source: "bing", url: "https://www.bing.com/search?q=copilot%20bridge" });
    expect(result.snapshot).toContain("heading bing Result");
    expect(openedEngines(calls)).toEqual(["google", "bing"]);
    expect(failureCodes(telemetryStore, "google")).toEqual([failureCode]);

    // Nothing cools down: the next search asks Google again.
    calls.length = 0;
    await search();
    expect(openedEngines(calls)).toEqual(["google", "bing"]);
  });

  describe("a provider that refuses the browser", () => {
    it("is skipped for the next one, now and until its 15 minutes are over", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const telemetryStore = { recordSpan: vi.fn() };
      const pages: Partial<Record<Engine, EnginePage>> = { google: REFUSED };
      const calls = mockSearchEngines(pages);
      const search = await loadWebSearch(telemetryStore);

      await expect(search()).resolves.toMatchObject({ source: "bing", url: "https://www.bing.com/search?q=copilot%20bridge" });
      expect(openedEngines(calls)).toEqual(["google", "bing"]);
      expect(failureCodes(telemetryStore, "google")).toEqual(["search.refused"]);
      expect(spans(telemetryStore, "browser.page.blocked")).toHaveLength(1);
      const refusedAt = Date.now();

      // Google would answer again, but it is not asked while it cools down.
      delete pages.google;
      calls.length = 0;
      vi.setSystemTime(refusedAt + 14 * 60_000);
      await expect(search()).resolves.toMatchObject({ source: "bing" });
      expect(openedEngines(calls)).toEqual(["bing"]);

      calls.length = 0;
      vi.setSystemTime(refusedAt + 15 * 60_000);
      await expect(search()).resolves.toMatchObject({ source: "google" });
      expect(openedEngines(calls)).toEqual(["google"]);
    });

    it("is used when the refusal passes by itself", async () => {
      let looks = 0;
      const calls = mockSearchEngines({
        google: {
          get look() {
            return looks++ < 3 ? REFUSED.look : { status: 200 };
          },
        },
      });
      const search = await loadWebSearch();

      await expect(search()).resolves.toMatchObject({ source: "google", snapshot: resultsSnapshot("google") });
      await search();
      expect(openedEngines(calls)).toEqual(["google", "google"]);
    });

    it("says so when every provider did, and opens none while they cool down", async () => {
      const calls = mockSearchEngines({ google: REFUSED, bing: REFUSED, duckduckgo: REFUSED });
      const search = await loadWebSearch();

      const result = await search();

      expect(result.resultType).toBe("failure");
      expect(result.textResultForLlm).toContain(ALL_PROVIDERS_BLOCKED);
      expect(openedEngines(calls)).toEqual(["google", "bing", "duckduckgo"]);

      calls.length = 0;
      const nextResult = await search("something else");

      expect(nextResult.resultType).toBe("failure");
      expect(nextResult.textResultForLlm).toContain(ALL_PROVIDERS_BLOCKED);
      expect(openedEngines(calls)).toEqual([]);
      for (const label of ["Google", "Bing", "DuckDuckGo"]) {
        expect(nextResult.sessionLog).toContain(`${label} is cooling down`);
      }
    });

    it("tells the agent that no provider returned results when only some refused", async () => {
      const calls = mockSearchEngines({ google: REFUSED, bing: { snapshot: NO_RESULTS_SNAPSHOT }, duckduckgo: REFUSED });
      const search = await loadWebSearch();

      const result = await search();

      expect(result.resultType).toBe("failure");
      expect(result.textResultForLlm).toMatch(/failed to return usable results/i);
      expect(openedEngines(calls)).toEqual(["google", "bing", "duckduckgo"]);
      for (const provider of ["Google", "Bing", "DuckDuckGo"]) expect(result.sessionLog).toContain(provider);
    });
  });
});
