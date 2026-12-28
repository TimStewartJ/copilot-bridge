import { access, mkdir, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type BrowserLaunchConfig,
  type BrowserShutdownResult,
  type BrowserTarget,
} from "../agent-browser.js";
import {
  BROWSER_SESSION_IDLE_TIMEOUT_MS,
  BrowserBroker,
  PUBLIC_BROWSER_DAEMON_IDLE_TIMEOUT_MS,
  type BrowserBrokerLease,
  type BrowserBrokerOptions,
} from "../browser-broker.js";
import { BrowserUnavailableError } from "../browser-shared-public.js";
import type { TelemetryStore } from "../telemetry-store.js";
import { FAKE_CDP_URL, fakeSharedTabs } from "../../test-support/fake-shared-tabs.js";
import { makeTestDir } from "./helpers.js";
import { testExecutablePath } from "./test-paths.js";

type RunCommand = NonNullable<BrowserBrokerOptions["runCommand"]>;
type ShutdownTarget = NonNullable<BrowserBrokerOptions["shutdownTarget"]>;
type RemoveProfile = NonNullable<BrowserBrokerOptions["removeProfile"]>;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** The broker's MAX_PUBLIC_SLOTS. */
const MAX_PUBLIC_SLOTS = 32;
const OP = { toolName: "test", browserOpId: "op" };
/** An operation that does not ask the browser whether it is ready first. */
const QUIET = { ...OP, skipReadiness: true };

function successfulShutdown(): BrowserShutdownResult {
  return {
    ok: true,
    closeOk: true,
    terminatedPids: [],
    killedPids: [],
    remainingPids: [],
    clearedRuntimeFiles: 0,
  };
}

/** A shutdown after which browser processes of the profile are still running. */
function shutdownLeaving(...remainingPids: number[]): BrowserShutdownResult {
  return {
    ...successfulShutdown(),
    ok: false,
    failureCode: "profile_processes_remaining",
    remainingPids,
  };
}

function publicRoot(copilotHome: string): string {
  return join(copilotHome, "browser-public");
}

function slotDir(copilotHome: string, slot: number): string {
  return join(publicRoot(copilotHome), `slot-${slot}`);
}

/** The profile of a browser that belongs to one session alone. */
function separateDir(copilotHome: string, slot: number): string {
  return join(copilotHome, "browser-separate", `slot-${slot}`);
}

/** The slot a public target belongs to, from the number its session name ends with. */
function slotOf(target: BrowserTarget): number {
  return Number(target.sessionName.slice(target.sessionName.lastIndexOf("-") + 1));
}

/** A shutdown that closes every browser, or what `outcome` says for the given slot. */
function mockShutdown(outcome: (slot: number) => BrowserShutdownResult = () => successfulShutdown()) {
  return vi.fn<ShutdownTarget>(async (target) => outcome(slotOf(target)));
}

/** The shared profiles whose browser was shut down, in order; not the tabs that were closed. */
function closedSlots(shutdownTarget: ReturnType<typeof mockShutdown>): number[] {
  return shutdownTarget.mock.calls
    .flatMap(([target]) => (target.sessionName.startsWith("copilot-bridge-public-") ? [slotOf(target)] : []));
}

/** A browser that answers its readiness commands while `starts()` says so. */
function mockBrowser(starts: () => boolean = () => true, failureOutput = "Chrome exited early") {
  return vi.fn<RunCommand>(async () => (starts()
    ? { ok: true, output: "about:blank", data: { cdpUrl: FAKE_CDP_URL } }
    : { ok: false, output: failureOutput }));
}

/** A broker that never runs the agent-browser of the machine. */
function makeBroker(options: BrowserBrokerOptions): BrowserBroker {
  return new BrowserBroker({ runCommand: mockBrowser(), ...options });
}

/** Removes the directory for real, as the process host does in production. */
function mockRemoveProfile() {
  return vi.fn<RemoveProfile>((profileDir) => rm(profileDir, { recursive: true, force: true }));
}

/** Collects what the broker records, by span name. */
function spanRecorder() {
  const recordSpan = vi.fn();
  return {
    telemetryStore: { recordSpan } as unknown as TelemetryStore,
    spansNamed: (name: string): unknown[] =>
      recordSpan.mock.calls.flatMap(([span]) => (span.name === name ? [span.metadata] : [])),
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** A folder under a public profile root that was last changed `ageMs` before now. */
async function makeAgedDirectory(copilotHome: string, name: string, ageMs: number, root = "browser-public"): Promise<string> {
  const directory = join(copilotHome, root, name);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "Preferences"), "{}");
  await setAge(directory, ageMs);
  return directory;
}

async function setAge(path: string, ageMs: number): Promise<void> {
  const changedAt = new Date(Date.now() - ageMs);
  await utimes(path, changedAt, changedAt);
}

