import { afterEach, describe, expect, it, vi } from "vitest";

import { FAKE_CDP_URL, fakeSharedTabs } from "../../test-support/fake-shared-tabs.js";
import type { BrowserTarget } from "../agent-browser.js";
import { BrowserBroker, type BrowserBrokerOptions } from "../browser-broker.js";
import { makeTestDir } from "./helpers.js";

type RunCommand = NonNullable<BrowserBrokerOptions["runCommand"]>;

const OP = { toolName: "test", browserOpId: "op" };
const QUIET = { ...OP, skipReadiness: true };
const IDLE_CLOSE_MS = 60_000;

/** A broker over fake browsers, with what it started and closed. */
function createBroker(options: Partial<BrowserBrokerOptions> = {}) {
  const tabs = fakeSharedTabs();
  const shutdowns: BrowserTarget[] = [];
  const runCommand = vi.fn<RunCommand>(async () => ({ ok: true, output: "", data: { cdpUrl: FAKE_CDP_URL } }));
  const broker = new BrowserBroker({
    copilotHome: makeTestDir("browser-shared-public"),
    runCommand,
    openSharedTabs: tabs.openSharedTabs,
    publicIdleCloseMs: IDLE_CLOSE_MS,
    shutdownTarget: async (target) => {
      shutdowns.push(target);
      return { ok: true, closeOk: true, terminatedPids: [], killedPids: [], remainingPids: [], clearedRuntimeFiles: 0 };
    },
    ...options,
  });
  return {
    broker,
    tabs,
    runCommand,
    /** How often the browser itself was closed, or checked for before its first start. */
    browserShutdowns: () => shutdowns.filter((target) => !target.attachedTo).length,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the public browser agents share", () => {
  it("starts once for leases requested together, and outlives any one of them", async () => {
    const { broker, tabs, browserShutdowns } = createBroker();

    const [first, second, third] = await Promise.all([1, 2, 3].map(() => broker.createSessionTarget("public")));

    expect(tabs.browsers).toHaveLength(1);
    expect(new Set([first, second, third].map((lease) => lease.browserTarget.attachedTo)).size).toBe(3);
    const checkedBeforeStart = browserShutdowns();
    await broker.disposeSessionTarget(first, OP);
    expect(tabs.browsers[0].groups.map((group) => group.closed)).toEqual([true, false, false]);
    expect(browserShutdowns()).toBe(checkedBeforeStart);
    await expect(broker.withTarget(second, QUIET, async () => "ran")).resolves.toBe("ran");
  });

  it("closes once nobody has used it for a while, and not while anyone does", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { broker, tabs } = createBroker();
    const first = await broker.createSessionTarget("public");
    const second = await broker.createSessionTarget("public");

    await broker.disposeSessionTarget(first, OP);
    await vi.advanceTimersByTimeAsync(2 * IDLE_CLOSE_MS);
    expect(tabs.browsers[0].closed).toBe(false);

    // A lease taken shortly before the time is up starts the wait anew.
    await broker.disposeSessionTarget(second, OP);
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS - 1);
    const third = await broker.createSessionTarget("public");
    await vi.advanceTimersByTimeAsync(2 * IDLE_CLOSE_MS);
    expect(tabs.browsers[0].closed).toBe(false);

    await broker.disposeSessionTarget(third, OP);
    await vi.advanceTimersByTimeAsync(IDLE_CLOSE_MS);
    expect(tabs.browsers[0].closed).toBe(true);
    await broker.createSessionTarget("public");
    expect(tabs.browsers).toHaveLength(2);
  });

  it("starts again after it died, and refuses the sessions whose tabs went with it", async () => {
    const { broker, tabs } = createBroker();
    const old = await broker.createSessionTarget("public");
    tabs.crash();
    const operation = vi.fn(async () => "ran");

    await expect(broker.withTarget(old, QUIET, operation)).rejects.toThrow("Start a new browser session");
    const next = await broker.createSessionTarget("public");
    await expect(broker.withTarget(old, QUIET, operation)).rejects.toThrow("Start a new browser session");
    expect(operation).not.toHaveBeenCalled();

    await broker.disposeSessionTarget(old, OP);
    expect(tabs.browsers).toHaveLength(2);
    await expect(broker.withTarget(next, QUIET, operation)).resolves.toBe("ran");
  });

  it("does not start for a call that was still waiting its turn when the Bridge closed it", async () => {
    const { broker, tabs, runCommand } = createBroker({ publicConcurrency: 1 });
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    const running = broker.withEphemeralContext("public", QUIET, async () => {
      markEntered();
      await finished;
    });
    await entered;
    const operation = vi.fn(async () => "ran");
    const refused = expect(broker.withEphemeralContext("public", QUIET, operation))
      .rejects.toThrow("The Bridge is closing its public browser.");
    const commandsBefore = runCommand.mock.calls.length;

    await broker.shutdownPublic();
    finish();
    await running;

    await refused;
    expect(operation).not.toHaveBeenCalled();
    expect(tabs.browsers).toMatchObject([{ closed: true }]);
    expect(runCommand).toHaveBeenCalledTimes(commandsBefore);
  });

  it.each([
    ["gives no DevTools address on this machine", {
      runCommand: async () => ({ ok: true, output: "", data: { cdpUrl: "ws://203.0.113.7:9222/devtools/browser/x" } }),
    }, "did not give its DevTools address"],
    ["cannot be connected to", {
      openSharedTabs: () => Promise.reject(new Error("the browser's DevTools address did not answer")),
    }, "DevTools address did not answer"],
  ] satisfies Array<[string, Partial<BrowserBrokerOptions>, string]>)("fails its probe when it starts but %s", async (_name, options, message) => {
    const { broker } = createBroker(options);

    await expect(broker.probe("public")).resolves.toMatchObject({
      status: "degraded",
      lastError: expect.stringContaining(message),
    });
    // It was closed again, and nothing holds its profile.
    await expect(broker.getPublicProfileStats()).resolves.toMatchObject({ inUse: 0 });
  });
});
