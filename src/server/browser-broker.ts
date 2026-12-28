import { randomBytes, randomUUID } from "node:crypto";

import type { AuthenticatedServiceCheck } from "../shared/browser-diagnostics.js";
import type { TelemetryStore } from "./telemetry-store.js";
import {
  ab,
  browserFailureAdvice,
  browserIsGone,
  getBridgeBrowserTarget,
  safeRecordBrowserSpan,
  shutdownBridgeBrowser,
  type BrowserCommand,
  type BrowserCommandOptions,
  type BrowserCommandResult,
  type BrowserLaunchConfig,
  type BrowserTarget,
} from "./agent-browser.js";
import { localDevToolsUrl } from "./browser-devtools.js";
import { PublicProfilePool, type PublicProfile } from "./browser-public-profiles.js";
import {
  BrowserUnavailableError,
  SharedPublicBrowser,
  type BrowserStartReason,
  type OpenSharedTabs,
  type PublicTabs,
} from "./browser-shared-public.js";
import { getProcessHost } from "./process-host.js";

export type BrowserContext = "public" | "authenticated";
export type BrowserContextStatus = "stopped" | "starting" | "ready" | "degraded" | "unavailable";

export interface BrowserContextHealth {
  context: BrowserContext;
  status: BrowserContextStatus;
  activeOperations: number;
  queuedOperations: number;
  lastProbeAt?: string;
  lastSuccessAt?: string;
  lastFailureAt?: string;
  lastError?: string;
}

export interface BrowserBrokerSnapshot {
  namespace: string;
  public: BrowserContextHealth & {
    profileRoot: string;
    maxConcurrency: number;
  };
  authenticated: BrowserContextHealth & {
    profileDirectory: string;
    headed: boolean;
  };
}

export interface BrowserBrokerLease {
  context: BrowserContext;
  browserTarget: BrowserTarget;
  /** The public profile the browser runs on. Public leases only. */
  publicSlot?: number;
}

export interface PublicProfileStats {
  profiles: number;
  inUse: number;
}

export interface BrowserBrokerOperationOptions {
  toolName: string;
  browserOpId: string;
  metadata?: Record<string, unknown>;
  skipReadiness?: boolean;
  /** Part of a person's work in a held browser (see holdTarget), so it runs during the hold. */
  duringHold?: boolean;
}

export interface BrowserBrokerOptions {
  /** The Bridge's data folder. Names its browsers too, so two Bridges on a host never share one. */
  copilotHome: string;
  telemetryStore?: TelemetryStore;
  getBrowserLaunchConfig?: () => BrowserLaunchConfig;
  /** Idle close for the signed-in browser, for a Bridge nothing takes over (such as a preview). */
  authenticatedIdleTimeoutMs?: number;
  publicConcurrency?: number;
  runCommand?: (
    command: BrowserCommand,
    timeout: number | undefined,
    options: BrowserCommandOptions,
  ) => Promise<BrowserCommandResult>;
  shutdownTarget?: (
    target: BrowserTarget,
    telemetryStore?: TelemetryStore,
  ) => Promise<Awaited<ReturnType<typeof shutdownBridgeBrowser>>>;
  removeProfile?: (profileDir: string) => Promise<void>;
  profileRemoveRetryDelaysMs?: readonly number[];
  openSharedTabs?: OpenSharedTabs;
  /** How long the shared public browser stays open with nobody using it. */
  publicIdleCloseMs?: number;
}

interface MutableBrowserContextHealth {
  status: BrowserContextStatus;
  activeOperations: number;
  queuedOperations: number;
  lastProbeAt?: string;
  lastSuccessAt?: string;
  lastFailureAt?: string;
  lastError?: string;
}

const BROWSER_NAMESPACE = "copilot-bridge";
const DEFAULT_PUBLIC_CONCURRENCY = 5;
const READINESS_TIMEOUT_MS = 45_000;
const READINESS_RETRY_DELAYS_MS = [250, 750, 1_500] as const;
/** How long a browser_session handle may go unused before the Bridge closes it. */
export const BROWSER_SESSION_IDLE_TIMEOUT_MS = 30 * 60_000;
/** Backstop for browsers the Bridge lost track of, so longer than the Bridge's own limit. */
export const PUBLIC_BROWSER_DAEMON_IDLE_TIMEOUT_MS = BROWSER_SESSION_IDLE_TIMEOUT_MS + 15 * 60_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toHealth(context: BrowserContext, state: MutableBrowserContextHealth): BrowserContextHealth {
  return {
    context,
    status: state.status,
    activeOperations: state.activeOperations,
    queuedOperations: state.queuedOperations,
    ...(state.lastProbeAt ? { lastProbeAt: state.lastProbeAt } : {}),
    ...(state.lastSuccessAt ? { lastSuccessAt: state.lastSuccessAt } : {}),
    ...(state.lastFailureAt ? { lastFailureAt: state.lastFailureAt } : {}),
    ...(state.lastError ? { lastError: state.lastError } : {}),
  };
}

