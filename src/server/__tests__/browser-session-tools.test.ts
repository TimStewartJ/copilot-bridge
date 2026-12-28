import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageSignals } from "../browser-page-check.js";
import { FAKE_CDP_URL } from "../../test-support/fake-shared-tabs.js";
import { testCopilotHome, testPath } from "./test-paths.js";

const COPILOT_HOME = testCopilotHome();

const execMock = vi.fn();
const execFileMock = vi.fn();
const cpMock = vi.fn();
const mkdirMock = vi.fn();
const readdirMock = vi.fn();
const readFileMock = vi.fn();
const renameMock = vi.fn();
const writeFileMock = vi.fn();
const rmMock = vi.fn();
const statMock = vi.fn();
const lstatSyncMock = vi.fn();
const readlinkSyncMock = vi.fn();
const readFileSyncMock = vi.fn();
const rmSyncMock = vi.fn();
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
  readFile: readFileMock,
  rename: renameMock,
  rm: rmMock,
  stat: statMock,
  writeFile: writeFileMock,
}));

vi.mock("node:fs", () => ({
  lstatSync: lstatSyncMock,
  readFileSync: readFileSyncMock,
  readlinkSync: readlinkSyncMock,
  rmSync: rmSyncMock,
  unlinkSync: unlinkSyncMock,
}));

/** What the page check reads from an ordinary page: plenty of text, links and a field. */
const ARTICLE_PAGE: PageSignals = {
  url: "https://example.com/",
  title: "Example Domain",
  status: 200,
  textLength: 9_400,
  text: "Example Domain This domain is for use in documentation examples without needing permission.",
  inputs: 1,
  links: 84,
  scripts: 6,
  captchaSolved: false,
  markers: [],
};

/** A page that is nothing but a check a person can pass. */
const CHALLENGE_PAGE: PageSignals = {
  url: "https://www.example.com/pricing",
  title: "Just a moment...",
  status: 403,
  textLength: 118,
  text: "www.example.com Verifying you are human. This may take a few seconds. Performance & security by Cloudflare",
  inputs: 0,
  links: 1,
  scripts: 2,
  captchaSolved: false,
  markers: ["cloudflare_challenge", "turnstile"],
};

/** An ordinary sign-up form with a CAPTCHA in front of its submit button. */
const CAPTCHA_PAGE: PageSignals = {
  url: "https://www.example.com/signup",
  title: "Create your account – Example",
  status: 200,
  textLength: 2_400,
  text: "Example Home Pricing Sign in Create your account Email Password I'm not a robot Create account",
  inputs: 3,
  links: 31,
  scripts: 9,
  captchaSolved: false,
  markers: ["recaptcha"],
};

type AgentBrowserReply =
  /** The command succeeded and printed this JSON result. */
  | { data: Record<string, unknown> }
  /** The command failed with this on stderr. */
  | { fail: string };

interface FakeAgentBrowser {
  /** What the page check reads. Tests change it to move the browser to another page. */
  page: PageSignals;
  calls: Array<{ command: string[]; session: string }>;
}

/** Fake agent-browser behind `execFile`: all succeeds on a plain page unless `respond` differs. */
function fakeAgentBrowser(
  respond: (command: string[]) => AgentBrowserReply | undefined = () => undefined,
): FakeAgentBrowser {
  const browser: FakeAgentBrowser = {
    page: ARTICLE_PAGE,
    calls: [],
  };
  const answer = (command: string[]): AgentBrowserReply => {
    const [name, argument] = command;
    if (name === "get" && argument === "url") return { data: { url: browser.page.url } };
    if (name === "get" && argument === "cdp-url") return { data: { cdpUrl: FAKE_CDP_URL } };
    if (name === "get" && argument === "title") return { data: { title: browser.page.title } };
    if (name === "open") return { data: { url: browser.page.url, title: browser.page.title } };
    if (name === "snapshot") return { data: { snapshot: `- heading "${browser.page.title}" [ref=e1]` } };
    if (name === "eval") return { data: { result: JSON.stringify(browser.page) } };
    return { data: {} };
  };
  execFileMock.mockImplementation((
    _file: string,
    args: string[],
    options: any,
    cb: (err: any, result?: { stdout: string; stderr: string }) => void,
  ) => {
    const session = options?.env?.AGENT_BROWSER_SESSION;
    if (typeof session !== "string") {
      // The process listing that a browser shutdown reads: no browser is running.
      cb(null, { stdout: "", stderr: "" });
      return {} as any;
    }
    const command = args.filter((arg) => arg !== "--json");
    browser.calls.push({ command, session });
    const reply = respond(command) ?? answer(command);
    if ("fail" in reply) {
      cb({ stderr: reply.fail });
    } else {
      cb(null, { stdout: JSON.stringify({ success: true, data: reply.data }), stderr: "" });
    }
    return {} as any;
  });
  return browser;
}

