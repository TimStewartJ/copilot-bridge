import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ab } from "../agent-browser.js";
import type { TelemetryStore } from "../telemetry-store.js";

const abMock = vi.hoisted(() => vi.fn<typeof ab>());

// Only the command runner is replaced; the span goes through the real telemetry path.
vi.mock("../agent-browser.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-browser.js")>()),
  ab: abMock,
}));

const { openPage, pageReportText, reportPage } = await import("../browser-page-check.js");

const URL_OPENED = "https://shop.example.com/cart?customer=private";
const recordSpan = vi.fn();
const options = { toolName: "browser_exec", telemetryStore: { recordSpan } as unknown as TelemetryStore };

/** A page as the browser holds it; the look script runs on it. */
interface FakePage {
  status: number;
  title?: string;
  text: string;
  /** The frames the page marks as decoration. */
  frames?: Array<{ title: string; left: number; right: number; visible: boolean }>;
}
const REFUSED: FakePage = { status: 403, text: "Checking  your\n browser" };
const BLANK: FakePage = { status: 200, text: " \n " };
const ORDINARY: FakePage = { status: 200, title: "Your cart", text: "An ordinary paragraph. ".repeat(100) };
const UNREADABLE = "unreadable";

function runLook(encoded: string, { status, title = "", text, frames = [] }: FakePage): string {
  const run = new Function("document", "location", "performance", "innerWidth", `return ${Buffer.from(encoded, "base64").toString("utf-8")};`);
  return run(
    {
      title,
      body: { innerText: text },
      querySelectorAll: () => frames.map((frame) => ({
        title: frame.title,
        getBoundingClientRect: () => frame,
        checkVisibility: () => frame.visible,
      })),
    },
    { href: URL_OPENED },
    { getEntriesByType: () => [{ responseStatus: status }] },
    1_280,
  ) as string;
}

/** A browser whose page depends on how long ago it was opened. */
function browserShowing(pageAt: (elapsedMs: number) => FakePage | typeof UNREADABLE, open = { ok: true, output: "opened" }): void {
  const openedAt = Date.now();
  abMock.mockImplementation(async (command) => {
    if (command[0] === "open") return open;
    if (command[0] === "snapshot") return { ok: true, output: '- Iframe "Human verification"' };
    if (command[0] !== "eval") return { ok: true, output: "" };
    const page = pageAt(Date.now() - openedAt);
    return page === UNREADABLE ? { ok: false, output: "Execution context was destroyed" } : { ok: true, output: runLook(command[2], page) };
  });
}