export class BrowserBroker {
  readonly namespace = BROWSER_NAMESPACE;

  private readonly copilotHome: string;
  private readonly authenticatedIdleTimeoutMs: number | undefined;
  private readonly telemetryStore?: TelemetryStore;
  private readonly getBrowserLaunchConfig: () => BrowserLaunchConfig;
  private readonly publicConcurrency: number;
  private readonly runCommand: NonNullable<BrowserBrokerOptions["runCommand"]>;
  private readonly shutdownTarget: NonNullable<BrowserBrokerOptions["shutdownTarget"]>;
  private readonly publicProfiles: PublicProfilePool;
  private readonly separateProfiles: PublicProfilePool;
  private readonly sharedPublic: SharedPublicBrowser;
  /** The tabs behind each public lease that has no browser of its own, by session name. */
  private readonly publicTabs = new Map<string, PublicTabs>();
  private readonly publicWaiters: Array<() => void> = [];
  /** Browsers a person is acting in, by session name, with what they were asked to do. */
  private readonly heldTargets = new Map<string, { purpose: string }>();
  private readonly holdSuccessors = new Map<string, Set<() => void>>();
  private readonly targetTails = new Map<string, Promise<void>>();
  private publicAvailable: number;
  private authenticatedTail: Promise<void> = Promise.resolve();
  private authenticatedClosing = false;
  private readonly authenticatedServiceChecks = new Map<string, AuthenticatedServiceCheck>();
  private readonly health: Record<BrowserContext, MutableBrowserContextHealth> = {
    public: {
      status: "stopped",
      activeOperations: 0,
      queuedOperations: 0,
    },
    authenticated: {
      status: "stopped",
      activeOperations: 0,
      queuedOperations: 0,
    },
  };

  constructor(options: BrowserBrokerOptions) {
    this.copilotHome = options.copilotHome;
    this.authenticatedIdleTimeoutMs = options.authenticatedIdleTimeoutMs;
    this.telemetryStore = options.telemetryStore;
    this.getBrowserLaunchConfig = options.getBrowserLaunchConfig ?? (() => ({}));
    this.publicConcurrency = options.publicConcurrency ?? DEFAULT_PUBLIC_CONCURRENCY;
    this.publicAvailable = this.publicConcurrency;
    this.runCommand = options.runCommand ?? ((command, timeout, commandOptions) =>
      ab(command, timeout, commandOptions));
    this.shutdownTarget = options.shutdownTarget ?? shutdownBridgeBrowser;
    const profileOptions = {
      copilotHome: this.copilotHome,
      daemonIdleTimeoutMs: PUBLIC_BROWSER_DAEMON_IDLE_TIMEOUT_MS,
      getBrowserLaunchConfig: this.getBrowserLaunchConfig,
      shutdownTarget: (target: BrowserTarget) => this.shutdownTarget(target, this.telemetryStore),
      removeProfile: options.removeProfile ?? ((profileDir) => getProcessHost().removeTree(profileDir)),
      removeRetryDelaysMs: options.profileRemoveRetryDelaysMs,
    };
    this.publicProfiles = new PublicProfilePool(profileOptions);
    this.separateProfiles = new PublicProfilePool({ ...profileOptions, throwaway: true });
    this.sharedPublic = new SharedPublicBrowser({
      profiles: this.publicProfiles,
      start: (profile, reason) => this.startSharedPublic(profile, reason),
      stop: async (profile) => browserIsGone(await this.shutdownTarget(profile.browserTarget, this.telemetryStore)),
      keepAlive: (profile) => this.runCommand(["get", "cdp-url"], undefined, {
        toolName: "browser_keep_alive",
        browserTarget: profile.browserTarget,
        skipRecovery: true,
      }),
      discard: (slot, reason) => this.discardPublicProfile(this.publicProfiles, slot, reason),
      openTabs: options.openSharedTabs,
      idleCloseMs: options.publicIdleCloseMs,
    });
  }