/** Fakes only timers, advancing them until the operation settles so retry waits don't stall it. */
async function withoutReadinessWaits<T>(operation: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let settled = false;
    const outcome = operation().finally(() => {
      settled = true;
    });
    outcome.catch(() => undefined);
    while (!settled) {
      await vi.advanceTimersByTimeAsync(2_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return await outcome;
  } finally {
    vi.useRealTimers();
  }
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("browser broker", () => {
  it("gives public leases tabs of their own in one browser, and a separate one a browser apart from it", async () => {
    const root = makeTestDir("browser-broker-public");
    const executablePath = testExecutablePath("chrome");
    let launchConfig: BrowserLaunchConfig = { masterProfileDirectory: join(root, "authenticated-profile") };
    const runCommand = mockBrowser();
    const broker = makeBroker({
      copilotHome: root,
      getBrowserLaunchConfig: () => launchConfig,
      runCommand,
      shutdownTarget: mockShutdown(),
    });

    const lease = await broker.createSessionTarget("public");
    const other = await broker.createSessionTarget("public");
    const authenticated = await broker.createSessionTarget("authenticated");

    const hostTarget: BrowserTarget = {
      sessionName: expect.stringMatching(/^copilot-bridge-public-[a-f0-9]{8}-1$/),
      profileDir: slotDir(root, 1),
      // The daemon outlives an idle session handle and stops with the browser when one is lost.
      idleTimeoutMs: PUBLIC_BROWSER_DAEMON_IDLE_TIMEOUT_MS,
      stopDaemonOnShutdown: true,
    };
    expect(runCommand.mock.calls.map(([command, , options]) => [command.join(" "), options.browserTarget])).toEqual([
      ["tab list", hostTarget],
      ["dialog status", hostTarget],
      ["get cdp-url", hostTarget],
    ]);
    expect(lease).toEqual({
      context: "public",
      publicSlot: 1,
      browserTarget: {
        ...hostTarget,
        sessionName: expect.stringMatching(/^bridge-tabs-[a-f0-9]{12}$/),
        attachedTo: `${FAKE_CDP_URL}-tabs-1`,
      },
    });
    expect(other.browserTarget).toMatchObject({ profileDir: slotDir(root, 1), attachedTo: `${FAKE_CDP_URL}-tabs-2` });
    expect(other.browserTarget.sessionName).not.toBe(lease.browserTarget.sessionName);
    expect(PUBLIC_BROWSER_DAEMON_IDLE_TIMEOUT_MS).toBeGreaterThan(BROWSER_SESSION_IDLE_TIMEOUT_MS);
    expect(authenticated).toEqual({ context: "authenticated", browserTarget: broker.getAuthenticatedTarget() });
    expect(authenticated.browserTarget.profileDir).toBe(join(root, "authenticated-profile"));
    expect(authenticated.browserTarget).not.toHaveProperty("stopDaemonOnShutdown");
    expect(authenticated.browserTarget).not.toHaveProperty("idleTimeoutMs");

    launchConfig = { ...launchConfig, headed: true, executablePath };
    const separate = await broker.createSessionTarget("public", { separate: true });
    expect(separate.browserTarget).toEqual({
      ...hostTarget,
      sessionName: expect.stringMatching(/^copilot-bridge-own-[a-f0-9]{8}-1$/),
      profileDir: separateDir(root, 1),
      headed: true,
      executablePath,
    });
  });

  it("serializes authenticated operations", async () => {
    const root = makeTestDir("browser-broker-auth");
    const broker = makeBroker({ copilotHome: root });
    const order: string[] = [];
    let releaseFirst!: () => void;

    const first = broker.withEphemeralContext("authenticated", QUIET, async () => {
      order.push("first-start");
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      order.push("first-end");
    });
    const second = broker.withEphemeralContext("authenticated", QUIET, async () => {
      order.push("second");
    });

    await vi.waitFor(() => expect(order).toEqual(["first-start"]));
    releaseFirst();
    await Promise.all([first, second]);

    expect(order).toEqual(["first-start", "first-end", "second"]);
    // Neither operation checked that the browser was ready.
    const health = broker.getSnapshot().authenticated;
    expect(health.status).toBe("starting");
    expect(health).not.toHaveProperty("lastProbeAt");
  });

  it("bounds concurrent public operations, which share one browser that stays open after them", async () => {
    const root = makeTestDir("browser-broker-concurrency");
    const broker = makeBroker({
      copilotHome: root,
      publicConcurrency: 2,
      shutdownTarget: vi.fn(async () => successfulShutdown()),
    });
    /** An operation that stays in its browser until `finish` lets it go. */
    const occupy = (browserOpId: string) => {
      const occupied = { slot: undefined as number | undefined, finish: () => undefined as void };
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        markEntered = resolve;
      });
      const done = broker.withEphemeralContext("public", {
        toolName: "test",
        browserOpId,
        skipReadiness: true,
      }, async (lease) => {
        occupied.slot = lease.publicSlot;
        markEntered();
        await new Promise<void>((resolve) => {
          occupied.finish = resolve;
        });
      });
      return Object.assign(occupied, { entered, done });
    };

    const first = occupy("public-1");
    const second = occupy("public-2");
    await Promise.all([first.entered, second.entered]);
    const third = occupy("public-3");

    expect(broker.getSnapshot().public).toMatchObject({ activeOperations: 2, queuedOperations: 1 });
    expect([first.slot, second.slot]).toEqual([1, 1]);
    // The one that waits its turn has no tabs yet.
    expect(third.slot).toBeUndefined();

    first.finish();
    await first.done;
    await third.entered;
    expect(third.slot).toBe(1);
    expect(broker.getSnapshot().public).toMatchObject({ activeOperations: 2, queuedOperations: 0 });
    second.finish();
    third.finish();
    await Promise.all([second.done, third.done]);

    expect(broker.getSnapshot().public).toMatchObject({ activeOperations: 0, queuedOperations: 0 });
    await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 1, inUse: 1 });
  });

  it("serializes operations that share one public session target", async () => {
    const root = makeTestDir("browser-broker-public-session");
    const broker = makeBroker({
      copilotHome: root,
      publicConcurrency: 2,
      shutdownTarget: vi.fn(async () => successfulShutdown()),
    });
    const lease = await broker.createSessionTarget("public");
    const order: string[] = [];
    let releaseFirst!: () => void;
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      markFirstEntered = resolve;
    });

    const first = broker.withTarget(lease, QUIET, async () => {
      order.push("first-enter");
      markFirstEntered();
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      order.push("first-exit");
    });
    await firstEntered;
    const second = broker.withTarget(lease, QUIET, async () => {
      order.push("second-enter");
    });

    // One event-loop turn runs all pending promise callbacks, so the second would have entered.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(order).toEqual(["first-enter"]);
    releaseFirst();
    await Promise.all([first, second]);
    expect(order).toEqual(["first-enter", "first-exit", "second-enter"]);
    await broker.disposeSessionTarget(lease, OP);
  });

  it("requires browser-control responses without evaluating a page that may be paused", async () => {
    const root = makeTestDir("browser-broker-readiness");
    const runCommand = vi.fn<RunCommand>(async (command) =>
      command[0] === "get"
        ? { ok: false, output: "CDP command timed out: Runtime.evaluate" }
        : { ok: true, output: "ready" })
      .mockResolvedValueOnce({ ok: false, output: "connection refused" });
    const { telemetryStore, spansNamed } = spanRecorder();
    const broker = makeBroker({ copilotHome: root, runCommand, telemetryStore });

    await broker.withEphemeralContext("authenticated", OP, async () => undefined);

    expect(runCommand).toHaveBeenCalledTimes(3);
    expect(runCommand.mock.calls.slice(-2).map(([command]) => command)).toEqual([
      ["tab", "list"],
      ["dialog", "status"],
    ]);
    expect(broker.getSnapshot().authenticated).toMatchObject({
      status: "ready",
      activeOperations: 0,
      queuedOperations: 0,
    });
    expect(spansNamed("browser.broker.readiness")).toEqual([expect.objectContaining({ success: true })]);
  });

  it("records an unavailable state when readiness fails without an explanation", async () => {
    const root = makeTestDir("browser-broker-unavailable");
    const { telemetryStore, spansNamed } = spanRecorder();
    const broker = makeBroker({
      copilotHome: root,
      runCommand: vi.fn(async () => ({ ok: false, output: " \n" })),
      telemetryStore,
    });

    const operation = vi.fn(async () => undefined);
    const failure = await withoutReadinessWaits(() => broker.withEphemeralContext("authenticated", OP, operation))
      .catch((error: unknown) => error);

    // Its own kind of error: the browser did not start, which says nothing about a page.
    expect(failure).toBeInstanceOf(BrowserUnavailableError);
    expect(failure).toMatchObject({
      name: "BrowserUnavailableError",
      message: expect.stringMatching(/authenticated.*unavailable.*(?:readiness|handshake|start)/i),
    });
    expect(operation).not.toHaveBeenCalled();
    expect(broker.getSnapshot().authenticated).toMatchObject({
      status: "unavailable",
      lastError: expect.stringContaining("unavailable"),
    });
    // Diagnostics counts these.
    expect(spansNamed("browser.broker.readiness"))
      .toEqual([expect.objectContaining({ success: false, browserContext: "authenticated" })]);
  });

  it("drains active authenticated work, rejects queued work, then shuts down", async () => {
    const root = makeTestDir("browser-broker-shutdown");
    const order: string[] = [];
    const broker = makeBroker({
      copilotHome: root,
      shutdownTarget: vi.fn(async () => {
        order.push("shutdown");
        return successfulShutdown();
      }),
    });
    let releaseFirst!: () => void;
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      markFirstEntered = resolve;
    });
    const first = broker.withEphemeralContext("authenticated", QUIET, async () => {
      order.push("operation-enter");
      markFirstEntered();
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      order.push("operation-exit");
    });
    await firstEntered;
    const queued = broker.withEphemeralContext("authenticated", QUIET, async () => {
      order.push("queued-enter");
    });
    const shutdown = broker.shutdownAuthenticated();

    releaseFirst();
    await first;
    await expect(queued).rejects.toThrow("Authenticated browser is closing");
    await expect(shutdown).resolves.toMatchObject({ ok: true });
    expect(order).toEqual(["operation-enter", "operation-exit", "shutdown"]);
  });

  it("keeps the outcome of a public operation when the cleanup after it fails", async () => {
    const root = makeTestDir("browser-broker-cleanup-after-operation");
    const removeProfile = mockRemoveProfile();
    const shutdownTarget = mockShutdown();
    const broker = makeBroker({ copilotHome: root, shutdownTarget, removeProfile });

    // The check before the profile's first use passes; closing the tabs' daemon afterwards throws.
    shutdownTarget
      .mockResolvedValueOnce(successfulShutdown())
      .mockRejectedValueOnce(new Error("shutdown failed"));
    await expect(broker.withEphemeralContext("public", QUIET, async () => "the page")).resolves.toBe("the page");

    shutdownTarget.mockResolvedValueOnce(shutdownLeaving(77, 78));
    await expect(broker.withEphemeralContext("public", QUIET, async () => {
      throw new Error("the page did not load");
    })).rejects.toThrow("the page did not load");

    // Neither operation is left as a user of the browser, which a reset may therefore close.
    expect(removeProfile).not.toHaveBeenCalled();
    await expect(broker.resetPublicProfiles()).resolves.toEqual({ cleared: 1, inUse: 0 });
  });

  it("gives its place back when no profile could be leased for a public operation", async () => {
    const root = makeTestDir("browser-broker-lease-fails");
    const shutdownTarget = mockShutdown();
    shutdownTarget.mockRejectedValueOnce(new Error("process list unavailable"));
    const broker = makeBroker({ copilotHome: root, publicConcurrency: 1, shutdownTarget });
    const operation = vi.fn(async (lease: BrowserBrokerLease) => lease.publicSlot);

    await expect(broker.withEphemeralContext("public", QUIET, operation))
      .rejects.toThrow("process list unavailable");

    expect(operation).not.toHaveBeenCalled();
    await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 0, inUse: 0 });
    // With one place only, the next operation would wait for good had it not come back.
    await expect(broker.withEphemeralContext("public", QUIET, operation)).resolves.toBe(1);
    expect(broker.getSnapshot().public).toMatchObject({ activeOperations: 0, queuedOperations: 0 });
  });

  it("probes a public context in tabs of its own, runs what it is given there, and reports the health either way", async () => {
    const root = makeTestDir("browser-broker-probe");
    const shutdownTarget = mockShutdown();
    const broker = makeBroker({ copilotHome: root, runCommand: mockBrowser(), shutdownTarget });
    const seen: Array<{ lease: BrowserBrokerLease; inUse: number }> = [];
    const inBrowser = vi.fn(async (lease: BrowserBrokerLease) => {
      seen.push({ lease, inUse: (await broker.getPublicProfileStats()).inUse });
    });

    await expect(broker.probe("public", inBrowser)).resolves.toMatchObject({ context: "public", status: "ready" });

    // It ran once the browser was up, and the probe's tabs closed after.
    expect(seen).toEqual([{ lease: expect.objectContaining({ context: "public", publicSlot: 1 }), inUse: 1 }]);
    expect(shutdownTarget).toHaveBeenLastCalledWith(seen[0].lease.browserTarget, undefined);
    await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 1, inUse: 1 });

    // What it throws is the probe's finding, not the probe's failure.
    inBrowser.mockRejectedValueOnce(new Error("the stream sent no picture"));
    const health = await broker.probe("public", inBrowser);
    expect(health).toMatchObject({ context: "public", status: "degraded", lastError: "the stream sent no picture" });
    await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 1, inUse: 1 });

    // Without one, it only starts the browser.
    await expect(broker.probe("public")).resolves.toMatchObject({ status: "ready" });
    await expect(broker.probe("authenticated", async (lease) => {
      seen.push({ lease, inUse: 0 });
    })).resolves.toMatchObject({ context: "authenticated", status: "ready" });
    expect(seen.at(-1)?.lease).toEqual({ context: "authenticated", browserTarget: broker.getAuthenticatedTarget() });
  });
});