beforeEach(() => {
  abMock.mockReset();
  recordSpan.mockReset();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("openPage", () => {
  async function open(): Promise<{ ok: boolean; output: string; tookMs: number }> {
    const startedAt = Date.now();
    let tookMs = 0;
    const opening = openPage(URL_OPENED, undefined, options).then((result) => {
      tookMs = Date.now() - startedAt;
      return result;
    });
    await vi.advanceTimersByTimeAsync(60_000);
    return { ...(await opening), tookMs };
  }

  it.each([
    ["an ordinary page", ORDINARY],
    ["a short page", { status: 200, text: "Continue" }],
    ["a page that says a lot, whatever its status", { ...ORDINARY, status: 403 }],
    ["a page that cannot be read", UNREADABLE],
  ] as const)("uses %s at once", async (_name, page) => {
    browserShowing(() => page);
    expect(await open()).toEqual({ ok: true, output: "opened", tookMs: 0 });
  });

  it("carries on as soon as a refused page became a real one, past the moments it shows nothing", async () => {
    browserShowing((elapsed) => {
      if (elapsed < 6_500) return REFUSED;
      if (elapsed < 7_500) return UNREADABLE;
      return elapsed < 8_500 ? BLANK : ORDINARY;
    });
    // What `open` printed was the page that is gone.
    expect(await open()).toEqual({ ok: true, output: `Your cart\n${URL_OPENED}`, tookMs: 9_000 });
  });

  it.each([403, 429])("fails when the page is still refused with HTTP %i after 20 seconds", async (status) => {
    browserShowing(() => ({ ...REFUSED, status }));
    expect(await open()).toEqual({ ok: false, refused: true, output: expect.stringContaining(`HTTP ${status}`), tookMs: 20_000 });
  });

  it("waits as long for a refusal that shows after a blank start", async () => {
    browserShowing((elapsed) => (elapsed < 3_500 ? BLANK : elapsed < 10_500 ? REFUSED : ORDINARY));
    expect(await open()).toMatchObject({ ok: true, tookMs: 11_000 });
  });

  it("gives a page without any text 5 seconds to show some, then uses it as it is", async () => {
    browserShowing((elapsed) => (elapsed < 2_500 ? BLANK : ORDINARY));
    expect(await open()).toMatchObject({ ok: true, tookMs: 3_000 });

    browserShowing(() => BLANK);
    expect(await open()).toMatchObject({ ok: true, tookMs: 5_000 });
  });

  it("reports a page that could not be opened at once", async () => {
    const failure = { ok: false, output: "net::ERR_NAME_NOT_RESOLVED" };
    browserShowing(() => REFUSED, failure);
    expect(await open()).toEqual({ ...failure, tookMs: 0 });
  });
});

describe("reportPage", () => {
  it("says nothing about an ordinary or unreadable page", async () => {
    for (const page of [ORDINARY, UNREADABLE] as const) {
      browserShowing(() => page);
      await expect(reportPage(options)).resolves.toEqual({});
    }
    expect(recordSpan).not.toHaveBeenCalled();
  });

  it("names the frames in view that a snapshot leaves out, on an ordinary page too", async () => {
    browserShowing(() => ({
      ...ORDINARY,
      frames: [
        { title: "Checkbox", left: 30, right: 340, visible: true },
        // A badge that hangs off the edge asks nothing of anyone.
        { title: "Badge", left: 1_210, right: 1_466, visible: true },
        { title: "Not shown yet", left: 1, right: 301, visible: false },
      ],
    }));

    const report = await reportPage(options);

    expect(report).toEqual({ frames: ["Checkbox"] });
    expect(pageReportText(report)).toContain("Checkbox");
  });

  it("returns the whole text of a nearly empty page without judging it", async () => {
    browserShowing(() => ({ status: 200, text: "Automated agents\n  may not use this site.  Continue" }));

    const report = await reportPage(options);

    expect(report).toEqual({
      pageText: "Automated agents may not use this site. Continue",
      snapshot: '- Iframe "Human verification"',
    });
    expect(pageReportText(report)).toContain("Automated agents may not use this site. Continue");
    expect(recordSpan).not.toHaveBeenCalled();
  });

  it("does not take a snapshot in a browser session, whose element refs it would renumber", async () => {
    browserShowing(() => ({ status: 200, text: "Continue" }));

    await expect(reportPage(options, "bs-42")).resolves.toEqual({ pageText: "Continue" });
    expect(abMock.mock.calls.map(([command]) => command[0])).toEqual(["eval"]);
  });

  it("says what to do about a refused page, and counts it by host without its address or text", async () => {
    browserShowing(() => REFUSED);

    const inSession = await reportPage(options, "bs-42");
    const oneShot = await reportPage(options);

    expect(inSession.blocked).toContain("browser_session_handoff with browserSessionId bs-42");
    expect(oneShot.blocked).toContain("browser_session_start");
    expect(oneShot).toMatchObject({ pageText: "Checking your browser", snapshot: '- Iframe "Human verification"' });
    expect(recordSpan).toHaveBeenCalledTimes(2);
    const [span] = recordSpan.mock.calls[0];
    expect(span).toMatchObject({ name: "browser.page.blocked", metadata: { urlHost: "shop.example.com", status: 403 } });
    expect(JSON.stringify(span)).not.toMatch(/private|Checking/);
  });
});