  getAuthenticatedTarget(): BrowserTarget {
    const target = getBridgeBrowserTarget(this.copilotHome, this.getBrowserLaunchConfig());
    return this.authenticatedIdleTimeoutMs === undefined ? target : { ...target, idleTimeoutMs: this.authenticatedIdleTimeoutMs };
  }

  getSnapshot(): BrowserBrokerSnapshot {
    const authenticatedTarget = this.getAuthenticatedTarget();
    return {
      namespace: this.namespace,
      public: {
        ...toHealth("public", this.health.public),
        profileRoot: this.publicProfiles.root,
        maxConcurrency: this.publicConcurrency,
      },
      authenticated: {
        ...toHealth("authenticated", this.health.authenticated),
        profileDirectory: authenticatedTarget.profileDir,
        headed: authenticatedTarget.headed === true,
      },
    };
  }

  getAuthenticatedServiceChecks(): AuthenticatedServiceCheck[] {
    return [...this.authenticatedServiceChecks.values()];
  }

  recordAuthenticatedServiceCheck(check: AuthenticatedServiceCheck): void {
    this.authenticatedServiceChecks.set(check.service, { ...check });
  }

  /** Runs one operation in tabs of its own, closed afterwards. */
  async withEphemeralContext<T>(
    context: BrowserContext,
    options: BrowserBrokerOperationOptions,
    fn: (lease: BrowserBrokerLease) => Promise<T>,
  ): Promise<T> {
    if (context === "authenticated") {
      const target = this.getAuthenticatedTarget();
      return this.withTarget({ context, browserTarget: target }, options, fn);
    }

    // Capacity first: a call that is only waiting its turn has no tabs.
    const release = await this.acquirePublic();
    try {
      const lease = await this.createSessionTarget("public", { reason: options });
      try {
        return await this.runOnTarget(lease, options, fn);
      } finally {
        await this.disposeSessionTarget(lease, options);
      }
    } finally {
      release();
    }
  }

  /** Starts the browser every public lease gets its tabs in, and finds its DevTools address. */
  private async startSharedPublic(profile: PublicProfile, reason: BrowserStartReason): Promise<string> {
    const { browserTarget, slot } = profile;
    await this.ensureReady({ context: "public", browserTarget, publicSlot: slot }, reason);
    const endpoint = await this.runCommand(["get", "cdp-url"], undefined, {
      telemetryStore: this.telemetryStore,
      toolName: reason.toolName,
      browserOpId: reason.browserOpId,
      browserTarget,
    });
    const url = endpoint.ok ? localDevToolsUrl(endpoint.data?.cdpUrl) : undefined;
    if (!url) throw new Error(`The public browser did not give its DevTools address: ${endpoint.output.slice(0, 200)}`);
    return url;
  }

  /** Removes a public profile no browser should start on again, unless it was taken meanwhile. */
  private async discardPublicProfile(profiles: PublicProfilePool, slot: number, options: BrowserStartReason): Promise<void> {
    let removed = false;
    try {
      removed = await profiles.removeIfIdle(slot);
    } catch (error) {
      console.warn(
        `[browser] Failed to remove public profile ${slot}, on which the browser does not start:`,
        error instanceof Error ? error.message : String(error),
      );
    }
    safeRecordBrowserSpan(this.telemetryStore, "browser.public.profile_reset", 0, {
      browserOpId: options.browserOpId,
      toolName: options.toolName,
      publicSlot: slot,
      removed,
    });
  }

  /** A target kept across operations. A public one has tabs of its own, or a `separate` browser. */
  async createSessionTarget(
    context: BrowserContext,
    options: { separate?: boolean; reason?: BrowserStartReason } = {},
  ): Promise<BrowserBrokerLease> {
    if (context === "authenticated") {
      return {
        context,
        browserTarget: this.getAuthenticatedTarget(),
      };
    }

    if (options.separate) {
      const { slot, browserTarget } = await this.separateProfiles.lease({ unused: true });
      return { context, publicSlot: slot, browserTarget };
    }
    const reason = options.reason ?? { toolName: "browser_session_start", browserOpId: randomUUID() };
    const tabs = await this.sharedPublic.openTabs(reason).catch((error: unknown) => {
      this.markFailure(context, error);
      throw error;
    });
    const { slot, browserTarget } = tabs.profile;
    // Never reused, as a leftover daemon would be on old tabs; short, as a socket path has it.
    const sessionName = `bridge-tabs-${randomBytes(6).toString("hex")}`;
    this.publicTabs.set(sessionName, tabs);
    return { context, publicSlot: slot, browserTarget: { ...browserTarget, sessionName, attachedTo: tabs.group.url } };
  }

