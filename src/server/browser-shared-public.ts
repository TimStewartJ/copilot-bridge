// The public browser agents share: started when first needed, closed once unused for a while.

import type { PublicProfile, PublicProfilePool } from "./browser-public-profiles.js";
import { SharedBrowserTabs, type SharedTabGroup } from "./browser-tab-filter.js";

/** The browser would not start. Says nothing about a page. */
export class BrowserUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserUnavailableError";
  }
}

/** For whom a browser is started, for its telemetry. */
export interface BrowserStartReason {
  toolName: string;
  browserOpId: string;
  metadata?: Record<string, unknown>;
}

/** An agent's own tabs in the shared browser, until it releases them. */
export interface PublicTabs {
  profile: PublicProfile;
  group: SharedTabGroup;
  release: () => void;
}

export type OpenSharedTabs = (browserUrl: string) => Promise<Pick<SharedBrowserTabs, "closed" | "close" | "createGroup">>;

export interface SharedPublicBrowserOptions {
  profiles: PublicProfilePool;
  /** Starts a browser on the profile and answers with its DevTools address. */
  start: (profile: PublicProfile, reason: BrowserStartReason) => Promise<string>;
  /** Closes the profile's browser. False when one may still be running. */
  stop: (profile: PublicProfile) => Promise<boolean>;
  /** Sends the browser's daemon a command, as it closes the browser after long enough without. */
  keepAlive: (profile: PublicProfile) => Promise<unknown>;
  /** Removes a profile no browser should start on again. */
  discard: (slot: number, reason: BrowserStartReason) => Promise<void>;
  openTabs?: OpenSharedTabs;
  idleCloseMs?: number;
}

interface RunningBrowser {
  profile: PublicProfile;
  tabs: Awaited<ReturnType<OpenSharedTabs>>;
  keepAliveTimer: ReturnType<typeof setInterval>;
}

/** Long enough to stay open between an agent's calls, which then need no browser start. */
const IDLE_CLOSE_MS = 5 * 60_000;
/** Well within the daemon's own idle limit (PUBLIC_BROWSER_DAEMON_IDLE_TIMEOUT_MS). */
const KEEP_ALIVE_MS = 10 * 60_000;

export class SharedPublicBrowser {
  private running: RunningBrowser | undefined;
  private users = 0;
  private shutDown = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: SharedPublicBrowserOptions) {}

  /** Tabs of the caller's own, starting the browser if it is not running. */
  async openTabs(reason: BrowserStartReason): Promise<PublicTabs> {
    this.users += 1;
    clearTimeout(this.idleTimer);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.users -= 1;
      if (this.users === 0) this.closeLater();
    };
    try {
      const { profile, tabs } = await this.inTurn(() => this.ensureRunning(reason));
      return { profile, group: tabs.createGroup(), release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /** Closes the browser unless an agent has tabs in it. */
  closeIfUnused(): Promise<void> {
    return this.inTurn(async () => {
      if (this.users === 0) await this.stopRunning();
    });
  }

  /** Closes the browser for good, whoever uses it. */
  close(): Promise<void> {
    this.shutDown = true;
    clearTimeout(this.idleTimer);
    return this.inTurn(() => this.stopRunning());
  }

  private closeLater(): void {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.closeIfUnused(), this.options.idleCloseMs ?? IDLE_CLOSE_MS);
    this.idleTimer.unref?.();
  }

  /** Starting and closing take turns, so there is never a second browser on the profile. */
  private inTurn<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async ensureRunning(reason: BrowserStartReason): Promise<RunningBrowser> {
    if (this.running && !this.running.tabs.closed) return this.running;
    // A call that waited its turn would start a browser that nothing closes any more.
    if (this.shutDown) throw new Error("The Bridge is closing its public browser.");
    // It crashed or was killed; its daemon and lock files may be left.
    await this.stopRunning();

    const first = await this.startOn({}, reason);
    if (first.ok) return first.running;
    if (!(first.failure instanceof BrowserUnavailableError)) throw first.failure;
    if (first.profile.isNew) {
      // The host cannot start browsers; drop the folder or every failed call leaves one.
      await this.options.discard(first.profile.slot, reason);
      throw first.failure;
    }
    // Retry on an unused profile: failing again blames the host, starting blames the old profile.
    const second = await this.startOn({ unused: true }, reason);
    await this.options.discard(second.ok ? first.profile.slot : second.profile.slot, reason);
    if (second.ok) return second.running;
    throw first.failure;
  }

  private async startOn(
    lease: { unused?: boolean },
    reason: BrowserStartReason,
  ): Promise<{ ok: true; running: RunningBrowser } | { ok: false; profile: PublicProfile; failure: unknown }> {
    const profile = await this.options.profiles.lease(lease);
    try {
      const tabs = await (this.options.openTabs ?? SharedBrowserTabs.open)(await this.options.start(profile, reason));
      const keepAliveTimer = setInterval(() => {
        // A command would start a browser that crashed again, for nobody.
        if (!tabs.closed) void this.options.keepAlive(profile).catch(() => undefined);
      }, KEEP_ALIVE_MS);
      keepAliveTimer.unref?.();
      this.running = { profile, tabs, keepAliveTimer };
      return { ok: true, running: this.running };
    } catch (failure) {
      await this.putBack(profile);
      return { ok: false, profile, failure };
    }
  }

  private async stopRunning(): Promise<void> {
    if (!this.running) return;
    const { profile, tabs, keepAliveTimer } = this.running;
    this.running = undefined;
    clearInterval(keepAliveTimer);
    tabs.close();
    await this.putBack(profile);
  }

  private async putBack(profile: PublicProfile): Promise<void> {
    const gone = await this.options.stop(profile).catch(() => false);
    // The next lease checks an unclean profile, and takes another when its browser will not die.
    if (!gone) this.options.profiles.markUnclean(profile.slot);
    this.options.profiles.release(profile.slot);
  }
}