describe("public browser targets", () => {
  it("gives another Bridge on the host other session names and keeps its own across restarts", async () => {
    const root = makeTestDir("browser-broker-instance-a");
    const otherRoot = makeTestDir("browser-broker-instance-b");
    const sessionNameOf = async (copilotHome: string) => {
      const runCommand = mockBrowser();
      const broker = makeBroker({ copilotHome, runCommand, shutdownTarget: mockShutdown() });
      expect((await broker.createSessionTarget("public")).publicSlot).toBe(1);
      return runCommand.mock.calls[0][2].browserTarget!.sessionName;
    };

    const name = await sessionNameOf(root);
    const nameAfterRestart = await sessionNameOf(root);
    const otherName = await sessionNameOf(otherRoot);

    expect(nameAfterRestart).toBe(name);
    expect(otherName).not.toBe(name);
    expect(otherName).toMatch(/^copilot-bridge-public-[a-f0-9]{8}-1$/);
  });
});

describe("public profile slots", () => {
  it("uses the same profile for one browser after another and keeps what the first left in it", async () => {
    const root = makeTestDir("browser-broker-slot-reuse");
    const removeProfile = mockRemoveProfile();
    const tabs = fakeSharedTabs();
    const broker = makeBroker({ copilotHome: root, shutdownTarget: mockShutdown(), removeProfile, openSharedTabs: tabs.openSharedTabs });
    const leases: BrowserBrokerLease[] = [];

    await broker.withEphemeralContext("public", QUIET, async (lease) => {
      leases.push(lease);
      await writeFile(join(lease.browserTarget.profileDir, "Cookies"), "left by the first");
    });
    tabs.crash();
    const found = await broker.withEphemeralContext("public", QUIET, async (lease) => {
      leases.push(lease);
      return readFile(join(lease.browserTarget.profileDir, "Cookies"), "utf-8");
    });

    expect(leases.map((lease) => lease.publicSlot)).toEqual([1, 1]);
    expect(tabs.browsers).toHaveLength(2);
    expect(leases[0].browserTarget.profileDir).toBe(slotDir(root, 1));
    expect(found).toBe("left by the first");
    expect(await readdir(publicRoot(root))).toEqual(["slot-1"]);
    expect(removeProfile).not.toHaveBeenCalled();
  });

  it("never hands one profile to two separate browsers that are requested together", async () => {
    const root = makeTestDir("browser-broker-slot-together");
    const broker = makeBroker({ copilotHome: root, shutdownTarget: mockShutdown() });

    const leases = await Promise.all(Array.from({ length: 6 }, () => broker.createSessionTarget("public", { separate: true })));

    expect(leases.map((lease) => lease.publicSlot).sort((a, b) => a! - b!)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(new Set(leases.map((lease) => lease.browserTarget.sessionName)).size).toBe(6);
    expect(new Set(leases.map((lease) => lease.browserTarget.profileDir)).size).toBe(6);
  });

  it("skips a profile whose leftover browser will not die and tries it again for the next browser", async () => {
    const root = makeTestDir("browser-broker-slot-stuck");
    await mkdir(slotDir(root, 1), { recursive: true });
    let stuck = true;
    const shutdownTarget = mockShutdown((slot) => (slot === 1 && stuck ? shutdownLeaving(123) : successfulShutdown()));
    const tabs = fakeSharedTabs();
    const broker = makeBroker({ copilotHome: root, shutdownTarget, openSharedTabs: tabs.openSharedTabs });
    const slotOfNextBrowser = async () => {
      tabs.crash();
      shutdownTarget.mockClear();
      return (await broker.createSessionTarget("public")).publicSlot;
    };

    await expect(slotOfNextBrowser()).resolves.toBe(2);
    expect(closedSlots(shutdownTarget)).toEqual([1, 2]);
    await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 2, inUse: 1 });

    // The crashed browser is cleaned up; its profile then needs no check, unlike the first.
    await expect(slotOfNextBrowser()).resolves.toBe(2);
    expect(closedSlots(shutdownTarget)).toEqual([2, 1]);

    stuck = false;
    await expect(slotOfNextBrowser()).resolves.toBe(1);
    expect(closedSlots(shutdownTarget)).toEqual([2, 1]);
  });

  it.each([
    ["closing it threw", () => Promise.reject(new Error("shutdown failed")), "shutdown failed"],
    ["it outlives the shutdown", async () => shutdownLeaving(4242, 4243), "Public browser processes remained after cleanup: 4242, 4243"],
    [
      "neither its close nor the process list could say that it closed",
      async () => ({ ...successfulShutdown(), ok: false, closeOk: false, processListFailed: true }),
      "did not confirm that it closed",
    ],
  ])("leaves a separate browser's profile with its holder when %s, and removes it once closing works", async (_name, close, message) => {
    const root = makeTestDir("browser-broker-slot-failed-cleanup");
    const shutdownTarget = mockShutdown();
    const removeProfile = mockRemoveProfile();
    const broker = makeBroker({ copilotHome: root, shutdownTarget, removeProfile });
    const lease = await broker.createSessionTarget("public", { separate: true });
    shutdownTarget.mockImplementationOnce(close);

    await expect(broker.disposeSessionTarget(lease, OP)).rejects.toThrow(message);

    // Nothing else is given the profile or clears it while its holder may try again.
    await expect(broker.resetPublicProfiles()).resolves.toEqual({ cleared: 0, inUse: 1 });
    expect((await broker.createSessionTarget("public", { separate: true })).publicSlot).toBe(2);
    expect(removeProfile).not.toHaveBeenCalled();

    await expect(broker.disposeSessionTarget(lease, OP)).resolves.toBeUndefined();
    expect(removeProfile.mock.calls).toEqual([[separateDir(root, 1)]]);
    expect(await exists(separateDir(root, 1))).toBe(false);
  });

  it("passes over the profile of a shared browser that would not close for as long as it lives", async () => {
    const root = makeTestDir("browser-broker-slot-given-up");
    let alive = false;
    const shutdownTarget = mockShutdown((slot) => (slot === 1 && alive ? shutdownLeaving(4242) : successfulShutdown()));
    const removeProfile = mockRemoveProfile();
    const tabs = fakeSharedTabs();
    const broker = makeBroker({ copilotHome: root, shutdownTarget, removeProfile, openSharedTabs: tabs.openSharedTabs });
    const slotOfOperation = () => broker.withEphemeralContext("public", QUIET, async (lease) => lease.publicSlot);

    await expect(slotOfOperation()).resolves.toBe(1);
    alive = true;
    tabs.crash();

    // Closing what is left of it fails, and so does the check before the profile's next use.
    await expect(slotOfOperation()).resolves.toBe(2);
    expect(closedSlots(shutdownTarget)).toEqual([1, 1, 1, 2]);

    alive = false;
    tabs.crash();
    await expect(slotOfOperation()).resolves.toBe(1);
    expect(removeProfile).not.toHaveBeenCalled();
  });

  it("refuses one separate browser more than there are profiles, and still shares the public one", async () => {
    const root = makeTestDir("browser-broker-slot-exhaustion");
    const broker = makeBroker({ copilotHome: root, shutdownTarget: mockShutdown() });
    const leases: BrowserBrokerLease[] = [];
    for (let index = 0; index < MAX_PUBLIC_SLOTS; index++) {
      leases.push(await broker.createSessionTarget("public", { separate: true }));
    }

    expect(leases.map((lease) => lease.publicSlot)).toEqual(Array.from({ length: MAX_PUBLIC_SLOTS }, (_, index) => index + 1));
    await expect(broker.createSessionTarget("public", { separate: true })).rejects.toThrow("Every public browser profile is in use");
    expect(await exists(separateDir(root, MAX_PUBLIC_SLOTS + 1))).toBe(false);
    expect((await broker.createSessionTarget("public")).publicSlot).toBe(1);

    await broker.disposeSessionTarget(leases[6], OP);
    expect((await broker.createSessionTarget("public", { separate: true })).publicSlot).toBe(7);
  });
});