  /** Closes a public lease's tabs or browser. Throws, for a retry, if its browser stays open. */
  async disposeSessionTarget(
    lease: BrowserBrokerLease,
    options: BrowserBrokerOperationOptions,
  ): Promise<void> {
    const slot = lease.publicSlot;
    if (lease.context === "authenticated" || slot === undefined) return;

    const tabs = this.publicTabs.get(lease.browserTarget.sessionName);
    if (tabs) {
      this.publicTabs.delete(lease.browserTarget.sessionName);
      this.heldTargets.delete(lease.browserTarget.sessionName);
      // The daemon first, while it can still answer. One that does not exits by itself when idle.
      await this.shutdownTarget(lease.browserTarget, this.telemetryStore).catch(() => undefined);
      await tabs.group.close();
      tabs.release();
      return;
    }

    const startedAt = Date.now();
    let shutdown: Awaited<ReturnType<typeof shutdownBridgeBrowser>> | undefined;
    let shutdownError: unknown;
    try {
      shutdown = await this.shutdownTarget(lease.browserTarget, this.telemetryStore);
    } catch (error) {
      shutdownError = error;
    }
    this.heldTargets.delete(lease.browserTarget.sessionName);
    const closed = !shutdownError && !!shutdown && browserIsGone(shutdown);
    if (closed) {
      this.separateProfiles.release(slot);
      await this.discardPublicProfile(this.separateProfiles, slot, options);
    } else {
      // The caller still holds the profile and may try again; nothing else is given it meanwhile.
      this.separateProfiles.markUnclean(slot);
    }

    safeRecordBrowserSpan(this.telemetryStore, "browser.public.cleanup", Date.now() - startedAt, {
      browserOpId: options.browserOpId,
      toolName: options.toolName,
      browserContext: lease.context,
      publicSlot: slot,
      closeOk: shutdown?.closeOk,
      remainingPids: shutdown?.remainingPids,
      shutdownOk: !shutdownError,
      ...options.metadata,
    });

    if (shutdownError) throw shutdownError;
    if (!closed) {
      throw new Error(shutdown?.remainingPids.length
        ? `Public browser processes remained after cleanup: ${shutdown.remainingPids.join(", ")}`
        : "The public browser did not confirm that it closed, and the host's processes could not be listed.");
    }
  }

  /** Lends the browser to a person until the returned fn runs; others fail fast. Throws if held. */
  holdTarget(lease: BrowserBrokerLease, purpose: string): () => void {
    const sessionName = lease.browserTarget.sessionName;
    this.assertNotHeld(lease, {});
    const hold = { purpose };
    this.heldTargets.set(sessionName, hold);
    return () => {
      if (this.heldTargets.get(sessionName) !== hold) return;
      this.heldTargets.delete(sessionName);
      const next = this.holdSuccessors.get(sessionName);
      this.holdSuccessors.delete(sessionName);
      // In the same breath, so that nothing gets at the browser in between.
      for (const take of next ?? []) take();
    };
  }

  /** Runs `take` as the current hold ends, before anything else can have the browser. */
  afterHold(lease: BrowserBrokerLease, take: () => void): () => void {
    const sessionName = lease.browserTarget.sessionName;
    const waiting = this.holdSuccessors.get(sessionName) ?? new Set<() => void>();
    waiting.add(take);
    this.holdSuccessors.set(sessionName, waiting);
    return () => {
      waiting.delete(take);
      if (waiting.size === 0 && this.holdSuccessors.get(sessionName) === waiting) this.holdSuccessors.delete(sessionName);
    };
  }

  /** What the user was given a browser for, while they have it. */
  heldFor(lease: BrowserBrokerLease): string | undefined {
    return this.heldTargets.get(lease.browserTarget.sessionName)?.purpose;
  }

  /** How many public profiles exist and how many a browser is using. */
  getPublicProfileStats(): Promise<PublicProfileStats> {
    return this.publicProfiles.stats();
  }