const contexts: any[] = [];
const invocation = { sessionId: "copilot-a" } as any;

function createBrowserToolContext() {
  const ctx = {
    copilotHome: COPILOT_HOME,
    settingsStore: { getSettings: () => ({}) },
  } as any;
  contexts.push(ctx);
  return ctx;
}

async function loadBrowserSessionTools(ctx = createBrowserToolContext()) {
  const mod = await import("../browser-session-tools.js");
  const { getBrowserRuntime } = await import("../browser-runtime.js");
  const definitions = mod.createBrowserSessionToolDefinitions(ctx);
  const tools = Object.fromEntries(definitions.map((tool: any) => [tool.name, tool]));
  return { tools, runtime: getBrowserRuntime(ctx) };
}

describe("browser session tools", () => {
  beforeEach(() => {
    vi.resetModules();
    execMock.mockReset();
    execFileMock.mockReset();
    cpMock.mockReset();
    mkdirMock.mockReset();
    readdirMock.mockReset();
    readFileMock.mockReset();
    renameMock.mockReset();
    writeFileMock.mockReset();
    rmMock.mockReset();
    statMock.mockReset();
    lstatSyncMock.mockReset();
    readlinkSyncMock.mockReset();
    readFileSyncMock.mockReset();
    rmSyncMock.mockReset();
    unlinkSyncMock.mockReset();
    killMock.mockReset();
    killMock.mockImplementation(((pid: number, signal?: number | NodeJS.Signals) => {
      if (signal === 0) return true as never;
      return true as never;
    }) as any);
    cpMock.mockResolvedValue(undefined);
    mkdirMock.mockResolvedValue(undefined);
    readdirMock.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    // No login is saved unless a test saves one.
    readFileMock.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
    renameMock.mockResolvedValue(undefined);
    writeFileMock.mockResolvedValue(undefined);
    rmMock.mockResolvedValue(undefined);
    statMock.mockResolvedValue({ mtimeMs: Date.now() });
    // Only a public profile exists on disk, so that removing one would be noticed.
    lstatSyncMock.mockImplementation((path: unknown) => {
      if (String(path).includes("browser-public")) return {};
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
    execMock.mockImplementation((_cmd: string, _options: any, cb: (err: any, result?: { stdout: string; stderr: string }) => void) => {
      cb(null, { stdout: "agent-browser\n", stderr: "" });
      return {} as any;
    });
  });

  afterEach(async () => {
    const { getBrowserRuntime, shutdownBrowserLive } = await import("../browser-runtime.js");
    for (const ctx of contexts.splice(0)) {
      await getBrowserRuntime(ctx).sessions.closeAll();
      shutdownBrowserLive(ctx);
    }
  });

  it("offers the session tools, with the handoff among them", async () => {
    const { tools } = await loadBrowserSessionTools();

    expect(tools.browser_session_start.inputSchema.required).toEqual(["context"]);
    expect(tools.browser_session_handoff.inputSchema.required).toEqual(["browserSessionId", "reason"]);
  });

  it.each([
    ["no context", {}, "context"],
    ["an unknown context", { context: "private" }, "context"],
    ["an authenticated session without a purpose", { context: "authenticated", purpose: "  " }, "purpose is required"],
  ])("refuses to start with %s", async (_name, args, message) => {
    const browser = fakeAgentBrowser();
    const { tools } = await loadBrowserSessionTools();

    const result = await tools.browser_session_start.handler(args, invocation) as any;

    expect(result.resultType).toBe("failure");
    expect(result.textResultForLlm).toContain(message);
    expect(browser.calls).toEqual([]);
  });

  it("persists continuity on the shared authenticated browser session", async () => {
    const browser = fakeAgentBrowser();
    const { tools, runtime } = await loadBrowserSessionTools();

    const started = await tools.browser_session_start.handler({
      context: "authenticated",
      purpose: "Continue an authenticated workflow",
    }, invocation) as any;
    const first = await tools.browser_session_exec.handler({
      browserSessionId: started.browserSessionId,
      commands: [
        { command: "open", args: ["https://example.com"] },
        { command: "wait", args: ["--load", "networkidle"] },
      ],
      capture: { title: true, url: true },
    }, invocation) as any;
    const second = await tools.browser_session_get_state.handler({
      browserSessionId: started.browserSessionId,
    }, invocation) as any;

    expect(started).toMatchObject({ context: "authenticated", sharedAuthenticated: true });
    expect(first.context).toBe("authenticated");
    expect(first.steps.map((step: any) => [step.command, step.ok])).toEqual([["open", true], ["wait", true]]);
    expect(first.finalState.title).toEqual({ ok: true, output: "Example Domain" });
    expect(second.state.title).toEqual({ ok: true, output: "Example Domain" });
    expect(second.state.url).toEqual({ ok: true, output: "https://example.com/" });
    const seenSessions = browser.calls.map((call) => call.session);
    expect(seenSessions.every((value) => !value.includes("copilot-bridge-public-"))).toBe(true);
    expect(new Set(seenSessions).size).toBe(1);
    expect(runtime.sessions.getSession(started.browserSessionId)?.publicSlot).toBeUndefined();
  });

  it("keeps public sessions alive across exec calls until closed, and their profile after that", async () => {
    const browser = fakeAgentBrowser();
    const { tools, runtime } = await loadBrowserSessionTools();
    const profileDir = testPath("browser-public", "slot-1");

    const started = await tools.browser_session_start.handler({ context: "public", purpose: "Read an article" }, invocation) as any;
    const record = runtime.sessions.getSession(started.browserSessionId);
    const startCalls = browser.calls.length;
    const refused = await tools.browser_session_exec.handler({
      browserSessionId: started.browserSessionId,
      commands: [{ command: "get", args: ["title"] }],
    }, { sessionId: "copilot-b" } as any);
    expect(refused).toMatchObject({
      resultType: "failure",
      textResultForLlm: "Browser session belongs to a different Copilot session",
    });
    expect(browser.calls).toHaveLength(startCalls);

    const first = await tools.browser_session_exec.handler({
      browserSessionId: started.browserSessionId,
      commands: [{ command: "open", args: ["https://example.com"] }],
    }, invocation) as any;
    const second = await tools.browser_session_get_state.handler({
      browserSessionId: started.browserSessionId,
      title: true,
      url: false,
    }, invocation) as any;
    const usedBeforeClose = browser.calls.length;
    const closed = await tools.browser_session_close.handler({
      browserSessionId: started.browserSessionId,
    }, invocation) as any;

    expect(started).toMatchObject({ context: "public", sharedAuthenticated: false });
    expect(record).toMatchObject({ context: "public", publicSlot: 1, ownerSessionId: invocation.sessionId, purpose: "Read an article" });
    expect(record?.browserTarget.profileDir).toBe(profileDir);
    expect(first.context).toBe("public");
    expect(first).not.toHaveProperty("blocked");
    expect(first).not.toHaveProperty("captcha");
    expect(second).not.toHaveProperty("blocked");
    expect(second).not.toHaveProperty("captcha");
    expect(second.state.title).toEqual({ ok: true, output: "Example Domain" });
    expect(second.state).not.toHaveProperty("url");
    // Every command, the page check included, ran in the session's own tabs.
    expect(new Set(browser.calls.slice(startCalls).map((call) => call.session))).toEqual(new Set([record?.browserTarget.sessionName]));
    expect(closed).toEqual({ success: true, browserSessionId: started.browserSessionId });
    expect(browser.calls.slice(usedBeforeClose).map((call) => call.command)).toEqual([["close"]]);
    expect(runtime.sessions.getSession(started.browserSessionId)).toBeUndefined();

    // The tabs are gone; the browser and what it stored stay for the next session.
    expect(rmSyncMock).not.toHaveBeenCalled();
    // What is removed with a session are the files a viewer picked for its pages.
    expect(rmMock).not.toHaveBeenCalledWith(expect.stringContaining("browser-public"), expect.anything());
    const next = await tools.browser_session_start.handler({ context: "public" }, invocation) as any;
    expect(runtime.sessions.getSession(next.browserSessionId)).toMatchObject({
      publicSlot: 1,
      browserTarget: { profileDir },
    });
    expect(browser.calls.filter(({ command }) => command[1] === "cdp-url")).toHaveLength(1);
  });

  describe("page check", () => {
    async function startPublicSession(browser: FakeAgentBrowser) {
      const loaded = await loadBrowserSessionTools();
      const started = await loaded.tools.browser_session_start.handler({ context: "public" }, invocation) as any;
      browser.calls.length = 0;
      return { ...loaded, browserSessionId: started.browserSessionId as string };
    }

    /** One page per result field; how pages are classified is tested in browser-page-check. */
    const blockingPages = [
      { name: "a human check", page: CHALLENGE_PAGE, field: "blocked", other: "captcha", kind: "challenge", by: "Cloudflare" },
      { name: "a CAPTCHA inside a usable page", page: CAPTCHA_PAGE, field: "captcha", other: "blocked", kind: "captcha", by: "reCAPTCHA" },
    ] as const;

    it.each(blockingPages)("reports $name beside the work, with what to do about it", async ({ page, field, other, kind, by }) => {
      const browser = fakeAgentBrowser();
      const { tools, browserSessionId } = await startPublicSession(browser);
      browser.page = page;

      const exec = await tools.browser_session_exec.handler({
        browserSessionId,
        commands: [{ command: "open", args: [page.url] }],
        capture: { title: true },
      }, invocation) as any;
      const state = await tools.browser_session_get_state.handler({ browserSessionId }, invocation) as any;

      for (const result of [exec, state]) {
        expect(result).not.toHaveProperty("resultType");
        expect(result).not.toHaveProperty(other);
        expect(result[field]).toEqual({ kind, by, guidance: expect.any(String) });
        // Something a person can pass is handed over in this session.
        expect(result[field].guidance).toContain("browser_session_handoff");
        expect(result[field].guidance).toContain(browserSessionId);
        expect(result[field].guidance).not.toContain("browser_session_start");
        if (kind === "captcha") {
          expect(result[field].guidance).toMatch(/(?:rest|other (?:parts|content)).*(?:can be used|usable|available)/i);
        }
      }
      // The work itself is reported as usual.
      expect(exec.steps).toHaveLength(1);
      expect(exec.finalState.title).toEqual({ ok: true, output: page.title });
      expect(state.state.url).toEqual({ ok: true, output: page.url });
    });

    it("reports the page as it is at the end of each call", async () => {
      const browser = fakeAgentBrowser();
      const { tools, browserSessionId } = await startPublicSession(browser);

      browser.page = CHALLENGE_PAGE;
      const blocked = await tools.browser_session_get_state.handler({ browserSessionId }, invocation) as any;
      browser.page = ARTICLE_PAGE;
      const passed = await tools.browser_session_get_state.handler({ browserSessionId }, invocation) as any;

      expect(blocked.blocked).toMatchObject({ kind: "challenge" });
      expect(blocked.blocked.guidance).toMatch(/human (?:check|verification)|verify.*human/i);
      expect(blocked.blocked.guidance).toMatch(/(?:repeat|retry)\w*[^.]*?(?:will not|won.t|cannot|does not)|(?:do not|don.t) (?:repeat|retry)/i);
      expect(blocked.blocked.guidance).toMatch(/(?:another|different) source/i);
      expect(passed).not.toHaveProperty("blocked");
    });

    // The model sees only `textResultForLlm` of a failed tool result, not other fields or the log.
    it.each(blockingPages)("tells the agent in the failure text about $name after a failed step", async ({ page, field, other, kind, by }) => {
      const browser = fakeAgentBrowser((command) => (command[0] === "click" ? { fail: "Element @e1 not found" } : undefined));
      const { tools, browserSessionId } = await startPublicSession(browser);
      browser.page = page;

      const result = await tools.browser_session_exec.handler({
        browserSessionId,
        commands: [
          { command: "open", args: [page.url] },
          { command: "click", args: ["@e1"] },
          { command: "get", args: ["text", "@e2"] },
        ],
        capture: { title: true },
      }, invocation) as any;

      // The steps stop at the failure.
      expect(result).toMatchObject({
        resultType: "failure",
        browserSessionId,
        context: "public",
        failedStep: { index: 1, command: "click", ok: false, output: "Element @e1 not found" },
      });
      expect(result.steps).toHaveLength(2);
      expect(result).not.toHaveProperty("finalState");
      expect(result).not.toHaveProperty(other);
      expect(result[field]).toMatchObject({ kind, by });
      // What failed, what agent-browser said about it, then what to do about the page.
      expect(result.textResultForLlm).toContain("Command 2 failed: click");
      expect(result.textResultForLlm).toContain("Element @e1 not found");
      expect(result.textResultForLlm).toContain(result[field].guidance);
      expect(result.textResultForLlm).toContain("browser_session_handoff");
      expect(result.textResultForLlm).toContain(browserSessionId);
    });

    it("does its work as usual when the page cannot be checked", async () => {
      const browser = fakeAgentBrowser((command) => {
        if (command[0] === "eval") return { fail: "Execution context was destroyed" };
        if (command[0] === "click") return { fail: "click failed" };
        return undefined;
      });
      const { tools, browserSessionId } = await startPublicSession(browser);
      // A check that could be read would report this page.
      browser.page = CHALLENGE_PAGE;

      const exec = await tools.browser_session_exec.handler({
        browserSessionId,
        commands: [{ command: "open", args: ["https://www.example.com/pricing"] }],
        capture: { url: true },
      }, invocation) as any;
      const state = await tools.browser_session_get_state.handler({ browserSessionId }, invocation) as any;
      const failed = await tools.browser_session_exec.handler({
        browserSessionId,
        commands: [{ command: "click", args: ["@e1"] }],
      }, invocation) as any;

      expect(exec).not.toHaveProperty("resultType");
      expect(exec.finalState.url).toEqual({ ok: true, output: "https://www.example.com/pricing" });
      expect(state).not.toHaveProperty("resultType");
      expect(state.state.title).toEqual({ ok: true, output: "Just a moment..." });
      expect(failed.resultType).toBe("failure");
      expect(failed.textResultForLlm).toContain("Command 1 failed: click");
      expect(failed.textResultForLlm).toContain("click failed");
      expect(failed.textResultForLlm).not.toMatch(/human check|captcha|browser_session_handoff/i);
      expect(failed.sessionLog).toContain(browserSessionId);
      expect(failed.sessionLog).toContain("click failed");
      for (const result of [exec, state, failed]) {
        expect(result).not.toHaveProperty("blocked");
        expect(result).not.toHaveProperty("captcha");
      }
    });
  });
  describe("browser_sign_in", () => {
    const SIGN_IN_URL = "https://accounts.example.com/login";
    const LOGIN_ID = `bridge-${createHash("sha1").update(COPILOT_HOME).digest("hex").slice(0, 8)}-0123456789abcdef`;
    const script = (command: string[]): string => (command[0] === "eval" && command[1] === "-b"
      ? Buffer.from(command[2], "base64").toString("utf-8")
      : "");
    const readsSignInPage = (command: string[]): boolean => script(command).startsWith("[location.href");
    const marksSignInForm = (command: string[]): boolean => script(command).includes("data-bridge-signin-user") && script(command).includes("setAttribute");
    const clearsSignInMarkers = (command: string[]): boolean => script(command).includes("data-bridge-signin-user") && script(command).includes("removeAttribute") && !script(command).includes("setAttribute");
    const authLogins = (browser: FakeAgentBrowser): string[][] => browser.calls.map((call) => call.command).filter((command) => command[0] === "auth");

    function saveLogin(): void {
      readFileMock.mockResolvedValue(JSON.stringify([
        { id: LOGIN_ID, origin: "https://accounts.example.com", username: "alex@example.com", savedAt: "2026-10-07T00:00:00.000Z" },
      ]));
    }

    /** A browser on the sign-in page, whose form is shown for the first `formReads` looks at it. */
    function browserOnSignInPage(formReads: number, respond: (command: string[]) => AgentBrowserReply | undefined = () => undefined) {
      let looks = 0;
      const browser = fakeAgentBrowser((command) => respond(command) ?? (readsSignInPage(command)
        ? { data: { result: JSON.stringify([SIGN_IN_URL, looks++ < formReads ? 1 : 0]) } }
        : marksSignInForm(command)
          ? { data: { result: "submit" } }
          : undefined));
      return browser;
    }

    async function startSession(tools: Record<string, any>): Promise<string> {
      const started = await tools.browser_session_start.handler({ context: "public" }, invocation) as any;
      return started.browserSessionId;
    }

    it("says there is no saved login, without touching the vault", async () => {
      const browser = browserOnSignInPage(1);
      const { tools } = await loadBrowserSessionTools();

      const result = await tools.browser_sign_in.handler({ browserSessionId: await startSession(tools) }, invocation) as any;

      expect(result).toMatchObject({ signIn: "no_saved_login", guidance: expect.stringContaining("browser_session_handoff") });
      expect(authLogins(browser)).toEqual([]);
    });

    it("says when the page shows no sign-in form", async () => {
      saveLogin();
      const browser = browserOnSignInPage(0);
      const { tools } = await loadBrowserSessionTools();

      const result = await tools.browser_sign_in.handler({ browserSessionId: await startSession(tools) }, invocation) as any;

      expect(result).toMatchObject({ signIn: "no_form", guidance: expect.stringContaining("accounts.example.com") });
      expect(authLogins(browser)).toEqual([]);
    });

    it("fills in the saved login on the page on show and reports the page that follows", async () => {
      saveLogin();
      const browser = browserOnSignInPage(1);
      const { tools } = await loadBrowserSessionTools();

      const result = await tools.browser_sign_in.handler({ browserSessionId: await startSession(tools) }, invocation) as any;

      expect(result).toMatchObject({ signIn: "submitted", username: "alex@example.com", state: { url: SIGN_IN_URL } });
      expect(authLogins(browser)).toEqual([[
        "auth", "login", LOGIN_ID, "--no-navigate",
        "--username-selector", expect.stringMatching(/^\[data-bridge-signin-user=b[0-9a-f]{16}\]$/),
        "--password-selector", expect.stringMatching(/^\[data-bridge-signin-pass=b[0-9a-f]{16}\]$/),
        "--submit-selector", expect.stringMatching(/^\[data-bridge-signin-submit=b[0-9a-f]{16}\]$/),
      ]]);
      expect(browser.calls.some((call) => clearsSignInMarkers(call.command) && !script(call.command).includes('e.value = ""'))).toBe(true);
      expect(JSON.stringify(result)).not.toContain(LOGIN_ID);
    });

    it("omits --submit-selector on no-form pages and fails closed without calling auth login when marking finds no form", async () => {
      saveLogin();
      const noFormBrowser = browserOnSignInPage(1, (command) => (marksSignInForm(command) ? { data: { result: "fields" } } : undefined));
      const { tools: noFormTools } = await loadBrowserSessionTools();

      const fieldsRes = await noFormTools.browser_sign_in.handler({ browserSessionId: await startSession(noFormTools) }, invocation) as any;

      expect(fieldsRes).toMatchObject({ signIn: "submitted" });
      expect(authLogins(noFormBrowser)).toEqual([[
        "auth", "login", LOGIN_ID, "--no-navigate",
        "--username-selector", expect.stringMatching(/^\[data-bridge-signin-user=b[0-9a-f]{16}\]$/),
        "--password-selector", expect.stringMatching(/^\[data-bridge-signin-pass=b[0-9a-f]{16}\]$/),
      ]]);
      expect(noFormBrowser.calls.some((call) => clearsSignInMarkers(call.command))).toBe(true);

      const missingBrowser = browserOnSignInPage(1, (command) => (marksSignInForm(command) ? { data: { result: null } } : undefined));
      const { tools: missingTools, runtime } = await loadBrowserSessionTools();

      const missingRes = await missingTools.browser_sign_in.handler({ browserSessionId: await startSession(missingTools) }, invocation) as any;

      expect(missingRes).toMatchObject({ signIn: "failed", detail: "No sign-in form found on the page" });
      expect(authLogins(missingBrowser)).toEqual([]);
      expect((await runtime.logins.list())[0].failedAt).toBeUndefined();
    });

    it("reports a login the site refused, empties the field, and does not try it a second time", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      try {
        saveLogin();
        const browser = browserOnSignInPage(Infinity);
        const { tools, runtime } = await loadBrowserSessionTools();
        const browserSessionId = await startSession(tools);

        const first = tools.browser_sign_in.handler({ browserSessionId }, invocation) as Promise<any>;
        // The tool looks at the page several times, moments apart, before it calls it refused.
        await vi.waitFor(async () => {
          await vi.advanceTimersByTimeAsync(2_000);
          expect(authLogins(browser)).toHaveLength(1);
          expect((await runtime.logins.list())[0].failedAt).toBeTruthy();
        });
        expect(await first).toMatchObject({ signIn: "rejected", guidance: expect.stringContaining("did not accept") });
        expect(browser.calls.some((call) => script(call.command).includes("password.value = ''"))).toBe(true);

        const second = await tools.browser_sign_in.handler({ browserSessionId }, invocation) as any;

        expect(second).toMatchObject({ signIn: "rejected", guidance: expect.stringContaining("when it was last used") });
        expect(authLogins(browser)).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("says to hand off when the login could not be filled in, and leaves no password in the page", async () => {
      saveLogin();
      const browser = browserOnSignInPage(1, (command) => (command[0] === "auth" ? { fail: "Timed out waiting for username field" } : undefined));
      const { tools } = await loadBrowserSessionTools();

      const result = await tools.browser_sign_in.handler({ browserSessionId: await startSession(tools) }, invocation) as any;

      expect(result).toMatchObject({ signIn: "failed", detail: "Timed out waiting for username field", guidance: expect.stringContaining("browser_session_handoff") });
      expect(browser.calls.some((call) => clearsSignInMarkers(call.command) && script(call.command).includes('e.value = ""'))).toBe(true);
      expect(browser.calls.some((call) => script(call.command).includes("password.value = ''"))).toBe(true);
    });

    it("reports a check the site put in front of the sign-in, and does not count it against the login", async () => {
      saveLogin();
      const browser = browserOnSignInPage(Infinity);
      const { tools, runtime } = await loadBrowserSessionTools();
      const browserSessionId = await startSession(tools);
      browser.page = { ...CAPTCHA_PAGE, url: SIGN_IN_URL };

      const result = await tools.browser_sign_in.handler({ browserSessionId }, invocation) as any;

      expect(result).toMatchObject({ signIn: "blocked", captcha: expect.anything(), guidance: expect.stringContaining("browser_session_handoff") });
      expect((await runtime.logins.list())[0].failedAt).toBeUndefined();
    });
  });
});