describe("a public profile on which the browser does not start", () => {
  /** A profile that holds this file is one no browser starts on. */
  const BROKEN_FILE = "Preferences";

  /** A broker whose browser starts on every profile without `BROKEN_FILE`, while `host.works`. */
  function createBroker(prefix: string, options: Partial<BrowserBrokerOptions> = {}) {
    const root = makeTestDir(prefix);
    const host = { works: true };
    const runCommand = vi.fn<RunCommand>(async (_command, _timeout, commandOptions) => {
      const profileDir = commandOptions.browserTarget!.profileDir;
      return host.works && !await exists(join(profileDir, BROKEN_FILE))
        ? { ok: true, output: "about:blank", data: { cdpUrl: FAKE_CDP_URL } }
        : { ok: false, output: `Chrome exited early (${basename(profileDir)})` };
    });
    const shutdownTarget = mockShutdown();
    const removeProfile = mockRemoveProfile();
    const { telemetryStore, spansNamed } = spanRecorder();
    const tabs = fakeSharedTabs();
    const broker = makeBroker({
      copilotHome: root,
      telemetryStore,
      runCommand,
      openSharedTabs: tabs.openSharedTabs,
      shutdownTarget,
      removeProfile,
      profileRemoveRetryDelaysMs: [],
      ...options,
    });
    /** The profiles a browser was started on, in order. */
    const triedProfiles = () => runCommand.mock.calls
      .map(([, , commandOptions]) => basename(commandOptions.browserTarget!.profileDir))
      .filter((profile, index, profiles) => profile !== profiles[index - 1]);
    const discards = () => spansNamed("browser.public.profile_reset");
    return { root, host, broker, tabs, shutdownTarget, removeProfile, triedProfiles, discards };
  }

  /** Leaves a public profile on disk that no browser starts on. */
  async function breakProfile(root: string, slot: number): Promise<string> {
    await mkdir(slotDir(root, slot), { recursive: true });
    const file = join(slotDir(root, slot), BROKEN_FILE);
    await writeFile(file, "{ broken");
    return file;
  }

  /** A public operation that reports the profile it ran on. */
  function runPublic(broker: BrowserBroker): Promise<{ slot: number | undefined; profile: string[] }> {
    return withoutReadinessWaits(() => broker.withEphemeralContext("public", OP, async (lease) => ({
      slot: lease.publicSlot,
      profile: await readdir(lease.browserTarget.profileDir),
    })));
  }

  it("starts on a profile that was never used, discards the first one, and stays on the new one from then on", async () => {
    const { root, broker, tabs, removeProfile, triedProfiles, discards } = createBroker("browser-broker-unstartable-retry");
    await breakProfile(root, 1);
    const operation = vi.fn(async (lease: BrowserBrokerLease) => ({
      slot: lease.publicSlot,
      profile: await readdir(lease.browserTarget.profileDir),
    }));

    const result = await withoutReadinessWaits(() => broker.withEphemeralContext("public", OP, operation));

    expect(result).toEqual({ slot: 2, profile: [] });
    // The first run never reached the operation: its browser did not start.
    expect(operation).toHaveBeenCalledTimes(1);
    expect(triedProfiles()).toEqual(["slot-1", "slot-2"]);
    expect(removeProfile.mock.calls).toEqual([[slotDir(root, 1)]]);
    expect(await readdir(publicRoot(root))).toEqual(["slot-2"]);
    expect(discards()).toEqual([expect.objectContaining({ publicSlot: 1, removed: true })]);
    const health = broker.getSnapshot().public;
    expect(health).toMatchObject({ status: "ready", activeOperations: 0, queuedOperations: 0 });
    expect(health).not.toHaveProperty("lastError");
    await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 1, inUse: 1 });

    // The next browser finds what this one leaves there, instead of a blank profile in slot 1.
    await writeFile(join(slotDir(root, 2), "Cookies"), "kept");
    tabs.crash();
    await expect(runPublic(broker)).resolves.toEqual({ slot: 2, profile: ["Cookies"] });
    expect(await readdir(publicRoot(root))).toEqual(["slot-2"]);
    expect(removeProfile).toHaveBeenCalledTimes(1);
  });

  it("reports the operation's own failure when the browser started on the unused profile, and discards the first one", async () => {
    const { root, broker, removeProfile, triedProfiles } = createBroker("browser-broker-unstartable-operation-fails");
    await breakProfile(root, 1);

    const failure = await withoutReadinessWaits(() => broker.withEphemeralContext("public", OP, async () => {
      throw new Error("the page would not load");
    })).catch((error: unknown) => error);

    // The start on the second profile is the proof that the first one stood in the way.
    expect(failure).toMatchObject({ message: "the page would not load" });
    expect(triedProfiles()).toEqual(["slot-1", "slot-2"]);
    expect(removeProfile.mock.calls).toEqual([[slotDir(root, 1)]]);
    expect(await readdir(publicRoot(root))).toEqual(["slot-2"]);
  });

  it("does not take a profile for free of a browser when neither its close nor the process list could say so", async () => {
    const { broker, shutdownTarget } = createBroker("browser-broker-unconfirmed-close");
    // The leftover check before slot 1's first use learns nothing, so the lease moves on.
    shutdownTarget.mockResolvedValueOnce({ ...successfulShutdown(), ok: false, closeOk: false, processListFailed: true });

    expect((await broker.createSessionTarget("public")).publicSlot).toBe(2);
  });

  it("passes over every profile that exists for the second run", async () => {
    const { root, broker, triedProfiles, removeProfile } = createBroker("browser-broker-unstartable-unused");
    await breakProfile(root, 1);
    await mkdir(slotDir(root, 2));
    await writeFile(join(slotDir(root, 2), "Cookies"), "from an earlier server");

    await expect(runPublic(broker)).resolves.toEqual({ slot: 3, profile: [] });

    expect(triedProfiles()).toEqual(["slot-1", "slot-3"]);
    expect(removeProfile.mock.calls).toEqual([[slotDir(root, 1)]]);
    await expect(readFile(join(slotDir(root, 2), "Cookies"), "utf-8")).resolves.toBe("from an earlier server");
    await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 2, inUse: 1 });
  });

  it("tries no second profile when the first was made for this very operation, and removes its folder again", async () => {
    const { root, host, broker, removeProfile, triedProfiles } = createBroker("browser-broker-unstartable-first-ever");
    // No public browser ever ran here, so nothing in the profile can be what stands in the way.
    host.works = false;
    const operation = vi.fn(async () => "never reached");

    const failure = await withoutReadinessWaits(() => broker.withEphemeralContext("public", OP, operation))
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(BrowserUnavailableError);
    expect(failure).toMatchObject({ message: "Browser public context is unavailable: Chrome exited early (slot-1)" });
    expect(operation).not.toHaveBeenCalled();
    expect(triedProfiles()).toEqual(["slot-1"]);
    // Otherwise every failed call on such a host would leave a folder behind.
    expect(removeProfile.mock.calls).toEqual([[slotDir(root, 1)]]);
    expect(await readdir(publicRoot(root))).toEqual([]);
    await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 0, inUse: 0 });

    // Once the host lets browsers start, the same slot serves the next call.
    host.works = true;
    await expect(runPublic(broker)).resolves.toEqual({ slot: 1, profile: [] });
  });

  it("throws the first failure, keeps the first profile and removes the second when the browser starts on neither", async () => {
    const { root, host, broker, removeProfile, triedProfiles } = createBroker("browser-broker-unstartable-host");
    await mkdir(slotDir(root, 1), { recursive: true });
    await writeFile(join(slotDir(root, 1), "Cookies"), "from an earlier server");
    host.works = false;
    const operation = vi.fn(async () => "never reached");

    const failure = await withoutReadinessWaits(() => broker.withEphemeralContext("public", OP, operation))
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(BrowserUnavailableError);
    expect(failure).toMatchObject({ message: "Browser public context is unavailable: Chrome exited early (slot-1)" });
    // Two runs and no third.
    expect(triedProfiles()).toEqual(["slot-1", "slot-2"]);
    expect(operation).not.toHaveBeenCalled();
    // The host is at fault, not the profile: the first stays; the probe profile goes.
    expect(removeProfile.mock.calls).toEqual([[slotDir(root, 2)]]);
    expect(await readdir(publicRoot(root))).toEqual(["slot-1"]);
    await expect(readFile(join(slotDir(root, 1), "Cookies"), "utf-8")).resolves.toBe("from an earlier server");
    expect(broker.getSnapshot().public).toMatchObject({
      status: "unavailable",
      activeOperations: 0,
      queuedOperations: 0,
      lastError: expect.stringContaining("Browser public context is unavailable: Chrome exited early"),
    });
    await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 1, inUse: 0 });
  });

  it("says that the browser does not start, and leaves no folder behind, however often it fails beside a profile from earlier", async () => {
    const { root, host, broker } = createBroker("browser-broker-unstartable-host-again");
    await mkdir(slotDir(root, 1), { recursive: true });
    host.works = false;
    const failures: string[] = [];

    await withoutReadinessWaits(async () => {
      for (let attempt = 0; attempt < MAX_PUBLIC_SLOTS; attempt++) {
        failures.push(await broker.withEphemeralContext("public", OP, async () => "never reached")
          .then(() => "the operation ran", (error: unknown) => (error as Error).message));
      }
    });

    // On a host that refuses the browser, every operation fails for that reason alone.
    expect(failures.filter((message) => !message.startsWith("Browser public context is unavailable: Chrome exited early")))
      .toEqual([]);
    await expect(readdir(publicRoot(root))).resolves.toEqual(["slot-1"]);
    await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 1, inUse: 0 });
  });

  it("does not run an operation again that failed after its browser had started", async () => {
    const { root, broker, removeProfile, triedProfiles } = createBroker("browser-broker-unstartable-operation-failed");
    const operation = vi.fn<(lease: BrowserBrokerLease) => Promise<void>>()
      .mockImplementationOnce(async (lease) => {
        await writeFile(join(lease.browserTarget.profileDir, "Cookies"), "kept");
        throw new Error("the page did not load");
      })
      // Only the broker's own finding counts, not a failure that reads like it.
      .mockRejectedValueOnce(new Error("Browser public context is unavailable: Chrome exited early"));

    await expect(broker.withEphemeralContext("public", OP, operation)).rejects.toThrow("the page did not load");
    await expect(broker.withEphemeralContext("public", OP, operation))
      .rejects.toThrow("Browser public context is unavailable: Chrome exited early");

    expect(operation).toHaveBeenCalledTimes(2);
    expect(triedProfiles()).toEqual(["slot-1"]);
    expect(removeProfile).not.toHaveBeenCalled();
    await expect(readFile(join(slotDir(root, 1), "Cookies"), "utf-8")).resolves.toBe("kept");
    expect(broker.getSnapshot().public.status).toBe("degraded");
  });

  it("tries again to remove the first profile while its files are still open", async () => {
    const stillOpen = Object.assign(new Error("EBUSY: resource busy or locked, unlink 'lockfile'"), { code: "EBUSY" });
    // The production waits between the attempts; they do not take their time here.
    const { root, broker, removeProfile } = createBroker("browser-broker-unstartable-remove-retry", {
      profileRemoveRetryDelaysMs: undefined,
    });
    removeProfile.mockRejectedValueOnce(stillOpen).mockRejectedValueOnce(stillOpen);
    await breakProfile(root, 1);

    await expect(runPublic(broker)).resolves.toEqual({ slot: 2, profile: [] });

    expect(removeProfile.mock.calls).toEqual([[slotDir(root, 1)], [slotDir(root, 1)], [slotDir(root, 1)]]);
    expect(await exists(slotDir(root, 1))).toBe(false);
  });

  it("returns what the second run returned when the first profile cannot be removed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { root, broker, removeProfile } = createBroker("browser-broker-unstartable-remove-fails", {
      profileRemoveRetryDelaysMs: [0, 0],
    });
    removeProfile.mockRejectedValue(Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }));
    const brokenFile = await breakProfile(root, 1);

    await expect(runPublic(broker)).resolves.toEqual({ slot: 2, profile: [] });

    expect(removeProfile.mock.calls).toEqual([[slotDir(root, 1)], [slotDir(root, 1)], [slotDir(root, 1)]]);
    await expect(readFile(brokenFile, "utf-8")).resolves.toBe("{ broken");
    expect(broker.getSnapshot().public.status).toBe("ready");
    // The profile is not left held by the removal that failed.
    await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 2, inUse: 1 });
  });

  describe("when the first browser could not be closed cleanly", () => {
    /** A broker with a broken first profile, on which the check before its use finds no browser. */
    async function createBrokerWithBrokenProfile(prefix: string) {
      const created = createBroker(prefix);
      const brokenFile = await breakProfile(created.root, 1);
      created.shutdownTarget.mockResolvedValueOnce(successfulShutdown());
      return { ...created, brokenFile };
    }

    it("keeps the first profile while a browser is still running on it", async () => {
      const { broker, shutdownTarget, removeProfile, brokenFile } =
        await createBrokerWithBrokenProfile("browser-broker-unstartable-leftover");
      shutdownTarget.mockImplementation(async (target) => (slotOf(target) === 1 ? shutdownLeaving(900) : successfulShutdown()));

      await expect(runPublic(broker)).resolves.toEqual({ slot: 2, profile: [] });

      // Checked, closed after it did not start, and checked again once the second one had.
      expect(closedSlots(shutdownTarget)).toEqual([1, 1, 2, 1]);
      expect(removeProfile).not.toHaveBeenCalled();
      await expect(readFile(brokenFile, "utf-8")).resolves.toBe("{ broken");
      await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 2, inUse: 1 });
    });

    it("discards the first profile once that browser is gone", async () => {
      const { root, broker, shutdownTarget, removeProfile } =
        await createBrokerWithBrokenProfile("browser-broker-unstartable-leftover-gone");
      shutdownTarget.mockResolvedValueOnce(shutdownLeaving(900));

      await expect(runPublic(broker)).resolves.toEqual({ slot: 2, profile: [] });

      expect(removeProfile.mock.calls).toEqual([[slotDir(root, 1)]]);
      expect(await exists(slotDir(root, 1))).toBe(false);
    });

    it("keeps the first profile, and the operation's value, when it cannot be checked for a browser", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const { broker, shutdownTarget, removeProfile, brokenFile } =
        await createBrokerWithBrokenProfile("browser-broker-unstartable-leftover-unknown");
      shutdownTarget
        .mockResolvedValueOnce(shutdownLeaving(900))
        .mockResolvedValueOnce(successfulShutdown())
        .mockRejectedValueOnce(new Error("process list unavailable"));

      await expect(runPublic(broker)).resolves.toEqual({ slot: 2, profile: [] });

      expect(removeProfile).not.toHaveBeenCalled();
      await expect(readFile(brokenFile, "utf-8")).resolves.toBe("{ broken");
      await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 2, inUse: 1 });
    });
  });

  it("tries no second profile for a separate browser or for the authenticated one", async () => {
    const { root, host, broker, removeProfile, shutdownTarget, triedProfiles } =
      createBroker("browser-broker-unstartable-session");
    const lease = await broker.createSessionTarget("public", { separate: true });
    host.works = false;
    const operation = vi.fn(async () => "never reached");

    const failure = await withoutReadinessWaits(() => broker.withTarget(lease, OP, operation))
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(BrowserUnavailableError);
    expect(failure).toMatchObject({ message: "Browser public context is unavailable: Chrome exited early (slot-1)" });
    await expect(broker.disposeSessionTarget(lease, OP)).resolves.toBeUndefined();

    // The authenticated profile is never the broker's to replace, and its browser stays open.
    shutdownTarget.mockClear();
    await expect(withoutReadinessWaits(() => broker.withEphemeralContext("authenticated", OP, operation)))
      .rejects.toThrow("Browser authenticated context is unavailable: Chrome exited early (browser-profile)");
    await expect(broker.disposeSessionTarget(await broker.createSessionTarget("authenticated"), OP))
      .resolves.toBeUndefined();

    expect(triedProfiles()).toEqual(["slot-1", "browser-profile"]);
    expect(shutdownTarget).not.toHaveBeenCalled();
    expect(operation).not.toHaveBeenCalled();
    // Its own profile went with the separate browser.
    expect(removeProfile.mock.calls).toEqual([[separateDir(root, 1)]]);
  });
});