  /** Removes the browsing data of every public profile no browser is using. */
  async resetPublicProfiles(): Promise<{ cleared: number; inUse: number }> {
    await this.sharedPublic.closeIfUnused();
    const [shared, separate] = [await this.publicProfiles.reset(), await this.separateProfiles.reset()];
    const result = { cleared: shared.cleared + separate.cleared, inUse: shared.inUse + separate.inUse };
    safeRecordBrowserSpan(this.telemetryStore, "browser.public.reset", 0, result);
    return result;
  }

  /** Closes the public browser agents share, when the Bridge or a script is done. */
  shutdownPublic(): Promise<void> {
    return this.sharedPublic.close();
  }

  async withTarget<T>(
    lease: BrowserBrokerLease,
    options: BrowserBrokerOperationOptions,
    fn: (lease: BrowserBrokerLease) => Promise<T>,
  ): Promise<T> {
    this.assertNotHeld(lease, options);
    const release = lease.context === "authenticated"
      ? await this.acquireAuthenticated()
      : await this.acquirePublic();
    try {
      return await this.runOnTarget(lease, options, fn);
    } finally {
      release();
    }
  }

  private assertNotHeld(lease: BrowserBrokerLease, options: { duringHold?: boolean }): void {
    const hold = options.duringHold ? undefined : this.heldTargets.get(lease.browserTarget.sessionName);
    if (!hold) return;
    throw new Error(
      `The user has this browser right now (${hold.purpose}). Try again after they hand it back.`,
    );
  }

  /** Runs an operation on a target whose context capacity the caller already holds. */
  private async runOnTarget<T>(
    lease: BrowserBrokerLease,
    options: BrowserBrokerOperationOptions,
    fn: (lease: BrowserBrokerLease) => Promise<T>,
  ): Promise<T> {
    const releaseTarget = await this.acquireTarget(lease.browserTarget.sessionName);
    try {
      // Checked after taking the target: it may have been handed to the user while this waited.
      this.assertNotHeld(lease, options);
      if (this.publicTabs.get(lease.browserTarget.sessionName)?.group.closed) {
        throw new Error("The public browser closed, and this session's tabs with it. Start a new browser session.");
      }
    } catch (error) {
      releaseTarget();
      throw error;
    }
    const state = this.health[lease.context];
    state.activeOperations += 1;
    try {
      if (!options.skipReadiness) {
        await this.ensureReady(lease, options);
      } else if (state.status !== "ready") {
        state.status = "starting";
      }
      const value = await fn(lease);
      if (options.skipReadiness) {
        state.lastSuccessAt = new Date().toISOString();
        state.lastError = undefined;
      } else {
        this.markSuccess(lease.context);
      }
      return value;
    } catch (error) {
      this.markFailure(lease.context, error);
      throw error;
    } finally {
      state.activeOperations = Math.max(0, state.activeOperations - 1);
      releaseTarget();
    }
  }

  /** Starts a browser of the context and reports its health; `inBrowser` runs once it is up. */
  async probe(
    context: BrowserContext,
    inBrowser: (lease: BrowserBrokerLease) => Promise<unknown> = async () => undefined,
  ): Promise<BrowserContextHealth> {
    const browserOpId = randomUUID();
    try {
      await this.withEphemeralContext(context, {
        toolName: "browser_diagnostics_probe",
        browserOpId,
      }, inBrowser);
    } catch {
      // The health state carries the exact failure for diagnostics.
    }
    return toHealth(context, this.health[context]);
  }

  async shutdownAuthenticated(headed = false): Promise<Awaited<ReturnType<typeof shutdownBridgeBrowser>>> {
    if (this.authenticatedClosing) {
      throw new Error("Authenticated browser shutdown is already in progress");
    }
    this.authenticatedClosing = true;
    const release = await this.acquireAuthenticated(true);
    try {
      const target = this.getAuthenticatedTarget();
      const result = await this.shutdownTarget(
        headed ? { ...target, headed: true } : target,
        this.telemetryStore,
      );
      const state = this.health.authenticated;
      if (result.ok) {
        state.status = "stopped";
        state.lastProbeAt = undefined;
        state.lastError = undefined;
      } else {
        state.status = "degraded";
        state.lastFailureAt = new Date().toISOString();
        state.lastError = result.outputSummary ?? result.failureCode ?? "Authenticated browser shutdown failed";
      }
      return result;
    } finally {
      release();
      this.authenticatedClosing = false;
    }
  }

