// The one way browser tools open a page and report what it turned out to be.

import { ab, safeRecordBrowserSpan, type BrowserCommandOptions, type BrowserCommandResult } from "./agent-browser.js";
import { joinFailureSections } from "./tool-results.js";

interface PageLook {
  url: string;
  title: string;
  /** HTTP status of the document, 0 when the browser does not report one. */
  status: number;
  /** All the text the page shows, only when that is next to nothing. */
  text?: string;
  /** Titles of the frames in view that the page marks as decoration. */
  frames?: string[];
}

/** A shop's page around a human check still says 1,300 characters; real pages say more. */
const NEARLY_EMPTY_LENGTH = 1_500;
const LOOK_EVERY_MS = 1_000;
/** Checks that run by themselves pass within seconds and replace the page. */
const REFUSED_WAIT_MS = 20_000;
/** Many sites finish loading before their script shows anything. */
const BLANK_WAIT_MS = 5_000;

/** Base64 survives every shell the command may pass through. */
const evalCommand = (script: string) => ["eval", "-b", Buffer.from(script, "utf-8").toString("base64")] as const;

const LOOK = evalCommand(`(() => {
  const text = ((document.body && document.body.innerText) || "").replace(/\\s+/g, " ").trim();
  const inView = (frame) => {
    const { left, right } = frame.getBoundingClientRect();
    return left >= 0 && right <= innerWidth && frame.checkVisibility({ visibilityProperty: true });
  };
  const frames = [...document.querySelectorAll("iframe[role=presentation][title]")].filter(inView).map((frame) => frame.title);
  const navigation = performance.getEntriesByType("navigation")[0];
  return JSON.stringify({
    url: location.href,
    title: document.title,
    status: (navigation && navigation.responseStatus) || 0,
    text: text.length < ${NEARLY_EMPTY_LENGTH} ? text : undefined,
    frames: frames.length ? frames : undefined,
  });
})()`);

const UNTIL_STILL = evalCommand(`new Promise((resolve) => {
  let quiet;
  const done = () => { observer.disconnect(); resolve(); };
  const changed = () => { clearTimeout(quiet); quiet = setTimeout(done, 700); };
  const observer = new MutationObserver(changed);
  observer.observe(document, { childList: true, subtree: true, characterData: true });
  changed();
  setTimeout(done, 5000);
})`);

/** Undefined when the page cannot be read, as while another one replaces it. */
async function look(options: BrowserCommandOptions): Promise<PageLook | undefined> {
  const result = await ab(LOOK, 10_000, { ...options, skipRecovery: true });
  if (!result.ok) return undefined;
  try {
    const page = JSON.parse(result.output) as Partial<PageLook> | null;
    return typeof page?.url === "string" && typeof page.status === "number" ? page as PageLook : undefined;
  } catch {
    return undefined;
  }
}

function isRefused(page: PageLook | undefined): page is PageLook & { text: string } {
  return page?.text !== undefined && (page.status === 403 || page.status === 429);
}

/** Opens a page and waits for a refused or blank one to become real; still refused is a failure. */
export async function openPage(
  url: string,
  timeoutMs: number | undefined,
  options: BrowserCommandOptions,
): Promise<BrowserCommandResult & { refused?: boolean }> {
  let waitMs = BLANK_WAIT_MS;
  let opened = await ab(["open", url], timeoutMs, options);
  let page = opened.ok ? await look(options) : undefined;
  const openedAt = Date.now();
  while (page && (isRefused(page) || page.text === "")) {
    if (isRefused(page)) waitMs = REFUSED_WAIT_MS;
    if (Date.now() - openedAt >= waitMs) break;
    await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
    await ab(["wait", "--load", "load"], 5_000, { ...options, skipRecovery: true });
    page = await look(options) ?? page;
    // What `open` printed names the page that was there before.
    opened = { ok: true, output: `${page.title}\n${page.url}` };
  }
  return isRefused(page)
    ? { ok: false, refused: true, output: `Still refused after ${REFUSED_WAIT_MS / 1000} seconds (HTTP ${page.status}).` }
    : opened;
}

/** Waits for the page to stop changing, for a tool that reads it once and cannot come back. */
export async function waitUntilStill(options: BrowserCommandOptions): Promise<void> {
  const wait = () => ab(UNTIL_STILL, 10_000, { ...options, skipRecovery: true });
  // A page that navigates meanwhile takes the wait with it.
  if (!(await wait()).ok) await wait();
}

/** What a tool's result says about the page on show; nothing for an ordinary page. */
export interface PageReport {
  /** The site refused the page: what the agent can do about it. */
  blocked?: string;
  /** All the text of a nearly empty page, for the agent to judge. */
  pageText?: string;
  /** Shows frames, which the text leaves out; not in a browser session, where it renumbers refs. */
  snapshot?: string;
  /** Titles of frames a snapshot leaves out, such as a CAPTCHA inside an ordinary page. */
  frames?: string[];
}

/** Looks at the page once. Without browserSessionId the browser is gone once the agent reads it. */
export async function reportPage(options: BrowserCommandOptions, browserSessionId?: string): Promise<PageReport> {
  const page = await look(options);
  const report: PageReport = page?.frames ? { frames: page.frames } : {};
  if (page?.text === undefined) return report;
  report.pageText = page.text;
  if (!browserSessionId) {
    const snapshot = await ab(["snapshot", "-i"], undefined, options);
    if (snapshot.ok) report.snapshot = snapshot.output.slice(0, NEARLY_EMPTY_LENGTH);
  }
  if (isRefused(page)) {
    safeRecordBrowserSpan(options.telemetryStore, "browser.page.blocked", 0, {
      browserOpId: options.browserOpId,
      toolName: options.toolName,
      browserSession: options.browserTarget?.sessionName,
      urlHost: new URL(page.url).host,
      status: page.status,
    });
    const handoff = browserSessionId
      ? `call browser_session_handoff with browserSessionId ${browserSessionId}`
      : "open it in a browser session (browser_session_start, then browser_session_exec) and call browser_session_handoff";
    report.blocked = `The site refused this page (HTTP ${page.status}). Repeating the same call will not help. If the page asks for `
      + `a person or a sign-in, ${handoff} so the user can do it in the live browser. Otherwise use another source and say that `
      + "this site refused access.";
  }
  return report;
}

/** A report as text: a failed tool call reaches the agent as its text alone. */
export function pageReportText({ blocked, pageText, snapshot, frames }: PageReport): string | undefined {
  return joinFailureSections(
    blocked,
    pageText === undefined ? undefined : `All the text on the page: ${pageText || "(none)"}`,
    snapshot && `Snapshot of the page:\n${snapshot}`,
    frames && `Frames that a snapshot leaves out: ${frames.join(", ")}`,
  );
}