describe("a browser the user is acting in", () => {
  function heldMessage(purpose: string): string {
    return `The user has this browser right now (${purpose}). Try again after they hand it back.`;
  }

  function createBroker(prefix: string, options: Partial<BrowserBrokerOptions> = {}) {
    const root = makeTestDir(prefix);
    const runCommand = mockBrowser();
    const shutdownTarget = mockShutdown();
    const broker = makeBroker({ copilotHome: root, runCommand, shutdownTarget, ...options });
    return { root, broker, runCommand, shutdownTarget };
  }

  /** An operation that stays in its browser until `finish` lets it go. */
  function occupy(broker: BrowserBroker, lease: BrowserBrokerLease) {
    let finish!: () => void;
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const done = broker.withTarget(lease, QUIET, async () => {
      markEntered();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    return { entered, done, finish: () => finish() };
  }

  it("takes operations again once the user has handed it back, and is handed back only by the handover that took it", async () => {
    const { broker, runCommand } = createBroker("browser-broker-held-released");
    const lease = await broker.createSessionTarget("public");
    runCommand.mockClear();
    const operation = vi.fn(async () => "ran");
    const run = () => broker.withTarget(lease, QUIET, operation);

    const handBackFirst = broker.holdTarget(lease, "sign in to the store");
    await expect(run()).rejects.toThrow(heldMessage("sign in to the store"));
    await expect(broker.withTarget(lease, OP, operation)).rejects.toThrow(heldMessage("sign in to the store"));
    expect(operation).not.toHaveBeenCalled();
    // The browser is not even probed, and a refusal does not count as a browser failure.
    expect(runCommand).not.toHaveBeenCalled();
    const health = broker.getSnapshot().public;
    expect(health).toMatchObject({ status: "ready", activeOperations: 0, queuedOperations: 0 });
    expect(health).not.toHaveProperty("lastError");
    expect(health).not.toHaveProperty("lastFailureAt");
    handBackFirst();
    await expect(run()).resolves.toBe("ran");

    // Handing back the finished first handover again must not end a later one with the same reason.
    const handBackSecond = broker.holdTarget(lease, "sign in to the store");
    handBackFirst();
    await expect(run()).rejects.toThrow(heldMessage("sign in to the store"));
    handBackSecond();
    await expect(run()).resolves.toBe("ran");
  });

  it("holds the authenticated browser too, whichever way it is reached", async () => {
    const { broker, shutdownTarget } = createBroker("browser-broker-held-authenticated");
    const lease = await broker.createSessionTarget("authenticated");
    const operation = vi.fn(async () => "ran");

    const handBack = broker.holdTarget(lease, "approve the sign-in");

    await expect(broker.withEphemeralContext("authenticated", QUIET, operation))
      .rejects.toThrow(heldMessage("approve the sign-in"));
    // The window the diagnostics page opens is the same browser.
    await expect(broker.withTarget({
      context: "authenticated",
      browserTarget: { ...lease.browserTarget, headed: true },
    }, QUIET, operation)).rejects.toThrow(heldMessage("approve the sign-in"));
    expect(operation).not.toHaveBeenCalled();
    expect(broker.getSnapshot().authenticated).toMatchObject({ status: "stopped", activeOperations: 0, queuedOperations: 0 });
    await expect(broker.withEphemeralContext("authenticated", { ...QUIET, duringHold: true }, operation))
      .resolves.toBe("ran");
    await expect(broker.withEphemeralContext("public", QUIET, operation)).resolves.toBe("ran");

    // Disposing an authenticated target closes nothing, so the user still has the browser.
    await broker.disposeSessionTarget(lease, OP);
    expect(shutdownTarget.mock.calls.map(([target]) => target.sessionName))
      .not.toContain(lease.browserTarget.sessionName);
    await expect(broker.withEphemeralContext("authenticated", QUIET, operation))
      .rejects.toThrow(heldMessage("approve the sign-in"));

    handBack();
    await expect(broker.withEphemeralContext("authenticated", QUIET, operation)).resolves.toBe("ran");
  });

  it("is nobody's once it has been closed", async () => {
    const { broker } = createBroker("browser-broker-held-disposed");
    const lease = await broker.createSessionTarget("public", { separate: true });
    const handBack = broker.holdTarget(lease, "sign in to the store");

    await broker.disposeSessionTarget(lease, OP);

    // The next browser on the profile has the same session name and is free.
    const next = await broker.createSessionTarget("public", { separate: true });
    expect(next.browserTarget.sessionName).toBe(lease.browserTarget.sessionName);
    await expect(broker.withTarget(next, QUIET, async () => "ran")).resolves.toBe("ran");

    // Handing back the browser that is gone does not hand back the one a user got since.
    broker.holdTarget(next, "solve the puzzle");
    handBack();
    await expect(broker.withTarget(next, QUIET, async () => "ran")).rejects.toThrow(heldMessage("solve the puzzle"));
  });

  it("refuses an operation that was waiting for a free place when the user took the browser", async () => {
    const { broker } = createBroker("browser-broker-held-queued-capacity", { publicConcurrency: 1 });
    const busy = await broker.createSessionTarget("public");
    const lease = await broker.createSessionTarget("public");
    const operation = vi.fn(async () => "ran");
    const running = occupy(broker, busy);
    await running.entered;

    const waiting = broker.withTarget(lease, QUIET, operation);
    const outcome = waiting.then(() => "ran", (error: unknown) => (error as Error).message);
    expect(broker.getSnapshot().public.queuedOperations).toBe(1);
    const handBack = broker.holdTarget(lease, "sign in to the store");
    running.finish();
    await running.done;

    await expect(outcome).resolves.toBe(heldMessage("sign in to the store"));
    expect(operation).not.toHaveBeenCalled();
    // The place it had waited for went back: the next operation gets it at once.
    handBack();
    await expect(broker.withTarget(lease, QUIET, operation)).resolves.toBe("ran");
    expect(broker.getSnapshot().public).toMatchObject({ activeOperations: 0, queuedOperations: 0 });
  });

  it("refuses an operation that was waiting its turn on the browser when the user took it", async () => {
    const { broker } = createBroker("browser-broker-held-queued-target");
    const lease = await broker.createSessionTarget("public");
    const operation = vi.fn(async () => "ran");
    const running = occupy(broker, lease);
    await running.entered;

    // It is behind the running operation on the same browser, as a second tool call of a chat is.
    const outcome = broker.withTarget(lease, QUIET, operation)
      .then(() => "ran", (error: unknown) => (error as Error).message);
    // One event-loop turn runs all pending promise callbacks, so it is queued by now.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const handBack = broker.holdTarget(lease, "sign in to the store");
    running.finish();
    await running.done;

    // Its turn comes while the user has the browser: running now would navigate away under them.
    await expect(outcome).resolves.toBe(heldMessage("sign in to the store"));
    expect(operation).not.toHaveBeenCalled();
    handBack();
    await expect(broker.withTarget(lease, QUIET, operation)).resolves.toBe("ran");
  });
});

describe("public profile statistics and reset", () => {
  it("takes only folders named slot-<n>, n from 1 and without a leading zero, for profiles", async () => {
    const root = makeTestDir("browser-broker-slot-names");
    const lookalikes = ["slot-", "slot-0", "slot-01", "slot-1.0", "slot-1e1", "slot--3", "slot- 7", "slot-2x"];
    for (const name of lookalikes) {
      await mkdir(join(publicRoot(root), name), { recursive: true });
      await writeFile(join(publicRoot(root), name, "Preferences"), "{}");
    }
    await mkdir(slotDir(root, 12));
    const shutdownTarget = mockShutdown();
    const removeProfile = mockRemoveProfile();
    const broker = makeBroker({ copilotHome: root, shutdownTarget, removeProfile });

    await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 1, inUse: 0 });
    // A profile there is comes before a new one in a lower slot.
    const lease = await broker.createSessionTarget("public");
    expect(lease.publicSlot).toBe(12);
    await broker.disposeSessionTarget(lease, OP);

    await expect(broker.resetPublicProfiles()).resolves.toEqual({ cleared: 1, inUse: 0 });

    expect(removeProfile.mock.calls).toEqual([[slotDir(root, 12)]]);
    for (const name of lookalikes) {
      await expect(readFile(join(publicRoot(root), name, "Preferences"), "utf-8")).resolves.toBe("{}");
    }
  });

  it("clears every profile no browser is using and leaves the others alone", async () => {
    const root = makeTestDir("browser-broker-reset");
    const shutdownTarget = mockShutdown();
    // No removeProfile: the directories are removed the way production removes them.
    const broker = makeBroker({ copilotHome: root, shutdownTarget });
    await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 0, inUse: 0 });
    await expect(broker.resetPublicProfiles()).resolves.toEqual({ cleared: 0, inUse: 0 });

    expect(await exists(publicRoot(root))).toBe(false);
    expect(shutdownTarget).not.toHaveBeenCalled();

    const authenticatedProfile = broker.getAuthenticatedTarget().profileDir;
    await mkdir(authenticatedProfile, { recursive: true });
    await writeFile(join(authenticatedProfile, "Cookies"), "signed in");
    const shared = await broker.createSessionTarget("public");
    const separate = await broker.createSessionTarget("public", { separate: true });
    const idle = [slotDir(root, 2), separateDir(root, 2)];
    for (const profileDir of [shared.browserTarget.profileDir, separate.browserTarget.profileDir, ...idle]) {
      await mkdir(join(profileDir, "Default"), { recursive: true });
      await writeFile(join(profileDir, "Default", "Cookies"), "kept");
    }

    await expect(broker.resetPublicProfiles()).resolves.toEqual({ cleared: 2, inUse: 2 });

    for (const profileDir of idle) expect(await exists(profileDir)).toBe(false);
    for (const { browserTarget } of [shared, separate]) {
      await expect(readFile(join(browserTarget.profileDir, "Default", "Cookies"), "utf-8")).resolves.toBe("kept");
    }
    await expect(readFile(join(authenticatedProfile, "Cookies"), "utf-8")).resolves.toBe("signed in");
    await expect(broker.withTarget(shared, QUIET, async () => "ran")).resolves.toBe("ran");

    // The shared browser is still open with nobody using it: it is closed and cleared.
    await broker.disposeSessionTarget(shared, OP);
    shutdownTarget.mockClear();
    await expect(broker.resetPublicProfiles()).resolves.toEqual({ cleared: 1, inUse: 1 });
    expect(closedSlots(shutdownTarget)).toEqual([1]);

    // The next browser on a cleared profile starts from nothing.
    const next = await broker.createSessionTarget("public");
    expect(next.publicSlot).toBe(1);
    expect(await readdir(next.browserTarget.profileDir)).toEqual([]);
  });

  it("checks a profile for a leftover browser before clearing it and keeps any it cannot confirm is free", async () => {
    const root = makeTestDir("browser-broker-reset-leftover");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await mkdir(join(root, "browser-profile"), { recursive: true });
    await writeFile(join(root, "browser-profile", "Cookies"), "signed in");
    for (const slot of [1, 2, 3, 4]) {
      await mkdir(slotDir(root, slot), { recursive: true });
      await writeFile(join(slotDir(root, slot), "Cookies"), `slot ${slot}`);
    }
    const events: string[] = [];
    const shutdownTarget = vi.fn<ShutdownTarget>(async (target) => {
      events.push(`close ${target.sessionName.replace(/^copilot-bridge-public-[a-f0-9]{8}-/, "public slot ")}`);
      if (slotOf(target) === 3) throw new Error("process list unavailable");
      return slotOf(target) === 2 ? shutdownLeaving(555) : successfulShutdown();
    });
    const removeProfile = vi.fn<RemoveProfile>(async (profileDir) => {
      events.push(`remove ${profileDir.slice(root.length + 1).replaceAll("\\", "/")}`);
      await rm(profileDir, { recursive: true, force: true });
    });
    // A server that has just started: it knows nothing about the profiles on disk.
    const broker = makeBroker({ copilotHome: root, shutdownTarget, removeProfile });

    await expect(broker.resetPublicProfiles()).resolves.toEqual({ cleared: 2, inUse: 2 });

    // Neither a known live browser nor an unknown process list is permission to remove its profile.
    expect(events).toEqual([
      "close public slot 1",
      "remove browser-public/slot-1",
      "close public slot 2",
      "close public slot 3",
      "close public slot 4",
      "remove browser-public/slot-4",
    ]);
    expect((await readdir(publicRoot(root))).sort()).toEqual(["slot-2", "slot-3"]);
    await expect(readFile(join(slotDir(root, 2), "Cookies"), "utf-8")).resolves.toBe("slot 2");
    await expect(readFile(join(slotDir(root, 3), "Cookies"), "utf-8")).resolves.toBe("slot 3");
    await expect(readFile(join(root, "browser-profile", "Cookies"), "utf-8")).resolves.toBe("signed in");
    await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 2, inUse: 0 });
  });

  it("retries busy profiles, counting only a profile still locked after the last attempt as in use", async () => {
    const root = makeTestDir("browser-broker-remove-busy");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const locked = slotDir(root, 1);
    const freesUp = slotDir(root, 2);
    const free = slotDir(root, 3);
    await mkdir(locked, { recursive: true });
    await mkdir(freesUp);
    await mkdir(free);
    let busyAttempts = 0;
    const removeProfile = vi.fn<RemoveProfile>(async (profileDir) => {
      if (profileDir === locked || (profileDir === freesUp && ++busyAttempts < 3)) {
        throw Object.assign(new Error("EBUSY: resource busy or locked, unlink 'lockfile'"), { code: "EBUSY" });
      }
      await rm(profileDir, { recursive: true, force: true });
    });
    const broker = makeBroker({
      copilotHome: root,
      shutdownTarget: mockShutdown(),
      removeProfile,
      profileRemoveRetryDelaysMs: [0, 0],
    });

    await expect(broker.resetPublicProfiles()).resolves.toEqual({ cleared: 2, inUse: 1 });

    expect(removeProfile.mock.calls).toEqual([
      [locked], [locked], [locked],
      [freesUp], [freesUp], [freesUp],
      [free],
    ]);
    expect(await readdir(publicRoot(root))).toEqual(["slot-1"]);
    // The profile is not left held by the reset that could not remove it.
    await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 1, inUse: 0 });
    expect((await broker.createSessionTarget("public")).publicSlot).toBe(1);
  });
});