  private async ensureReady(
    lease: BrowserBrokerLease,
    options: BrowserStartReason,
  ): Promise<void> {
    const state = this.health[lease.context];
    state.status = "starting";
    state.lastProbeAt = new Date().toISOString();
    const startedAt = Date.now();
    let lastOutput = "";

    for (let attempt = 0; attempt <= READINESS_RETRY_DELAYS_MS.length; attempt++) {
      if (attempt > 0) {
        await delay(READINESS_RETRY_DELAYS_MS[attempt - 1]);
      }
      const commandOptions: BrowserCommandOptions = {
        telemetryStore: this.telemetryStore,
        toolName: options.toolName,
        browserOpId: options.browserOpId,
        browserTarget: lease.browserTarget,
        metadata: {
          browserContext: lease.context,
          publicSlot: lease.publicSlot,
          readinessAttempt: attempt + 1,
          ...options.metadata,
        },
      };
      // Not URL or title: they run page JS, which a modal pauses, locking the caller out of it.
      const first = await this.runCommand(["tab", "list"], READINESS_TIMEOUT_MS, commandOptions);
      if (!first.ok) {
        lastOutput = first.output;
        continue;
      }
      const second = await this.runCommand(["dialog", "status"], READINESS_TIMEOUT_MS, commandOptions);
      if (!second.ok) {
        lastOutput = second.output;
        continue;
      }

      state.status = "ready";
      state.lastSuccessAt = new Date().toISOString();
      state.lastError = undefined;
      safeRecordBrowserSpan(this.telemetryStore, "browser.broker.readiness", Date.now() - startedAt, {
        browserOpId: options.browserOpId,
        toolName: options.toolName,
        browserContext: lease.context,
        publicSlot: lease.publicSlot,
        success: true,
        attempts: attempt + 1,
        ...options.metadata,
      });
      return;
    }

    const message = browserFailureAdvice(lastOutput)
      ?? (lastOutput.trim() || "agent-browser did not complete the readiness handshake");
    state.status = "unavailable";
    state.lastFailureAt = new Date().toISOString();
    state.lastError = message.slice(0, 500);
    safeRecordBrowserSpan(this.telemetryStore, "browser.broker.readiness", Date.now() - startedAt, {
      browserOpId: options.browserOpId,
      toolName: options.toolName,
      browserContext: lease.context,
      publicSlot: lease.publicSlot,
      success: false,
      error: state.lastError,
      ...options.metadata,
    });
    throw new BrowserUnavailableError(`Browser ${lease.context} context is unavailable: ${message.slice(0, 300)}`);
  }

  private markSuccess(context: BrowserContext): void {
    const state = this.health[context];
    state.status = "ready";
    state.lastSuccessAt = new Date().toISOString();
    state.lastError = undefined;
  }

  private markFailure(context: BrowserContext, error: unknown): void {
    const state = this.health[context];
    if (state.status !== "unavailable") state.status = "degraded";
    state.lastFailureAt = new Date().toISOString();
    state.lastError = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  }

  private async acquireAuthenticated(allowClosing = false): Promise<() => void> {
    const state = this.health.authenticated;
    const rejectedForClosing = this.authenticatedClosing && !allowClosing;
    state.queuedOperations += 1;
    const previous = this.authenticatedTail;
    let releaseQueue!: () => void;
    this.authenticatedTail = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    await previous;
    state.queuedOperations = Math.max(0, state.queuedOperations - 1);
    if (rejectedForClosing || (this.authenticatedClosing && !allowClosing)) {
      releaseQueue();
      throw new Error("Authenticated browser is closing");
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseQueue();
    };
  }

  private async acquireTarget(sessionName: string): Promise<() => void> {
    const previous = this.targetTails.get(sessionName) ?? Promise.resolve();
    let releaseQueue!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    this.targetTails.set(sessionName, current);
    await previous.catch(() => undefined);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      releaseQueue();
      if (this.targetTails.get(sessionName) === current) {
        this.targetTails.delete(sessionName);
      }
    };
  }

  private async acquirePublic(): Promise<() => void> {
    const state = this.health.public;
    if (this.publicAvailable <= 0) {
      state.queuedOperations += 1;
      await new Promise<void>((resolve) => this.publicWaiters.push(resolve));
      state.queuedOperations = Math.max(0, state.queuedOperations - 1);
    } else {
      this.publicAvailable -= 1;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const waiter = this.publicWaiters.shift();
      if (waiter) {
        waiter();
      } else {
        this.publicAvailable = Math.min(this.publicConcurrency, this.publicAvailable + 1);
      }
    };
  }
}