describe("sweep of unused public profiles", () => {
  const LEGACY_MAX_AGE_MS = 6 * HOUR_MS;
  const UNUSED_SLOT_MAX_AGE_MS = 14 * DAY_MS;

  /** Stops the clock at the present, so that ages are exact and a test can move an hour ahead. */
  function freezeClock(): number {
    vi.useFakeTimers({ toFake: ["Date"] });
    return Date.now();
  }

  it("removes the throwaway profiles of earlier versions once they are six hours old", async () => {
    freezeClock();
    const root = makeTestDir("browser-broker-sweep-legacy");
    const old = await makeAgedDirectory(root, "profile-0a1b2c3d", LEGACY_MAX_AGE_MS + MINUTE_MS);
    const young = await makeAgedDirectory(root, "profile-4e5f6a7b", LEGACY_MAX_AGE_MS - MINUTE_MS);
    const shutdownTarget = mockShutdown();
    const removeProfile = mockRemoveProfile();
    const broker = makeBroker({ copilotHome: root, shutdownTarget, removeProfile });

    const lease = await broker.createSessionTarget("public");

    expect(lease.publicSlot).toBe(1);
    expect(removeProfile.mock.calls).toEqual([[old]]);
    expect(await exists(old)).toBe(false);
    await expect(readFile(join(young, "Preferences"), "utf-8")).resolves.toBe("{}");
    // No browser is looked for on a throwaway profile: only the leased one is checked.
    expect(closedSlots(shutdownTarget)).toEqual([1]);
  });

  it("removes a profile nothing has used for two weeks, after checking it for a leftover browser", async () => {
    freezeClock();
    const root = makeTestDir("browser-broker-sweep-unused");
    const unused = await makeAgedDirectory(root, "slot-5", UNUSED_SLOT_MAX_AGE_MS + MINUTE_MS);
    const recent = await makeAgedDirectory(root, "slot-6", UNUSED_SLOT_MAX_AGE_MS - MINUTE_MS);
    const events: string[] = [];
    const shutdownTarget = vi.fn<ShutdownTarget>(async (target) => {
      events.push(`close ${slotOf(target)}`);
      return successfulShutdown();
    });
    const removeProfile = vi.fn<RemoveProfile>(async (profileDir) => {
      events.push(`remove ${profileDir === unused ? "slot-5" : profileDir}`);
      await rm(profileDir, { recursive: true, force: true });
    });
    const broker = makeBroker({ copilotHome: root, shutdownTarget, removeProfile });

    const lease = await broker.createSessionTarget("public");

    expect(lease.publicSlot).toBe(6);
    expect(events).toEqual(["close 5", "remove slot-5", "close 6"]);
    expect(await exists(unused)).toBe(false);
    await expect(readFile(join(recent, "Preferences"), "utf-8")).resolves.toBe("{}");
    await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 1, inUse: 1 });
  });

  it("keeps an unused profile whose leftover browser will not die", async () => {
    freezeClock();
    const root = makeTestDir("browser-broker-sweep-stuck");
    const unused = await makeAgedDirectory(root, "slot-5", UNUSED_SLOT_MAX_AGE_MS + DAY_MS);
    const shutdownTarget = mockShutdown((slot) => (slot === 5 ? shutdownLeaving(321) : successfulShutdown()));
    const removeProfile = mockRemoveProfile();
    const broker = makeBroker({ copilotHome: root, shutdownTarget, removeProfile });

    const lease = await broker.createSessionTarget("public");

    // Checked for the sweep and for the lease, which then took a new one.
    expect(lease.publicSlot).toBe(1);
    expect(closedSlots(shutdownTarget)).toEqual([5, 5, 1]);
    expect(removeProfile).not.toHaveBeenCalled();
    await expect(readFile(join(unused, "Preferences"), "utf-8")).resolves.toBe("{}");
    // It was held only for the check.
    await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 2, inUse: 1 });
  });

  it("removes the profile of a separate browser that was left behind after six hours, but none in use", async () => {
    const startedAt = freezeClock();
    const root = makeTestDir("browser-broker-sweep-leased");
    const shutdownTarget = mockShutdown();
    const removeProfile = mockRemoveProfile();
    const broker = makeBroker({ copilotHome: root, shutdownTarget, removeProfile });
    const held = await broker.createSessionTarget("public", { separate: true });
    await setAge(held.browserTarget.profileDir, LEGACY_MAX_AGE_MS + DAY_MS);
    const left = await makeAgedDirectory(root, "slot-9", LEGACY_MAX_AGE_MS + MINUTE_MS, "browser-separate");
    vi.setSystemTime(startedAt + HOUR_MS + MINUTE_MS);

    const next = await broker.createSessionTarget("public", { separate: true });

    expect(next.publicSlot).toBe(2);
    expect(removeProfile.mock.calls).toEqual([[left]]);
    // The held profile was not checked for a leftover browser either: that would close its browser.
    expect(shutdownTarget.mock.calls.map(([target]) => slotOf(target))).toEqual([1, 9, 2]);
  });

  it("leaves everything else in the folder alone", async () => {
    freezeClock();
    const root = makeTestDir("browser-broker-sweep-other");
    const age = UNUSED_SLOT_MAX_AGE_MS + 30 * DAY_MS;
    const directories = [
      await makeAgedDirectory(root, "other", age),
      await makeAgedDirectory(root, "profiles", age),
      await makeAgedDirectory(root, "slots", age),
      await makeAgedDirectory(root, "slot-x", age),
      await makeAgedDirectory(root, "slot-", age),
      await makeAgedDirectory(root, "slot-0", age),
      await makeAgedDirectory(root, "slot-02", age),
      await makeAgedDirectory(root, "slot-1e1", age),
      await makeAgedDirectory(root, "my-profile-0a1b2c3d", age),
    ];
    const files = [join(publicRoot(root), "profile-0a1b2c3d"), join(publicRoot(root), "slot-7")];
    for (const file of files) {
      await writeFile(file, "a file");
      await setAge(file, age);
    }
    const shutdownTarget = mockShutdown();
    const removeProfile = mockRemoveProfile();
    const broker = makeBroker({ copilotHome: root, shutdownTarget, removeProfile });

    const lease = await broker.createSessionTarget("public");

    expect(lease.publicSlot).toBe(1);
    expect(removeProfile).not.toHaveBeenCalled();
    expect(closedSlots(shutdownTarget)).toEqual([1]);
    for (const directory of directories) {
      await expect(readFile(join(directory, "Preferences"), "utf-8")).resolves.toBe("{}");
    }
    for (const file of files) {
      await expect(readFile(file, "utf-8")).resolves.toBe("a file");
    }
  });

  it("sweeps at most once an hour", async () => {
    const startedAt = freezeClock();
    const root = makeTestDir("browser-broker-sweep-throttle");
    const removeProfile = mockRemoveProfile();
    const broker = makeBroker({ copilotHome: root, shutdownTarget: mockShutdown(), removeProfile });
    const age = LEGACY_MAX_AGE_MS + HOUR_MS;

    const first = await makeAgedDirectory(root, "slot-11", age, "browser-separate");
    await broker.createSessionTarget("public", { separate: true });
    expect(removeProfile.mock.calls).toEqual([[first]]);

    // Old enough from the start, yet the sweep has just run.
    const second = await makeAgedDirectory(root, "slot-12", age, "browser-separate");
    await broker.createSessionTarget("public", { separate: true });
    vi.setSystemTime(startedAt + HOUR_MS - MINUTE_MS);
    await broker.createSessionTarget("public", { separate: true });
    expect(removeProfile).toHaveBeenCalledTimes(1);
    expect(await exists(second)).toBe(true);

    vi.setSystemTime(startedAt + HOUR_MS + MINUTE_MS);
    const lease = await broker.createSessionTarget("public", { separate: true });
    expect(lease.publicSlot).toBe(4);
    expect(removeProfile.mock.calls).toEqual([[first], [second]]);
    expect(await exists(second)).toBe(false);

    // And the hour starts again.
    const third = await makeAgedDirectory(root, "slot-13", age, "browser-separate");
    vi.setSystemTime(startedAt + 2 * HOUR_MS);
    await broker.createSessionTarget("public", { separate: true });
    expect(removeProfile).toHaveBeenCalledTimes(2);
    expect(await exists(third)).toBe(true);
  });

  it("leases a profile even when an unused one cannot be removed, and removes the others", async () => {
    freezeClock();
    const root = makeTestDir("browser-broker-sweep-remove-fails");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const busyLegacy = await makeAgedDirectory(root, "profile-0000busy", LEGACY_MAX_AGE_MS + HOUR_MS);
    const legacy = await makeAgedDirectory(root, "profile-0000free", LEGACY_MAX_AGE_MS + HOUR_MS);
    const busySlot = await makeAgedDirectory(root, "slot-8", UNUSED_SLOT_MAX_AGE_MS + DAY_MS);
    const slot = await makeAgedDirectory(root, "slot-9", UNUSED_SLOT_MAX_AGE_MS + DAY_MS);
    const removeProfile = vi.fn<RemoveProfile>(async (profileDir) => {
      if (profileDir === busyLegacy || profileDir === busySlot) {
        throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      }
      await rm(profileDir, { recursive: true, force: true });
    });
    const broker = makeBroker({
      copilotHome: root,
      shutdownTarget: mockShutdown(),
      removeProfile,
      // The sweep comes round again in an hour; it does not wait on a busy folder.
      profileRemoveRetryDelaysMs: [0, 0, 0],
    });

    const lease = await broker.createSessionTarget("public");

    // A folder that could not be removed is not left held.
    expect(lease.publicSlot).toBe(8);
    // Each folder was tried once.
    expect(removeProfile).toHaveBeenCalledTimes(4);
    expect(await exists(legacy)).toBe(false);
    expect(await exists(slot)).toBe(false);
    expect(await exists(busyLegacy)).toBe(true);
    expect(await exists(busySlot)).toBe(true);
    await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 1, inUse: 1 });
  });
});
