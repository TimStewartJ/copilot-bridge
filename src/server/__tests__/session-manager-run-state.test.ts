import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeRestartState } from "../restart-state.js";
import { SessionManager } from "../session-manager.js";
import { AUTOMATIC_ANSWERS, unshowableQuestionAnswer } from "../../shared/automatic-answer.js";
import { peerDelivery } from "../peer-message.js";
import { createDeferredPromptStore } from "../deferred-prompt-store.js";
import { PROVIDER_RETRY_DELAY_MS, PROVIDER_RETRY_PROMPT } from "../session-provider-retry.js";
import {
  CUSTOM_CONTINUATION_SOURCE, CustomAutopilotApplyError, customContinuationPrompt, isCustomContinuationMessage,
} from "../custom-autopilot.js";
import { MAX_IDLE_PASSES, type SendMode } from "../../shared/send-mode.js";

import { BrowserBroker } from "../browser-broker.js";
import { BrowserSessionStore } from "../browser-session-store.js";
import { createEventBusRegistry } from "../event-bus.js";
import { transformEventsToMessages } from "../event-transform.js";
import { createSessionTitlesStore } from "../session-titles.js";
import { createSessionMetaStore } from "../session-meta-store.js";
import { createTelemetryStore } from "../telemetry-store.js";
import { createSessionContextStore } from "../session-context-store.js";
import { sendChatMessage } from "../chat-message-delivery.js";
import { createChatMessageIdStore } from "../chat-message-id-store.js";
import { createUnsentMessageStore } from "../unsent-message-store.js";
import type { AgentSession } from "../agent-backend/index.js";
import type { TelemetryStore } from "../telemetry-store.js";
import type { RuntimePaths } from "../runtime-paths.js";
import { createDeferredPromptRunner } from "../deferred-prompt-runner.js";
import { createHelmStore } from "../helm/helm-store.js";
import { prepareChatTriggerGeneration } from "../triggers/retirement.js";
import { setupTestDb, createTestBus, makeAgentSessionStub, makeTestDir, makeTestRuntimePaths } from "./helpers.js";

// Captured before any test fakes timers: real file I/O only finishes on the real event loop.
const realSetImmediate = setImmediate;

describe("SessionManager run state", () => {
  function createManager(opts: {
    copilotHome?: string;
    runtimePaths?: RuntimePaths;
    telemetry?: boolean;
    browserSessionStore?: BrowserSessionStore;
    settingsStore?: {
      getMcpServers: () => Record<string, never>;
      getSettings: () => { mcpServers: Record<string, never> };
    };
  } = {}) {
    const db = setupTestDb();
    const telemetryStore = opts.telemetry ? createTelemetryStore(db) : undefined;
    const sessionContextStore = createSessionContextStore(db);
    const globalBus = createTestBus();
    const eventBusRegistry = createEventBusRegistry();
    const runtimePaths = opts.runtimePaths ?? makeTestRuntimePaths(
      "run-state-manager",
      opts.copilotHome ? { copilotHome: opts.copilotHome } : {},
    );
    const copilotHome = opts.copilotHome ?? runtimePaths.copilotHome;

    const sessionMetaStore = createSessionMetaStore(db);
    const chatMessageIdStore = createChatMessageIdStore(db);
    const unsentMessageStore = createUnsentMessageStore(db);
    const manager = new SessionManager({
      globalBus,
      eventBusRegistry,
      sessionTitles: createSessionTitlesStore(db),
      deferredPromptStore: createDeferredPromptStore(db),
      sessionMetaStore,
      chatGeneration: prepareChatTriggerGeneration(db),
      chatMessageIdStore,
      unsentMessageStore,
      taskStore: {
        findTaskBySessionId: vi.fn().mockReturnValue(null),
      } as any,
      settingsStore: (opts.settingsStore ?? {
        getMcpServers: () => ({}),
        getSettings: () => ({ mcpServers: {} }),
      }) as any,
      config: { sessionMcpServers: {} },
      telemetryStore,
      sessionContextStore,
      browserSessionStore: opts.browserSessionStore,
      clientEnv: runtimePaths.env,
      copilotHome,
      runtimePaths,
    }) as any;

    return {
      manager,
      globalBus,
      eventBusRegistry,
      db,
      telemetryStore,
      sessionContextStore,
      sessionMetaStore,
      chatMessageIdStore,
      unsentMessageStore,
      copilotHome,
    };
  }

  function writeSessionEvents(copilotHome: string | undefined, sessionId: string, events: unknown[]): void {
    if (!copilotHome) throw new Error("test manager has no copilotHome");
    const dir = join(copilotHome, "session-state", sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "events.jsonl"), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
  }

  function makeSession() {
    const handlers: Array<(event: any) => void> = [];
    const pendingUserInputs: any[] = [];
    const pendingElicitations: any[] = [];
    let releaseSend: (() => void) | undefined;
    const session = makeAgentSessionStub({
      setSendMode: vi.fn().mockResolvedValue(undefined),
      on: vi.fn((cb: (event: any) => void) => {
        handlers.push(cb);
        return vi.fn(() => {
          const idx = handlers.indexOf(cb);
          if (idx !== -1) handlers.splice(idx, 1);
        });
      }),
      send: vi.fn(async (): Promise<unknown> => {
        await new Promise<void>((resolve) => {
          releaseSend = resolve;
        });
        return undefined;
      }),
      invokeSlashCommand: vi.fn(),
      listSlashCommands: vi.fn(),
      // `undefined`: the runtime cannot say what it is doing, so the watchdog leaves the run be.
      getActivity: vi.fn(async (): Promise<{ processing: boolean } | undefined> => undefined),
      listTasks: vi.fn(async (): Promise<{ tasks: any[] }> => ({ tasks: [] })),
      abort: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
      respondToUserInput: vi.fn(async (requestId: string) => {
        const index = pendingUserInputs.findIndex((request) => request.requestId === requestId);
        if (index < 0) return false;
        pendingUserInputs.splice(index, 1);
        return true;
      }),
      tryRespondToElicitation: vi.fn(async (requestId: string) => {
        const index = pendingElicitations.findIndex((request) => request.requestId === requestId);
        if (index < 0) return false;
        pendingElicitations.splice(index, 1);
        return true;
      }),
    });
    const getHandler = () => {
      if (handlers.length === 0) return undefined;
      return (event: any) => {
        for (const handler of [...handlers]) {
          handler(event);
        }
      };
    };
    const getReleaseSend = () => releaseSend;
    return {
      session,
      getHandler,
      getReleaseSend,
      pendingUserInputs,
      pendingElicitations,
    };
  }

  async function flushMicrotasks() {
    // 80 rounds: enough to drain the agent-registry reap the resume path awaits.
    for (let i = 0; i < 80; i++) await Promise.resolve();
  }

  function latestSpanMetadata(telemetryStore: TelemetryStore | undefined, name: string, sessionId: string): Record<string, unknown> {
    expect(telemetryStore).toBeDefined();
    const [span] = telemetryStore!.querySpans({ name, sessionId, limit: 10 });
    expect(span).toBeDefined();
    return span.metadata ?? {};
  }

  /** Starts a run whose prompt the runtime accepted, logging under a temp Copilot home. */
  async function startDeliveredRun(name: string, mode?: SendMode, requestId?: string) {
    const created = createManager({ copilotHome: makeTestDir(name), telemetry: true });
    const made = makeSession();
    if (requestId) made.session.send.mockResolvedValueOnce(requestId);
    created.manager.backend = { resumeSession: vi.fn().mockResolvedValue(made.session) };
    const sessionId = `session-${name}`;
    const bus = created.eventBusRegistry.getOrCreateBus(sessionId);
    created.manager.startWork(sessionId, "hello", undefined, { mode });
    await flushMicrotasks();
    made.getReleaseSend()?.();
    await flushMicrotasks();
    return { ...created, ...made, sessionId, bus, startedAt: Date.now() };
  }

  function at(run: { startedAt: number }, offsetMs: number): string {
    return new Date(run.startedAt + offsetMs).toISOString();
  }

  // Alternate real I/O and fake-clock steps; reset the date each step so load can't age the tick.
  async function settleWatchdog(manager: any, sessionId: string): Promise<void> {
    const now = Date.now();
    let settled = false;
    const idle = manager.waitForSessionWatchdogIdle(sessionId).then(() => {
      settled = true;
    });
    while (!settled) {
      await new Promise<void>((resolve) => realSetImmediate(resolve));
      await vi.advanceTimersByTimeAsync(1_000);
      vi.setSystemTime(now);
    }
    await idle;
    await flushMicrotasks();
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {

    vi.useRealTimers();
  });

  function recordRetryPrompt(run: Awaited<ReturnType<typeof startDeliveredRun>>) {
    run.getHandler()?.({
      id: "recorded-user-prompt", type: "user.message", timestamp: at(run, 0),
      data: { content: "hello" },
    });
  }

  function internalError(run: Awaited<ReturnType<typeof startDeliveredRun>>, id = "provider-error") {
    return {
      id, type: "session.error", timestamp: new Date().toISOString(),
      data: { statusCode: 400, message: "Execution failed: 400 internal server error", providerCallId: "request-1" },
    };
  }

  /** One Custom Autopilot pass in the order the runtime reports it, running `tools` tools. */
  async function customPass(
    run: Awaited<ReturnType<typeof startDeliveredRun>>,
    id: string,
    { charge = 0, tools = 1 }: { charge?: number; tools?: number } = {},
  ) {
    const emit = run.getHandler()!;
    emit({ id: `user-${id}`, type: "user.message", data: { content: "" } });
    emit({ type: "assistant.turn_start", data: { turnId: id } });
    const usage = { type: "assistant.usage", id: `usage-${id}`, data: { copilotUsage: { totalNanoAiu: charge } } };
    emit(usage);
    emit(usage);
    for (let i = 0; i < tools; i++) {
      emit({ type: "tool.execution_start", data: { toolCallId: `${id}-tool-${i}`, toolName: "bash" } });
      emit({ type: "tool.execution_complete", data: { toolCallId: `${id}-tool-${i}`, success: true } });
    }
    emit({ type: "tool.execution_start", data: { toolCallId: `${id}-done`, toolName: "task_complete" } });
    emit({ type: "session.task_complete", data: {} });
    emit({ type: "assistant.turn_end", data: {} });
    emit({ type: "session.autopilot_stopped", data: { reason: "task_complete" } });
    emit({ type: "assistant.idle", data: {} });
    emit({ type: "session.idle", data: {} });
    emit({ type: "session.idle", data: {} });
    await flushMicrotasks();
    run.getReleaseSend()?.();
    await flushMicrotasks();
  }

  /** The prompt of the latest keep-going pass Bridge sent. */
  function lastNudge(run: Awaited<ReturnType<typeof startDeliveredRun>>): string | undefined {
    const args = run.session.send.mock.lastCall as Array<{ displayPrompt?: string }> | undefined;
    return args?.[0]?.displayPrompt;
  }

  it.each([undefined, 2])("continues to the time minimum with a spend floor of %s", async (minAiCredits) => {
    const run = await startDeliveredRun("minimums", { kind: "custom-autopilot", minMinutes: 0.1, minAiCredits });
    await customPass(run, "one", { charge: 1_000_000_000 });
    expect(run.session.send).toHaveBeenCalledTimes(2);
    const nudge: unknown = (run.session.send.mock.lastCall as unknown[] | undefined)?.[0];
    expect(nudge).toMatchObject({ source: CUSTOM_CONTINUATION_SOURCE });
    expect(isCustomContinuationMessage({ type: "user.message", data: nudge })).toBe(true);
    expect(run.bus.getSnapshot().customAutopilot).toMatchObject({ continuations: 1 });
    await customPass(run, "two", { charge: 1_000_000_000 });
    expect(run.session.send).toHaveBeenCalledTimes(3);
    expect(lastNudge(run)).toBe(customContinuationPrompt(1));
    await vi.advanceTimersByTimeAsync(6_000);
    await customPass(run, "three");
    expect(run.session.send).toHaveBeenCalledTimes(3);
    expect(run.bus.getTerminalState().terminalType).toBe("done");
    expect(run.manager.getSessionRunState(run.sessionId)).toBe("idle");
    run.manager.startWork(run.sessionId, "A new prompt");
    await flushMicrotasks();
    run.getReleaseSend()?.();
    await flushMicrotasks();
    await customPass(run, "next");
    expect(run.session.send).toHaveBeenCalledTimes(4);
    expect(run.eventBusRegistry.getBus(run.sessionId)?.getSnapshot().runMode).toBe("interactive");
  });

  it("keeps a plain Autopilot run going once minimums are applied mid-run", async () => {
    const run = await startDeliveredRun("minimum-applied", "autopilot");
    const minimums = { kind: "custom-autopilot", minMinutes: 30 } as const;
    run.manager.applyCustomAutopilot(run.sessionId, run.bus.getSnapshot().runId, minimums);
    expect(run.bus.getSnapshot()).toMatchObject({ runMode: minimums, customAutopilot: { continuations: 0 } });
    await customPass(run, "one");
    expect(run.session.send).toHaveBeenCalledTimes(2);
    expect(lastNudge(run)).toBe(customContinuationPrompt(0));
    expect(run.bus.getTerminalState().complete).toBe(false);
  });

  it("does not treat a stale stop or lack of progress as successful Persistent completion", async () => {
    const run = await startDeliveredRun("persistent-stop", { kind: "persistent" }, "root");
    const emit = run.getHandler()!;
    emit({ id: "journal", type: "user.message", data: { content: "review", messageId: "root" } });
    emit({ type: "assistant.turn_start", data: { turnId: "first" } });
    emit({ type: "assistant.turn_end", data: {} });
    emit({ type: "session.idle", data: { mode: "autopilot" } });
    emit({ type: "session.autopilot_stopped", data: { reason: "task_complete", requestId: "journal" } });
    expect(run.bus.getTerminalState().complete).toBe(false);
    emit({ type: "session.autopilot_stopped", data: { reason: "no_progress", requestId: "root" } });
    expect(run.bus.getTerminalState().terminalType).toBe("error");
    expect(run.session.send).toHaveBeenCalledTimes(1);
  });

  it("fences a late Stop until its handle settles, even when the turn already ended", async () => {
    const run = await startDeliveredRun("persistent-pending-stop", { kind: "persistent" }, "root");
    let release!: () => void;
    run.session.abort.mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
    const stopping = run.manager.abortSession(run.sessionId);
    run.getHandler()!({ type: "session.autopilot_stopped", data: { requestId: "root", reason: "aborted" } });
    await flushMicrotasks();
    expect(() => run.manager.startWork(run.sessionId, "Second")).toThrow("Stop is still pending");
    const notify = vi.fn();
    run.globalBus.subscribe(notify);
    release();
    await stopping;
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ type: "sessions:changed", sessionId: run.sessionId }));
    expect(run.bus.getTerminalState().terminalType).toBe("aborted");
  });

  it("never restarts Autopilot when completion beats a pending mode switch", async () => {
    const run = await startDeliveredRun("persistent-upgrade", "autopilot", "first");
    const change = () => run.manager.applyCustomAutopilot(run.sessionId, run.bus.getSnapshot().runId, { kind: "persistent" });
    const pending = change();
    expect(change()).toBe(pending);
    expect(run.bus.getSnapshot().runMode).toBe("autopilot");
    const rejected = expect(pending).rejects.toThrow(CustomAutopilotApplyError);
    await customPass(run, "done");
    await rejected;
    expect(run.session.send).toHaveBeenCalledTimes(1);
  });

  it.each(["failed", "child"])("interrupts after a %s completion when the root stop is lost", async (kind) => {
    const run = await startDeliveredRun("persistent-lost", { kind: "persistent" }, "root");
    const emit = run.getHandler()!;
    run.session.getActivity.mockResolvedValue({ processing: false });
    emit({ type: "assistant.turn_start", data: { turnId: "a" } });
    const actor = kind === "child" ? { agentId: "worker" } : {};
    emit({ ...actor, type: "tool.execution_start", data: {
      toolName: "task_complete", toolCallId: "t", arguments: { summary: "Example" },
    } });
    emit({ ...actor, type: "tool.execution_complete", data: { toolCallId: "t", success: kind === "child" } });
    emit({ type: "assistant.turn_end", data: { turnId: "a" } });
    emit({ type: "session.idle", data: {} });
    expect(run.bus.getTerminalState().complete).toBe(false);
    await settleWatchdog(run.manager, run.sessionId);
    expect(run.bus.getSnapshot().runNotice).toMatchObject({ kind: "interrupted", retryRunId: run.bus.getSnapshot().runId });
    expect(run.session.send).toHaveBeenCalledTimes(1);
  });

  it("refuses minimums for another run, an interactive run, or a run being stopped", async () => {
    const minimums = { kind: "custom-autopilot", minMinutes: 30 } as const;
    const interactive = await startDeliveredRun("minimum-interactive", "interactive");
    expect(() => interactive.manager.applyCustomAutopilot(
      interactive.sessionId, interactive.bus.getSnapshot().runId, minimums,
    )).toThrow(CustomAutopilotApplyError);

    const run = await startDeliveredRun("minimum-stale-run", "autopilot");
    expect(() => run.manager.applyCustomAutopilot(run.sessionId, "an-earlier-run", minimums))
      .toThrow(CustomAutopilotApplyError);
    run.session.abort.mockImplementation(() => new Promise(() => {}));
    void run.manager.abortSession(run.sessionId);
    expect(() => run.manager.applyCustomAutopilot(run.sessionId, run.bus.getSnapshot().runId, minimums))
      .toThrow(CustomAutopilotApplyError);
  });

  it("ends a run the runtime aborted", async () => {
    const run = await startDeliveredRun("minimum-runtime-abort", { kind: "custom-autopilot", minMinutes: 30 });
    const emit = run.getHandler()!;
    emit({ type: "assistant.turn_start", data: { turnId: "a" } });
    emit({ type: "assistant.turn_end", data: {} });
    emit({ type: "session.idle", data: { aborted: true } });
    await flushMicrotasks();
    expect(run.session.send).toHaveBeenCalledTimes(1);
    expect(run.bus.getTerminalState().terminalType).toBe("aborted");
  });

  it("ends as done once the agent stops without a tool five times in a row, counting again after real work", async () => {
    const run = await startDeliveredRun("minimum-idle-passes", { kind: "custom-autopilot", minMinutes: 30 });
    for (let i = 1; i < MAX_IDLE_PASSES; i++) await customPass(run, `idle-${i}`, { tools: 0 });
    await customPass(run, "work");
    for (let i = 1; i < MAX_IDLE_PASSES; i++) await customPass(run, `again-${i}`, { tools: 0 });
    expect(run.session.send).toHaveBeenCalledTimes(2 * MAX_IDLE_PASSES);
    expect(run.bus.getTerminalState().complete).toBe(false);
    await customPass(run, "last", { tools: 0 });
    expect(run.session.send).toHaveBeenCalledTimes(2 * MAX_IDLE_PASSES);
    expect(run.bus.getTerminalState().terminalType).toBe("done");
  });

  it("counts a sub-agent's spend toward the minimum only when this run started that sub-agent", async () => {
    const run = await startDeliveredRun("minimum-foreign-child", { kind: "custom-autopilot", minAiCredits: 3 });
    run.getHandler()!({
      type: "assistant.usage", id: "foreign",
      data: { interactionType: "conversation-subagent", copilotUsage: { totalNanoAiu: 3_000_000_000 } },
    });
    await customPass(run, "one", { charge: 1_000_000_000 });
    expect(run.session.send).toHaveBeenCalledTimes(2);
    expect(run.bus.getTerminalState().complete).toBe(false);
  });

  it("retries a provider error on a later pass once, then keeps going to the minimum", async () => {
    const run = await startDeliveredRun("minimum-later-retry", { kind: "custom-autopilot", minMinutes: 30 });
    run.session.getActivity.mockResolvedValue({ processing: false });
    recordRetryPrompt(run);
    await customPass(run, "one");
    expect(run.session.send).toHaveBeenCalledTimes(2);
    run.getHandler()!(internalError(run));
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS);
    await flushMicrotasks();
    expect(run.session.send).toHaveBeenCalledTimes(3);
    expect(run.session.send).toHaveBeenLastCalledWith({ prompt: PROVIDER_RETRY_PROMPT, source: "system" });
    await customPass(run, "retried");
    // After a retry the watchdog's idle answer ends the pass; its file reads need real turns too.
    for (let second = 0; second < 300 && run.session.send.mock.calls.length < 4; second++) {
      await new Promise<void>((resolve) => realSetImmediate(resolve));
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(run.session.send).toHaveBeenCalledTimes(4);
    expect(lastNudge(run)).toBe(customContinuationPrompt(1));
    expect(run.bus.getTerminalState().complete).toBe(false);
  });

  it("keeps going after one pass with no reported spend and stops with a reason after two", async () => {
    const run = await startDeliveredRun("minimum-unbilled", { kind: "custom-autopilot", minAiCredits: 2 });
    await customPass(run, "one");
    expect(run.session.send).toHaveBeenCalledTimes(2);
    await customPass(run, "two");
    expect(run.session.send).toHaveBeenCalledTimes(2);
    expect(run.bus.getTerminalState().terminalType).toBe("error");
  });

  it.each(["stop", "error"])("does not start a minimum-spend continuation after %s", async (ending) => {
    const run = await startDeliveredRun("minimum-stop", { kind: "custom-autopilot", minAiCredits: 2 });
    const emit = run.getHandler()!;
    emit({ type: "assistant.turn_start", data: { turnId: "a" } });
    emit({ type: "assistant.usage", id: "paid", data: { copilotUsage: { totalNanoAiu: 1_000_000 } } });
    if (ending === "stop") {
      const stopped = run.manager.abortSession(run.sessionId);
      await flushMicrotasks();
      emit({ type: "abort", data: { reason: "user initiated" } });
      await stopped;
    } else {
      emit(internalError(run));
    }
    emit({ type: "assistant.turn_end", data: {} });
    emit({ type: "session.idle", data: {} });
    await flushMicrotasks();
    expect(run.session.send).toHaveBeenCalledTimes(1);
    expect(run.bus.getTerminalState().terminalType).toBe(ending === "stop" ? "aborted" : "error");
  });

  it("does not retry a provider error that lands while Stop is on its way", async () => {
    const run = await startDeliveredRun("minimum-stop-retry", { kind: "custom-autopilot", minMinutes: 30 });
    run.session.getActivity.mockResolvedValue({ processing: false });
    recordRetryPrompt(run);
    run.session.abort.mockImplementation(() => new Promise(() => {}));
    const stopped = run.manager.abortSession(run.sessionId);
    run.getHandler()?.(internalError(run));
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS + 3_000);
    await flushMicrotasks();
    expect(run.session.send).toHaveBeenCalledTimes(1);
    void stopped;
  });

  it("waits exactly five seconds, continues once without attachments, and preserves mode", async () => {
    const run = await startDeliveredRun("provider-retry");
    recordRetryPrompt(run);
    run.manager.sessionRunner.agentModes.set(run.sessionId, "autopilot");
    run.session.getActivity.mockResolvedValue({ processing: false });
    const runId = run.bus.getSnapshot().runId;
    run.getHandler()?.(internalError(run));
    run.getHandler()?.({ type: "session.idle", data: {} });
    expect(run.bus.getSnapshot()).toMatchObject({
      complete: false, runId, providerRetry: { phase: "waiting" },
    });
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS - 1);
    expect(run.session.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(run.session.send).toHaveBeenCalledTimes(2);
    expect(run.session.send).toHaveBeenLastCalledWith({ prompt: PROVIDER_RETRY_PROMPT, source: "system" });
    expect(run.session.setSendMode).toHaveBeenLastCalledWith({ mode: "autopilot" });
    run.getReleaseSend()?.();
    run.getHandler()?.(internalError(run, "second-error"));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS * 2);
    expect(run.session.send).toHaveBeenCalledTimes(2);
    expect(run.bus.getTerminalState()).toMatchObject({ terminalType: "error", runId });
    expect(run.bus.getSnapshot().providerRetry).toBeUndefined();
    expect(run.sessionMetaStore.getTerminalOverlay(run.sessionId)?.notice?.retryRunId).toBe(runId);
    expect(latestSpanMetadata(run.telemetryStore, "session.run.complete", run.sessionId)).toMatchObject({
      completionStatus: "error", providerRetryCount: 1, statusCode: 400,
    });
  });

  it("Stop cancels the cooldown immediately without waiting for an SDK abort", async () => {
    const run = await startDeliveredRun("provider-retry-stop");
    recordRetryPrompt(run);
    run.getHandler()?.(internalError(run));
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS - 1);
    await run.manager.abortSession(run.sessionId);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS * 2);
    expect(run.session.send).toHaveBeenCalledTimes(1);
    expect(run.session.abort).not.toHaveBeenCalled();
    expect(run.bus.getTerminalState().terminalType).toBe("aborted");
    expect(run.manager.getSessionRunState(run.sessionId)).toBe("idle");
  });

  it("finishes a successful retry only after confirming runtime idle against the new attempt", async () => {
    const run = await startDeliveredRun("provider-success");
    recordRetryPrompt(run);
    run.session.getActivity.mockResolvedValue({ processing: false });
    run.getHandler()?.(internalError(run));
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS);
    run.session.getActivity.mockResolvedValue({ processing: true });
    run.getReleaseSend()?.();
    await flushMicrotasks();
    await run.manager.waitForSessionWatchdogIdle(run.sessionId);
    const timestamp = new Date().toISOString();
    const events = [
      { id: "retry-user", type: "user.message", timestamp, data: { source: "system", content: PROVIDER_RETRY_PROMPT } },
      { id: "retry-answer", type: "assistant.message", timestamp, data: { content: "Recovered" } },
      { id: "retry-end", type: "assistant.turn_end", timestamp, data: {} },
    ];
    writeSessionEvents(run.copilotHome, run.sessionId, events);
    events.forEach((event) => run.getHandler()?.(event));
    run.session.getActivity.mockResolvedValue({ processing: false });
    run.getHandler()?.({ type: "session.idle", timestamp, data: {} });
    await settleWatchdog(run.manager, run.sessionId);
    expect(run.bus.getTerminalState()).toMatchObject({ terminalType: "done", finalContent: "Recovered" });
    expect(run.sessionMetaStore.getTerminalOverlay(run.sessionId)).toBeUndefined();
    expect(latestSpanMetadata(run.telemetryStore, "session.run.complete", run.sessionId)).toMatchObject({
      completionStatus: "done", providerRetryCount: 1,
    });
  });

  it("retries an incomplete-stream error once across assistant.turn_end and intervening nonterminal errors", async () => {
    const run = await startDeliveredRun("provider-incomplete-stream");
    recordRetryPrompt(run);
    run.session.getActivity.mockResolvedValue({ processing: false });
    const emit = run.getHandler()!;
    emit({ type: "assistant.turn_start", data: { turnId: "0" } });
    emit({ type: "assistant.message_delta", data: { deltaContent: "partial before drop" } });
    emit({ type: "model.call_failure", data: { source: "top_level", incompleteStreamReason: "missing_finish_reason" } });
    emit({ type: "session.error", agentId: "sub-1", data: { errorType: "query", message: "subagent failed" } });
    emit({ type: "session.error", data: { errorType: "persistence", message: "disk busy" } });
    emit({ type: "assistant.turn_end", data: { turnId: "0" } });
    emit({
      id: "incomplete-1",
      type: "session.error",
      timestamp: new Date().toISOString(),
      data: {
        errorType: "query",
        message: "Execution failed: The model's response ended without completing (missing_finish_reason). Try again, or switch to a different model.",
      },
    });
    expect(run.bus.getSnapshot()).toMatchObject({ providerRetry: { phase: "waiting" }, streamingContent: "" });
    expect(latestSpanMetadata(run.telemetryStore, "session.provider.error", run.sessionId)).toMatchObject({
      category: "incomplete_stream",
      incompleteStreamReason: "missing_finish_reason",
    });
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS);
    await flushMicrotasks();
    expect(run.session.send).toHaveBeenCalledTimes(2);
    expect(run.session.send).toHaveBeenLastCalledWith({ prompt: PROVIDER_RETRY_PROMPT, source: "system" });
    run.getReleaseSend()?.();
    emit({ type: "model.call_failure", data: { source: "top_level", incompleteStreamReason: "missing_finish_reason" } });
    emit({
      id: "incomplete-2",
      type: "session.error",
      timestamp: new Date().toISOString(),
      data: {
        errorType: "query",
        message: "The model's response ended without completing (missing_finish_reason).",
      },
    });
    await flushMicrotasks();
    expect(run.bus.getTerminalState().terminalType).toBe("error");
    expect(run.session.send).toHaveBeenCalledTimes(2);
  });

  it("clears a prior incomplete-stream marker after a non-incomplete failure or successful turn call", async () => {
    const run = await startDeliveredRun("provider-incomplete-cleared");
    recordRetryPrompt(run);
    const emit = run.getHandler()!;
    emit({ type: "assistant.turn_start", data: { turnId: "0" } });
    emit({ type: "model.call_failure", data: { source: "top_level", incompleteStreamReason: "missing_finish_reason" } });
    emit({ type: "model.call_finished", data: { turnId: "0", outcome: "success" } });
    emit({
      id: "later-error",
      type: "session.error",
      timestamp: new Date().toISOString(),
      data: {
        errorType: "query",
        message: "The model's response ended without completing (missing_finish_reason).",
      },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS * 2);
    expect(run.session.send).toHaveBeenCalledTimes(1);
    expect(run.bus.getTerminalState().terminalType).toBe("error");
  });

  it("does not launch the retry while the failed send is still unsettled", async () => {
    const created = createManager({ telemetry: true });
    const made = makeSession();
    const sessionId = "provider-unsettled-send";
    created.manager.backend = { resumeSession: vi.fn().mockResolvedValue(made.session) };
    created.manager.startWork(sessionId, "hello");
    await flushMicrotasks();
    const run = { ...created, ...made, sessionId, bus: created.eventBusRegistry.getOrCreateBus(sessionId), startedAt: Date.now() };
    recordRetryPrompt(run);
    made.session.getActivity.mockResolvedValue({ processing: false });
    made.getHandler()?.(internalError(run));
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS);
    expect(made.session.send).toHaveBeenCalledTimes(1);
    made.getReleaseSend()?.();
    await flushMicrotasks();
    expect(made.session.send).toHaveBeenCalledTimes(2);
    made.getReleaseSend()?.();
    made.getHandler()?.(internalError(run, "second-failure"));
    await flushMicrotasks();
  });

  it("drops the pending retry when the active run is ended by backend loss", async () => {
    const run = await startDeliveredRun("provider-backend-loss");
    recordRetryPrompt(run);
    run.getHandler()?.(internalError(run));
    run.manager.activeRunControllers.get(run.sessionId).completeError("Backend disconnected");
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS);
    expect(run.session.send).toHaveBeenCalledTimes(1);
    expect(run.bus.getTerminalState().terminalType).toBe("error");
  });

  it("Stop wins while the runtime readiness read is pending", async () => {
    const run = await startDeliveredRun("provider-retry-readiness-stop");
    recordRetryPrompt(run);
    let ready!: (value: { processing: boolean }) => void;
    run.session.getActivity.mockImplementation(() => new Promise((resolve) => { ready = resolve; }));
    run.getHandler()?.(internalError(run));
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS);
    await run.manager.abortSession(run.sessionId);
    ready({ processing: false });
    await flushMicrotasks();
    expect(run.session.send).toHaveBeenCalledTimes(1);
    expect(run.bus.getTerminalState().terminalType).toBe("aborted");
  });

  it.each(["stop", "runtime_turn"])("does not resend if %s arrives during retry mode setup", async (action) => {
    const run = await startDeliveredRun("provider-retry-mode");
    recordRetryPrompt(run);
    run.session.getActivity.mockResolvedValue({ processing: false });
    let prepared!: () => void;
    run.session.setSendMode.mockImplementation(() => new Promise<void>((resolve) => { prepared = resolve; }));
    run.getHandler()?.(internalError(run));
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS);
    if (action === "stop") await run.manager.abortSession(run.sessionId);
    else run.getHandler()?.({ type: "assistant.turn_start", data: { turnId: "own-turn" } });
    prepared();
    await flushMicrotasks();
    expect(run.session.send).toHaveBeenCalledTimes(1);
    if (action === "runtime_turn") run.getHandler()?.(internalError(run, "own-final-error"));
    await flushMicrotasks();
  });

  it("does not retry without a recorded original user message", async () => {
    const run = await startDeliveredRun("provider-unrecorded");
    run.getHandler()?.(internalError(run));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS * 2);
    expect(run.session.send).toHaveBeenCalledTimes(1);
    expect(run.bus.getTerminalState().terminalType).toBe("error");
  });

  it.each([undefined, { processing: true }])("fails closed if the runtime is not ready: %j", async (activity) => {
    const run = await startDeliveredRun("provider-not-ready");
    recordRetryPrompt(run);
    run.session.getActivity.mockResolvedValue(activity);
    run.getHandler()?.(internalError(run));
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS);
    await flushMicrotasks();
    expect(run.session.send).toHaveBeenCalledTimes(1);
    expect(run.bus.getTerminalState().terminalType).toBe("error");
  });

  it("keeps subagent tool events during cooldown and rejects steering", async () => {
    const run = await startDeliveredRun("provider-background");
    recordRetryPrompt(run);
    run.getHandler()?.({
      type: "tool.execution_start", data: { toolCallId: "agent-tool", toolName: "view", parentToolCallId: "task-agent" },
    });
    run.getHandler()?.(internalError(run));
    run.getHandler()?.({
      type: "tool.execution_complete", agentId: "agent-1",
      data: { toolCallId: "agent-tool", parentToolCallId: "task-agent", success: true, result: { content: "done" } },
    });
    expect(run.bus.getSnapshot().liveTools.find((tool) => tool.toolCallId === "agent-tool")?.completedAt).toBeDefined();
    await expect(run.manager.sessionRunner.steerSession(run.sessionId, "new work")).rejects.toThrow("waiting to retry");
    await run.manager.abortSession(run.sessionId);
    await flushMicrotasks();
  });

  it("does not resend when the runtime continues by itself during cooldown", async () => {
    const run = await startDeliveredRun("provider-runtime-continued");
    recordRetryPrompt(run);
    run.getHandler()?.(internalError(run));
    run.getHandler()?.({ type: "assistant.turn_start", data: { turnId: "runtime-next" } });
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS);
    expect(run.session.send).toHaveBeenCalledTimes(1);
    expect(run.bus.getSnapshot().providerRetry).toBeUndefined();
    run.getHandler()?.(internalError(run, "runtime-final-error"));
    await flushMicrotasks();
  });

  it("does not trust an old idle arriving after the retry's new turn has started", async () => {
    const run = await startDeliveredRun("provider-late-idle");
    recordRetryPrompt(run);
    run.session.getActivity.mockResolvedValue({ processing: false });
    run.getHandler()?.(internalError(run));
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS);
    run.session.getActivity.mockResolvedValue({ processing: true });
    run.getReleaseSend()?.();
    run.getHandler()?.({ type: "assistant.turn_start", data: { turnId: "retry-turn" } });
    run.getHandler()?.({ type: "session.idle", data: {} });
    await flushMicrotasks();
    await run.manager.waitForSessionWatchdogIdle(run.sessionId);
    expect(run.bus.complete).toBe(false);
    run.getHandler()?.(internalError(run, "retry-final-error"));
    await flushMicrotasks();
  });

  it("does not retry a subagent internal error or an unrelated main 400", async () => {
    const run = await startDeliveredRun("provider-exclusions");
    recordRetryPrompt(run);
    run.getHandler()?.({ ...internalError(run), agentId: "agent-1" });
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS);
    expect(run.session.send).toHaveBeenCalledTimes(1);
    expect(run.bus.complete).toBe(false);
    run.getHandler()?.({
      ...internalError(run),
      data: { statusCode: 400, message: "Execution failed: 400 Duplicate item found" },
    });
    await flushMicrotasks();
    expect(run.bus.getTerminalState().terminalType).toBe("error");
  });

  it("does not mistake two unnumbered provider errors for the same event", async () => {
    const run = await startDeliveredRun("provider-unnumbered-errors");
    recordRetryPrompt(run);
    const { id: _id, ...first } = internalError(run);
    run.getHandler()?.(first);
    run.getHandler()?.({
      type: "session.error", data: { statusCode: 400, message: "Execution failed: 400 Duplicate item found" },
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(PROVIDER_RETRY_DELAY_MS);
    expect(run.session.send).toHaveBeenCalledTimes(1);
    expect(run.bus.getTerminalState().terminalType).toBe("error");
  });

  it("sends steering prompts immediately through the active cached session", async () => {
    const { manager, eventBusRegistry } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    manager.startWork("session-1", "hello");
    await flushMicrotasks();
    getReleaseSend()?.();
    await flushMicrotasks();

    session.send.mockResolvedValueOnce(undefined);
    await manager.steerSession("session-1", "please adjust");

    expect(session.send).toHaveBeenLastCalledWith({
      prompt: "please adjust",
      mode: "immediate",
    });
    const bus = eventBusRegistry.getBus("session-1");
    expect(bus?.getSnapshot().pendingUserMessages).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: "please adjust", pending: true }),
    ]));

    getHandler()?.({
      id: "user-event-hello",
      type: "user.message",
      data: { content: "hello" },
      timestamp: "2026-04-24T12:00:00.000Z",
    });
    expect(bus?.getSnapshot().pendingUserMessages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        content: "hello",
        pending: false,
        sourceEventId: "user-event-hello",
      }),
      expect.objectContaining({ content: "please adjust", pending: true }),
    ]));

    getHandler()?.({
      id: "user-event-steer",
      type: "user.message",
      data: { content: "please adjust" },
      timestamp: "2026-04-24T12:00:01.000Z",
    });
    expect(bus?.getSnapshot().pendingUserMessages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        content: "please adjust",
        pending: false,
        sourceEventId: "user-event-steer",
      }),
    ]));
  });

  it("joins sent and steered prompts to their saved messages by the runtime's message id", async () => {
    const { manager, eventBusRegistry, chatMessageIdStore, unsentMessageStore } = createManager();
    const { session, getHandler } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };
    let releaseFirstSend: (() => void) | undefined;
    session.send.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        releaseFirstSend = resolve;
      });
      return "message-first";
    });

    manager.startWork("session-1", "same text", undefined, { clientMessageId: "client-first", keepUndelivered: true });
    await flushMicrotasks();
    const bus = eventBusRegistry.getBus("session-1");
    expect(unsentMessageStore.has("session-1", "client-first")).toBe(true);

    // The runtime can save the message before `send` returns its id.
    getHandler()?.({
      id: "event-first",
      type: "user.message",
      data: { content: "same text", messageId: "message-first" },
      timestamp: "2026-10-22T12:00:00.000Z",
    });
    expect(bus?.getSnapshot().pendingUserMessages).toEqual([
      expect.objectContaining({ id: "client-first", pending: true }),
    ]);
    await flushMicrotasks();
    // Saved by the runtime, so history shows it from now on; only its id is kept, against repeats.
    expect(unsentMessageStore.get("session-1", "client-first")?.storedState).toBe("delivered");
    expect(unsentMessageStore.list("session-1")).toEqual([]);

    releaseFirstSend?.();
    await flushMicrotasks();
    expect(bus?.getSnapshot().pendingUserMessages).toEqual([
      expect.objectContaining({
        id: "client-first",
        messageId: "message-first",
        pending: false,
        sourceEventId: "event-first",
      }),
    ]);

    session.send.mockResolvedValueOnce("message-steer");
    await manager.steerSession("session-1", "same text", undefined, "client-steer");
    expect(bus?.getSnapshot().pendingUserMessages).toEqual([
      expect.objectContaining({ id: "client-first", sourceEventId: "event-first" }),
      expect.objectContaining({ id: "client-steer", messageId: "message-steer", pending: true }),
    ]);

    getHandler()?.({
      id: "event-steer",
      type: "user.message",
      data: { content: "same text", messageId: "message-steer" },
      timestamp: "2026-10-22T12:00:01.000Z",
    });
    expect(bus?.getSnapshot().pendingUserMessages).toEqual([
      expect.objectContaining({ id: "client-first", sourceEventId: "event-first" }),
      expect.objectContaining({ id: "client-steer", pending: false, sourceEventId: "event-steer" }),
    ]);

    // A prompt sent without a browser id is joined live but has nothing to record.
    session.send.mockResolvedValueOnce("message-server");
    await manager.steerSession("session-1", "from a tool");
    expect(bus?.getSnapshot().pendingUserMessages.at(-1)).toMatchObject({
      content: "from a tool",
      messageId: "message-server",
    });

    expect(chatMessageIdStore.getClientMessageIds(
      "session-1",
      ["message-first", "message-steer", "message-server"],
    )).toEqual(new Map([
      ["message-first", "client-first"],
      ["message-steer", "client-steer"],
    ]));
  });

  it("announces the mode at each run start and tracks a runtime change in the list and live stream", async () => {
    const { manager, globalBus, eventBusRegistry } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };
    const modeEvents: any[] = [];
    globalBus.subscribe((event: any) => {
      if (event.type === "session:mode") modeEvents.push(event);
    });

    manager.startWork("session-1", "hello", undefined, { mode: "autopilot" });
    await flushMicrotasks();

    expect(manager.getSessionAgentMode("session-1")).toBe("autopilot");
    expect(modeEvents).toEqual([{ type: "session:mode", sessionId: "session-1", agentMode: "autopilot" }]);
    expect(eventBusRegistry.getBus("session-1")?.getSnapshot().runMode).toBe("autopilot");

    getReleaseSend()?.();
    await flushMicrotasks();
    getHandler()?.({ type: "session.idle", data: {}, timestamp: "2026-04-24T12:00:00.000Z" });
    await flushMicrotasks();

    manager.startWork("session-1", "second", undefined, { mode: "autopilot" });
    await flushMicrotasks();

    expect(modeEvents.filter((event) => event.agentMode === "autopilot")).toHaveLength(2);

    // The CLI can change the mode on its own; the stream and the list follow it.
    getHandler()?.({
      type: "session.mode_changed",
      data: { previousMode: "autopilot", newMode: "interactive" },
      timestamp: "2026-04-24T12:00:00.000Z",
    });
    expect(manager.getSessionAgentMode("session-1")).toBe("interactive");
    expect(eventBusRegistry.getBus("session-1")?.getSnapshot().runMode).toBe("interactive");
    expect(modeEvents.at(-1)).toEqual({ type: "session:mode", sessionId: "session-1", agentMode: "interactive" });

    getReleaseSend()?.();
    await flushMicrotasks();
    getHandler()?.({ type: "session.idle", data: {}, timestamp: "2026-04-24T12:00:01.000Z" });
    await flushMicrotasks();
  });

  it("emits a tool_loop_candidate telemetry span when an obvious no-op shell tool starts (observe only)", async () => {
    const { manager, telemetryStore, sessionMetaStore } = createManager({ telemetry: true });
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    manager.startWork("session-loop-guard", "deploy now");
    await flushMicrotasks();

    getHandler()?.({
      type: "assistant.turn_start",
      data: {},
      timestamp: "2026-04-24T12:00:00.000Z",
    });
    getHandler()?.({
      type: "tool.execution_start",
      data: {
        toolCallId: "tool-1",
        toolName: "bash",
        arguments: { command: "true", description: "Health probe" },
      },
      timestamp: "2026-04-24T12:00:01.000Z",
    });
    await flushMicrotasks();

    expect(manager.getSessionRunState("session-loop-guard")).toBe("busy");
    expect(latestSpanMetadata(telemetryStore, "session.run.tool_loop_candidate", "session-loop-guard")).toMatchObject({
      toolName: "bash",
      loopReason: "no_op_shell",
    });

    getReleaseSend()?.();
    await flushMicrotasks();
    getHandler()?.({
      id: "terminal-event-live-idle",
      type: "session.idle",
      data: {},
      timestamp: "2026-04-24T12:00:02.000Z",
    });
    await flushMicrotasks();
    expect(manager.getSessionRunState("session-loop-guard")).toBe("idle");
  });

  it("refreshes the agent registry and emits session:agents on background task signals", async () => {
    const { manager, globalBus } = createManager();
    const agentEvents: any[] = [];
    globalBus.subscribe((event: any) => {
      if (event.type === "session:agents") agentEvents.push(event);
    });
    const { session, getHandler, getReleaseSend } = makeSession();
    (session as any).listTasks = vi.fn(async () => ({
      tasks: [
        {
          kind: "agent",
          id: "explore-docs",
          toolCallId: "toolu_1",
          status: "running",
          executionMode: "background",
          agentType: "explore",
        },
      ],
    }));
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    manager.startWork("session-agents", "spawn a background agent");
    await flushMicrotasks();

    getHandler()?.({
      type: "assistant.turn_start",
      data: {},
      timestamp: "2026-04-24T12:00:00.000Z",
    });
    getHandler()?.({
      type: "session.background_tasks_changed",
      data: {},
      timestamp: "2026-04-24T12:00:01.000Z",
    });
    await flushMicrotasks();

    expect((session as any).listTasks).toHaveBeenCalled();
    expect(manager.getBackgroundAgentsSummary("session-agents")).toMatchObject({
      running: 1,
      total: 1,
      source: "live",
    });
    expect(agentEvents.length).toBeGreaterThanOrEqual(1);
    expect(agentEvents.at(-1).backgroundAgents).toMatchObject({ running: 1, source: "live" });

    getReleaseSend()?.();
    await flushMicrotasks();
    getHandler()?.({
      type: "session.idle",
      data: {},
      timestamp: "2026-04-24T12:00:02.000Z",
    });
    await flushMicrotasks();
    manager.deps.taskStore.listSessionIdsForTask = () => ["session-agents"];
    manager.invalidateTaskSessionConfig("task", "task instructions changed");
    session.send.mockResolvedValueOnce("follow-up");
    await manager.startWorkAndWaitForDelivery("session-agents", "check progress");
    expect(manager.backend.resumeSession).toHaveBeenCalledTimes(1);
    getHandler()?.({ type: "session.idle", data: {} });
    await flushMicrotasks();

    const idleSince = new Date().toISOString();
    session.listTasks.mockResolvedValue({ tasks: [
      { kind: "agent", id: "explore-docs", executionMode: "background", status: "idle", idleSince },
    ] });
    getHandler()?.({ type: "system.notification", data: { kind: { type: "agent_idle", agentId: "explore-docs" } } });
    await manager.agentRegistry.refresh("session-agents", "notice");
    // The runtime hasn't started the parent's response to the notice yet.
    expect(await manager.evictIdleCachedSessions()).toMatchObject({ protectedSessions: 1 });
  });

  it("counts an opened idle chat the agent registry never checked as having no background work", async () => {
    const { manager } = createManager();
    const { session } = makeSession();
    (session as any).listTasks = vi.fn(async () => ({ tasks: [] }));
    manager.backend = { resumeSession: vi.fn().mockResolvedValue(session) };

    await manager.warmSession("opened-chat");
    await flushMicrotasks();

    expect(manager.backend.resumeSession).toHaveBeenCalledOnce();
    expect(manager.agentRegistry.getSummary("opened-chat").source).toBe("unknown");
    expect(manager.getSessionContinuationState("opened-chat"))
      .toEqual({ runningAgentCount: 0, runningCommandCount: 0, held: false });
  });

  it("notices a background command starting and finishing while no run is open", async () => {
    const { manager, globalBus } = createManager();
    const continuationEvents: string[] = [];
    globalBus.subscribe(event => { if (event.type === "session:continuation" && event.sessionId) continuationEvents.push(event.sessionId); });
    const { session, getHandler, getReleaseSend } = makeSession();
    let tasks: any[] = [];
    (session as any).listTasks = vi.fn(async () => ({ tasks }));
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    manager.startWork("session-command", "start the build and stop");
    await flushMicrotasks();
    getHandler()?.({ type: "assistant.turn_start", data: {}, timestamp: new Date().toISOString() });
    getReleaseSend()?.();
    await flushMicrotasks();
    getHandler()?.({ type: "session.idle", data: {}, timestamp: new Date(Date.now() + 1).toISOString() });
    await flushMicrotasks();
    expect(manager.getSessionRunState("session-command")).toBe("idle");
    expect(manager.getLifecycleBlockingSessionCount()).toBe(0);
    (session as any).listTasks.mockClear();

    const command = {
      kind: "shell",
      id: "0",
      status: "running",
      executionMode: "background",
      attachmentMode: "attached",
      startedAt: new Date().toISOString(),
      command: "npm run build",
    };
    tasks = [command];
    getHandler()?.({ type: "session.background_tasks_changed", data: {}, timestamp: new Date().toISOString() });
    await flushMicrotasks();

    expect((session as any).listTasks).toHaveBeenCalled();
    // The run is over, yet unloading the session now would stop the build its agent is waiting for.
    expect(manager.getSessionRunState("session-command")).toBe("idle");
    expect(manager.getLifecycleBlockingSessionCount()).toBe(1);
    expect(manager.getLifecycleBlockingSessionIds()).toEqual(["session-command"]);
    expect(manager.getSessionContinuationState("session-command")).toMatchObject({ runningCommandCount: 1, held: true });
    expect(continuationEvents).toEqual(["session-command"]);

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // Past the protection window the command still counts as running work, not an unknown state.
      vi.setSystemTime(Date.now() + 46 * 60_000);
      expect(manager.getSessionContinuationState("session-command")).toMatchObject({ runningCommandCount: 1, held: false });
      getHandler()?.({ type: "session.background_tasks_changed", data: {}, timestamp: new Date().toISOString() });
      await flushMicrotasks();
      expect(manager.getSessionContinuationState("session-command")).toMatchObject({ runningCommandCount: 1, held: false });
    } finally {
      vi.useRealTimers();
    }

    tasks = [{ ...command, status: "completed" }];
    getHandler()?.({ type: "session.background_tasks_changed", data: {}, timestamp: new Date().toISOString() });
    await flushMicrotasks();

    expect(manager.agentRegistry.getRunningCommands("session-command")).toEqual([]);
    expect(continuationEvents).toEqual(["session-command", "session-command"]);
    expect(manager.getSessionContinuationState("session-command")).toMatchObject({ runningCommandCount: 0, held: true });
    // Still held for the turn the runtime starts to report the result, then released.
    expect(manager.getLifecycleBlockingSessionCount()).toBe(1);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 31_000);
      expect(manager.getLifecycleBlockingSessionCount()).toBe(0);
      expect(manager.getSessionContinuationState("session-command")).toMatchObject({ runningCommandCount: 0, held: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("removes a finished sync agent after its parent tool call completes", async () => {
    const { manager } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    let status = "running";
    let removed = false;
    (session as any).listTasks = vi.fn(async () => ({
      tasks: removed
        ? []
        : [{
            kind: "agent",
            id: "sync-check",
            toolCallId: "agent-call-1",
            status,
            executionMode: "sync",
            agentType: "task",
          }],
    }));
    (session as any).cancelTask = vi.fn(async (id: string) => {
      if (id !== "sync-check" || status !== "idle") return { cancelled: false };
      status = "cancelled";
      return { cancelled: true };
    });
    (session as any).removeTask = vi.fn(async (id: string) => {
      removed = id === "sync-check" && status === "cancelled";
      return { removed };
    });
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    manager.startWork("session-sync-agent", "run a one-shot check");
    await flushMicrotasks();
    getHandler()?.({
      type: "tool.execution_start",
      data: { toolCallId: "agent-call-1", toolName: "task", arguments: {} },
      timestamp: "2026-04-24T12:00:00.000Z",
    });
    getHandler()?.({
      type: "subagent.started",
      data: { toolCallId: "agent-call-1", agentName: "task" },
      timestamp: "2026-04-24T12:00:01.000Z",
    });
    await flushMicrotasks();

    status = "idle";
    getHandler()?.({
      type: "tool.execution_complete",
      data: { toolCallId: "agent-call-1", success: true, result: "done" },
      timestamp: "2026-04-24T12:00:02.000Z",
    });
    await flushMicrotasks();

    expect((session as any).cancelTask).toHaveBeenCalledWith("sync-check");
    expect((session as any).removeTask).toHaveBeenCalledWith("sync-check");
    expect(manager.agentRegistry.getTrackedAgentCount("session-sync-agent")).toBe(0);

    getReleaseSend()?.();
    await flushMicrotasks();
    getHandler()?.({
      type: "session.idle",
      data: {},
      timestamp: "2026-04-24T12:00:03.000Z",
    });
    await flushMicrotasks();
  });

  it("keeps the parent run active when a subagent query errors", async () => {
    const sessionId = "session-sync-subagent-query-error";
    const { manager, eventBusRegistry, telemetryStore } = createManager({ telemetry: true });
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    const bus = eventBusRegistry.getOrCreateBus(sessionId);
    const received: any[] = [];
    bus.subscribe((event) => received.push(event));
    manager.startWork(sessionId, "review the validator");
    await flushMicrotasks();
    const handler = getHandler();
    const baseTime = Date.now();

    handler?.({
      type: "assistant.turn_start",
      timestamp: new Date(baseTime + 1_000).toISOString(),
      data: { turnId: "1" },
    });
    handler?.({
      type: "tool.execution_start",
      timestamp: new Date(baseTime + 2_000).toISOString(),
      data: {
        toolCallId: "sync-agent-1",
        toolName: "task",
        arguments: { mode: "sync", agent_type: "code-review" },
      },
    });
    handler?.({
      type: "subagent.started",
      timestamp: new Date(baseTime + 3_000).toISOString(),
      data: { toolCallId: "sync-agent-1", agentName: "code-review" },
    });
    handler?.({
      id: "subagent-query-error-1",
      type: "session.error",
      agentId: "sync-agent-1",
      timestamp: new Date(baseTime + 4_000).toISOString(),
      data: {
        errorType: "query",
        message: "CAPIError: flagged child request",
      },
    });
    await flushMicrotasks();

    expect(manager.getSessionRunState(sessionId)).toBe("busy");
    expect(bus.getSnapshot().complete).toBe(false);
    expect(latestSpanMetadata(telemetryStore, "session.subagent.error", sessionId)).toMatchObject({
      subagentTracked: true,
      errorType: "query",
    });

    handler?.({
      type: "subagent.completed",
      timestamp: new Date(baseTime + 4_010).toISOString(),
      data: { toolCallId: "sync-agent-1" },
    });
    handler?.({
      type: "tool.execution_complete",
      timestamp: new Date(baseTime + 4_020).toISOString(),
      data: { toolCallId: "sync-agent-1", success: true, result: "" },
    });
    expect(received).toContainEqual(expect.objectContaining({
      type: "tool_done",
      toolCallId: "sync-agent-1",
      name: "🤖 code-review",
      result: "CAPIError: flagged child request",
      success: false,
      isSubAgent: true,
    }));
    handler?.({
      type: "assistant.turn_end",
      timestamp: new Date(baseTime + 5_000).toISOString(),
      data: { turnId: "1" },
    });
    handler?.({
      type: "assistant.turn_start",
      timestamp: new Date(baseTime + 6_000).toISOString(),
      data: { turnId: "2" },
    });
    handler?.({
      id: "parent-response-1",
      type: "assistant.message",
      timestamp: new Date(baseTime + 7_000).toISOString(),
      data: { content: "Parent continued successfully." },
    });
    handler?.({
      type: "assistant.turn_end",
      timestamp: new Date(baseTime + 8_000).toISOString(),
      data: { turnId: "2" },
    });
    getReleaseSend()?.();
    await flushMicrotasks();
    handler?.({
      id: "parent-idle-1",
      type: "session.idle",
      timestamp: new Date(baseTime + 9_000).toISOString(),
      data: {},
    });
    await flushMicrotasks();

    expect(manager.getSessionRunState(sessionId)).toBe("idle");
    expect(bus.getTerminalState()).toMatchObject({
      complete: true,
      terminalType: "done",
      finalContent: "Parent continued successfully.",
    });
  });

  it("keeps root query errors terminal while a background subagent is active", async () => {
    const sessionId = "session-background-subagent-root-error";
    const { manager, eventBusRegistry } = createManager();
    const { session, getHandler } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    const bus = eventBusRegistry.getOrCreateBus(sessionId);
    manager.startWork(sessionId, "start a background review");
    await flushMicrotasks();
    const handler = getHandler();

    handler?.({
      type: "tool.execution_start",
      data: {
        toolCallId: "background-agent-1",
        toolName: "task",
        arguments: { mode: "background", agent_type: "code-review" },
      },
    });
    handler?.({
      type: "subagent.started",
      data: { toolCallId: "background-agent-1", agentName: "code-review" },
    });
    handler?.({
      id: "root-query-error-1",
      type: "session.error",
      data: {
        errorType: "query",
        message: "Root request failed",
      },
    });
    await flushMicrotasks();

    expect(manager.getSessionRunState(sessionId)).toBe("idle");
    expect(bus.getTerminalState()).toMatchObject({
      complete: true,
      terminalType: "error",
      errorMessage: "Root request failed",
    });
  });

  it("keeps the run going when the runtime reports a failed event-log write", async () => {
    const sessionId = "session-persistence-error";
    const { manager, eventBusRegistry } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    const bus = eventBusRegistry.getOrCreateBus(sessionId);
    manager.startWork(sessionId, "coordinate the review");
    await flushMicrotasks();
    const handler = getHandler();
    const baseTime = Date.now();

    handler?.({ type: "assistant.turn_start", timestamp: new Date(baseTime + 1_000).toISOString(), data: { turnId: "1" } });
    handler?.({
      id: "persistence-error-1",
      type: "session.error",
      timestamp: new Date(baseTime + 2_000).toISOString(),
      data: { errorType: "persistence", message: "Failed to persist session events: os error 32" },
    });
    await flushMicrotasks();

    expect(manager.getSessionRunState(sessionId)).toBe("busy");
    expect(bus.getSnapshot().complete).toBe(false);

    handler?.({
      id: "after-persistence-error",
      type: "assistant.message",
      timestamp: new Date(baseTime + 3_000).toISOString(),
      data: { content: "Review finished." },
    });
    handler?.({ type: "assistant.turn_end", timestamp: new Date(baseTime + 4_000).toISOString(), data: { turnId: "1" } });
    getReleaseSend()?.();
    await flushMicrotasks();
    handler?.({ type: "session.idle", timestamp: new Date(baseTime + 5_000).toISOString(), data: {} });
    await flushMicrotasks();

    expect(bus.getTerminalState()).toMatchObject({
      complete: true,
      terminalType: "done",
      finalContent: "Review finished.",
    });
  });

  it("records usage after turn end as session overhead", async () => {
    const { manager, sessionContextStore } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    manager.startWork("session-1", "hello");
    await flushMicrotasks();
    const handler = getHandler();
    handler?.({
      type: "assistant.turn_start",
      data: {},
      timestamp: "2026-05-01T10:00:00.000Z",
    });

    handler?.({
      type: "usage_info",
      id: "usage-in-turn",
      timestamp: "2026-05-01T10:00:01.000Z",
      data: { contextWindow: 100, tokensUsed: 10 },
    });
    handler?.({
      type: "assistant.turn_end",
      data: {},
      timestamp: "2026-05-01T10:00:02.000Z",
    });
    handler?.({
      type: "usage_info",
      id: "usage-after-turn",
      timestamp: "2026-05-01T10:00:03.000Z",
      data: { contextWindow: 100, tokensUsed: 11 },
    });
    getReleaseSend()?.();
    await flushMicrotasks();
    handler?.({
      type: "session.idle",
      data: {},
      timestamp: "2026-05-01T10:00:04.000Z",
    });
    await flushMicrotasks();

    const snapshots = sessionContextStore.getSessionContext("session-1").events
      .filter((event) => event.type === "context_snapshot");
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]).toMatchObject({
      providerEventId: "usage-in-turn",
      attribution: "turn",
      tokensUsed: 10,
    });
    expect(snapshots[0].bridgeTurnId).toEqual(expect.any(String));
    expect(snapshots[1]).toMatchObject({
      providerEventId: "usage-after-turn",
      attribution: "session_overhead",
      bridgeTurnId: null,
      tokensUsed: 11,
    });
  });

  it("records live cache breaks safely and preserves usage expiry without attributing unknown subagents to the parent", async () => {
    const { manager, sessionContextStore, telemetryStore } = createManager({ telemetry: true });
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = { resumeSession: vi.fn().mockResolvedValue(session) };
    manager.startWork("session-cache", "hello");
    await flushMicrotasks();
    const handler = getHandler();
    expect(handler).toBeDefined();
    handler?.({ type: "assistant.turn_start", data: {}, timestamp: "2026-05-01T10:00:00Z" });
    handler?.({ type: "prompt_cache_break", id: "root-break", data: { primaryReason: "unknown" } });
    const rootBreak = latestSpanMetadata(telemetryStore, "session.prompt_cache_break", "session-cache");
    expect(rootBreak).toMatchObject({
      attribution: "turn", providerEventId: "root-break", bridgeTurnId: expect.any(String),
    });
    handler?.({
      type: "prompt_cache_break", agentId: "unmapped-child", data: {
        primaryReason: "changed", contributingReasons: ["changed"],
        survivedTokens: 10, frontierTokens: 20, shortfallTokens: 10, retentionRatio: 0.5,
        beforeRequest: { systemPrompt: "secret" }, toolsAddedRaw: ["private-tool"],
      },
    });
    handler?.({
      type: "assistant.usage", id: "child-cache-usage", agentId: "unmapped-child",
      timestamp: "2026-05-01T10:00:01Z",
      data: { cacheReadTokens: 10, cacheWriteTokens: 20, cacheExpiresAt: "2026-05-01T10:05:00Z" },
    });
    handler?.({
      type: "assistant.usage", id: "parent-cache-usage",
      timestamp: "2026-05-01T10:00:02Z",
      data: { cacheReadTokens: 30, cacheWriteTokens: 40, cacheExpiresAt: "not a timestamp" },
    });
    getReleaseSend()?.();
    await flushMicrotasks();
    handler?.({ type: "session.idle", data: {} });
    await flushMicrotasks();
    const metadata = latestSpanMetadata(telemetryStore, "session.prompt_cache_break", "session-cache");
    expect(metadata).toMatchObject({
      attribution: "subagent_turn", shortfallTokens: 10, agentId: "unmapped-child",
      processStartedAt: expect.any(String), processId: process.pid,
    });
    expect(metadata.bridgeTurnId).toBeUndefined();
    expect(JSON.stringify(metadata)).not.toMatch(/secret|private-tool|systemPrompt/);
    const events = sessionContextStore.getSessionContext("session-cache").events;
    expect(events.find((event) => event.providerEventId === "child-cache-usage")).toMatchObject({
      attribution: "subagent_turn", bridgeTurnId: null,
      modelUsage: { cacheReadTokens: 10, cacheWriteTokens: 20 },
      metadata: { cacheExpiresAt: "2026-05-01T10:05:00Z" },
    });
    const parent = events.find((event) => event.providerEventId === "parent-cache-usage");
    expect(parent).toMatchObject({ attribution: "turn", modelUsage: { cacheReadTokens: 30, cacheWriteTokens: 40 } });
    expect(parent?.metadata?.cacheExpiresAt).toBeUndefined();
  });

  it("cleans the subagent turn mapping without attributing late child usage to the parent", async () => {
    const { manager, sessionContextStore } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    manager.startWork("session-1", "hello");
    await flushMicrotasks();
    const handler = getHandler();
    handler?.({
      type: "assistant.turn_start",
      data: {},
      timestamp: "2026-05-01T11:00:00.000Z",
    });
    handler?.({
      type: "subagent.started",
      data: { toolCallId: "agent-call-1", agentName: "explore" },
      timestamp: "2026-05-01T11:00:01.000Z",
    });
    handler?.({
      type: "usage_info",
      id: "usage-subagent",
      timestamp: "2026-05-01T11:00:02.000Z",
      data: { parentToolCallId: "agent-call-1", contextWindow: 100, tokensUsed: 20 },
    });
    handler?.({
      type: "subagent.completed",
      data: { toolCallId: "agent-call-1" },
      timestamp: "2026-05-01T11:00:03.000Z",
    });
    handler?.({
      type: "usage_info",
      id: "usage-after-subagent",
      timestamp: "2026-05-01T11:00:04.000Z",
      data: { parentToolCallId: "agent-call-1", contextWindow: 100, tokensUsed: 21 },
    });
    getReleaseSend()?.();
    await flushMicrotasks();
    handler?.({
      type: "session.idle",
      data: {},
      timestamp: "2026-05-01T11:00:05.000Z",
    });
    await flushMicrotasks();

    const snapshots = sessionContextStore.getSessionContext("session-1").events
      .filter((event) => event.type === "context_snapshot");
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]).toMatchObject({
      providerEventId: "usage-subagent",
      attribution: "subagent_turn",
      tokensUsed: 20,
    });
    expect(snapshots[1]).toMatchObject({
      providerEventId: "usage-after-subagent",
      attribution: "subagent_turn",
      bridgeTurnId: null,
      tokensUsed: 21,
    });
  });

  it.each(["user", "schedule"] as const)("routes a %s slash command without changing who sent it", async (origin) => {
    const { manager, eventBusRegistry } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    session.invokeSlashCommand.mockResolvedValueOnce({
      kind: "send",
      prompt: "The user set this explicit autopilot objective with /autopilot:\n\nfix tests",
      displayPrompt: "Autopilot objective: fix tests",
      mode: "autopilot",
    });
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    const scheduled = origin === "schedule";
    manager.startWork("session-1", "/goal fix tests", undefined,
      scheduled ? { origin, promptSource: "automation-schedule" } : {});
    await flushMicrotasks();

    expect(session.invokeSlashCommand).toHaveBeenCalledWith({ name: "goal", input: "fix tests" });
    expect(session.setSendMode).toHaveBeenCalledWith({ mode: "autopilot" });
    await flushMicrotasks();
    const source = scheduled ? { source: "automation-schedule" } : {};
    const objective = "The user set this explicit autopilot objective with /autopilot:\n\nfix tests";
    expect(session.send).toHaveBeenCalledWith({
      ...source,
      prompt: scheduled ? expect.stringContaining(objective) : objective,
      displayPrompt: "Autopilot objective: fix tests",
    });

    getHandler()?.({
      type: "user.message",
      data: { ...source, content: "Autopilot objective: fix tests" },
      timestamp: "2026-04-24T12:00:00.000Z",
    });
    const bus = eventBusRegistry.getBus("session-1");
    expect(bus?.getSnapshot().pendingUserMessages).toEqual(scheduled ? [] : [
      expect.objectContaining({
        content: "Autopilot objective: fix tests",
        pending: false,
      }),
    ]);

    getReleaseSend()?.();
    await flushMicrotasks();
    getHandler()?.({
      type: "session.idle",
      data: {},
      timestamp: "2026-04-24T12:00:01.000Z",
    });
    await flushMicrotasks();
  });

  it("puts changed bridge_context in front of the prompt, shows only the user's text and marks it delivered after the send", async () => {
    const { manager } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = { resumeSession: vi.fn().mockResolvedValue(session) };
    const commit = vi.fn();
    manager.prepareTurnContext = vi.fn(() => ({ block: "<bridge_context>\n<task_state>x</task_state>\n</bridge_context>", commit }));
    const reset = vi.spyOn(manager, "resetTurnContext");

    manager.startWork("session-1", "hello there");
    await flushMicrotasks();
    await flushMicrotasks();

    expect(session.send).toHaveBeenCalledWith({
      prompt: "<bridge_context>\n<task_state>x</task_state>\n</bridge_context>\n\nhello there",
      displayPrompt: "hello there",
    });
    expect(commit).not.toHaveBeenCalled();
    getReleaseSend()?.();
    await flushMicrotasks();
    expect(commit).toHaveBeenCalledTimes(1);

    // Compaction may summarize the block away, so the next message resends it.
    reset.mockClear();
    getHandler()?.({ type: "session.compaction_complete", data: {}, timestamp: "2026-04-24T12:00:00.500Z" });
    expect(reset).toHaveBeenCalledWith("session-1");

    getHandler()?.({ type: "session.idle", data: {}, timestamp: "2026-04-24T12:00:01.000Z" });
    await flushMicrotasks();
  });

  it("streams main-agent compaction_state and intent across start, failure, and success", async () => {
    const { manager, eventBusRegistry, globalBus } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = { resumeSession: vi.fn().mockResolvedValue(session) };
    const globalEvents: Array<{ type: string; intent?: string }> = [];
    globalBus.subscribe((event) => globalEvents.push(event));

    manager.startWork("session-1", "continue work");
    await flushMicrotasks();
    await flushMicrotasks();
    getReleaseSend()?.();
    await flushMicrotasks();

    const bus = eventBusRegistry.getBus("session-1")!;
    const streamEvents: Array<Record<string, unknown>> = [];
    bus.subscribe((event) => streamEvents.push(event));

    // Sub-agent compaction does not change main-agent stream state.
    getHandler()?.({
      type: "session.compaction_start",
      agentId: "sub-1",
      data: { compactionAttemptId: "sub-a" },
      timestamp: "2026-04-24T12:00:00.100Z",
    });
    expect(bus.isCompacting()).toBe(false);

    // Main-agent compaction starts, survives compaction_summarized, and clears even on failure.
    getHandler()?.({
      type: "session.compaction_start",
      data: { compactionAttemptId: "main-1" },
      timestamp: "2026-04-24T12:00:00.200Z",
    });
    expect(bus.getSnapshot()).toMatchObject({ compacting: true, compactionStartedAt: "2026-04-24T12:00:00.200Z" });
    expect(globalEvents.at(-1)).toMatchObject({ type: "session:intent", intent: "Compacting context" });

    getHandler()?.({
      type: "session.compaction_complete",
      data: { compactionAttemptId: "main-1", success: false },
      timestamp: "2026-04-24T12:00:01.000Z",
    });
    expect(bus.isCompacting()).toBe(false);
    expect(streamEvents.filter((event) => event.type === "compaction_state")).toEqual([
      { type: "compaction_state", compacting: true, compactionStartedAt: "2026-04-24T12:00:00.200Z" },
      { type: "compaction_state", compacting: false },
    ]);
    expect(globalEvents.at(-1)).toMatchObject({ type: "session:intent", intent: "" });

    getHandler()?.({ type: "session.idle", data: {}, timestamp: "2026-04-24T12:00:02.000Z" });
    await flushMicrotasks();
  });

  it("stamps saved image paths onto model prompts for startWork and steer without altering displayPrompt", async () => {
    const copilotHome = makeTestDir("bridge-img-handoff");
    const { manager, eventBusRegistry } = createManager({ copilotHome });
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = { resumeSession: vi.fn().mockResolvedValue(session) };
    const sessionId = "00000000-0000-4000-8000-000000000099";
    const expectedPath = join(copilotHome, "session-state", sessionId, "files", "layout.png");
    const imgBlob = { type: "blob" as const, data: Buffer.from("png").toString("base64"), mimeType: "image/png", displayName: "layout.png" };

    // Image-only send: prompt carries <bridge_attachments> while displayPrompt stays "".
    manager.startWork(sessionId, "", [imgBlob]);
    await flushMicrotasks();
    await flushMicrotasks();

    expect(session.send).toHaveBeenNthCalledWith(1, expect.objectContaining({
      prompt: expect.stringContaining(JSON.stringify({ displayName: "layout.png", path: expectedPath })),
      displayPrompt: "",
      attachments: [expect.objectContaining({ type: "blob", displayName: "layout.png" })],
    }));
    expect(existsSync(join(copilotHome, "session-state", sessionId, "files", "layout (1).png"))).toBe(false);

    // Steering with an image keeps the visible bubble clean while giving the model the saved path.
    getReleaseSend()?.();
    await flushMicrotasks();
    const steerPath = join(copilotHome, "session-state", sessionId, "files", "detail.png");
    const steerPromise = manager.steerSession(sessionId, "check the header too", [
      { type: "blob", data: Buffer.from("png2").toString("base64"), mimeType: "image/png", displayName: "detail.png" },
    ]);
    await flushMicrotasks();
    expect(session.send).toHaveBeenNthCalledWith(2, expect.objectContaining({
      prompt: expect.stringContaining(JSON.stringify({ displayName: "detail.png", path: steerPath })),
      displayPrompt: "check the header too",
      mode: "immediate",
    }));
    expect(eventBusRegistry.getBus(sessionId)?.getSnapshot().pendingUserMessages.some((m) => m.content === "check the header too")).toBe(true);
    getReleaseSend()?.();
    await steerPromise;

    getHandler()?.({ type: "session.idle", data: {}, timestamp: "2026-04-24T12:00:01.000Z" });
    await flushMicrotasks();
  });

  it("completes text-only slash commands without sending an agent prompt", async () => {
    const { manager, eventBusRegistry } = createManager();
    const { session } = makeSession();
    session.invokeSlashCommand.mockResolvedValueOnce({ kind: "text", text: "Command output" });
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    await expect(manager.startWorkAndWaitForDelivery("session-1", "/context")).resolves.toBeUndefined();
    await flushMicrotasks();

    expect(session.invokeSlashCommand).toHaveBeenCalledWith({ name: "context", input: "" });
    expect(session.send).not.toHaveBeenCalled();
    expect(eventBusRegistry.getBus("session-1")?.getTerminalState().finalContent).toBe("Command output");
    expect(manager.getSessionRunState("session-1")).toBe("idle");
  });

  it("does not dispatch escaped slash prompts as commands", async () => {
    const { manager } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    manager.startWork("session-1", "//goal literal");
    await flushMicrotasks();

    expect(session.invokeSlashCommand).not.toHaveBeenCalled();
    expect(session.send).toHaveBeenCalledWith({ prompt: "//goal literal" });

    getReleaseSend()?.();
    await flushMicrotasks();
    getHandler()?.({
      type: "session.idle",
      data: {},
      timestamp: "2026-04-24T12:00:00.000Z",
    });
    await flushMicrotasks();
  });

  it("lists slash commands from the cached live session without resuming", async () => {
    const { manager } = createManager();
    const { session } = makeSession();
    session.listSlashCommands.mockResolvedValue({
      commands: [{
        name: "goal",
        description: "Set an autopilot objective",
        kind: "builtin",
        allowDuringAgentExecution: true,
      }],
    });
    manager.sessionObjects.set("session-1", session);
    manager.backend = {
      resumeSession: vi.fn(),
    };

    await expect(manager.listSlashCommands("session-1")).resolves.toEqual({
      supported: true,
      commands: [{
        name: "goal",
        description: "Set an autopilot objective",
        kind: "builtin",
        allowDuringAgentExecution: true,
      }],
    });
    await expect(manager.listSlashCommands("session-1")).resolves.toEqual({
      supported: true,
      commands: [{
        name: "goal",
        description: "Set an autopilot objective",
        kind: "builtin",
        allowDuringAgentExecution: true,
      }],
    });
    expect(session.listSlashCommands).toHaveBeenCalledOnce();
    expect(manager.backend.resumeSession).not.toHaveBeenCalled();
  });

  it("gives up on a hanging slash-command rpc without caching the miss", async () => {
    const { manager } = createManager();
    const { session } = makeSession();
    session.listSlashCommands.mockImplementation(() => new Promise(() => {}));
    manager.sessionObjects.set("session-1", session);

    vi.useFakeTimers();
    try {
      const pending = manager.listSlashCommands("session-1");
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toEqual({ supported: false, commands: [] });
    } finally {
      vi.useRealTimers();
    }
    expect(manager.slashCommandListCache.has("session-1")).toBe(false);

    // Once the session answers, the next call is served and cached.
    session.listSlashCommands.mockResolvedValue({ commands: [{ name: "goal", description: "d", kind: "builtin", allowDuringAgentExecution: true }] });
    await expect(manager.listSlashCommands("session-1")).resolves.toMatchObject({ supported: true });
    expect(manager.slashCommandListCache.has("session-1")).toBe(true);
  });

  it("fails delivery before sending when SDK session mode cannot be set", async () => {
    const { manager } = createManager();
    const { session } = makeSession();
    session.setSendMode.mockRejectedValueOnce(new Error("mode unavailable"));
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    await expect(manager.startWorkAndWaitForDelivery("session-1", "hello", undefined, { mode: "autopilot" }))
      .rejects.toThrow("mode unavailable");
    await flushMicrotasks();

    expect(session.send).not.toHaveBeenCalled();
    expect(manager.getSessionRunState("session-1")).toBe("idle");
  });

  it("continues default interactive sends when the SDK mode RPC is missing", async () => {
    const { manager } = createManager();
    const handlers: Array<(event: any) => void> = [];
    const session = makeAgentSessionStub({
      on: vi.fn((handler: (event: any) => void) => {
        handlers.push(handler);
        return vi.fn();
      }),
      send: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
    });
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    manager.startWork("session-1", "hello");
    await flushMicrotasks();

    expect(session.send).toHaveBeenCalledWith({ prompt: "hello" });
    for (const handler of handlers) {
      handler({
        type: "session.idle",
        data: {},
        timestamp: "2026-04-24T12:00:00.000Z",
      });
    }
    await flushMicrotasks();
    expect(manager.getSessionRunState("session-1")).toBe("idle");
  });

  it("starts the holder's follow-up turn before telling hold watchers the hold ended", async () => {
    const { manager, eventBusRegistry } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = { resumeSession: vi.fn().mockResolvedValue(session) };
    manager.sessionHolds.start("session-1", "image-compaction");

    const seen: Array<{ held: unknown; runComplete: boolean | undefined }> = [];
    const unsubscribe = manager.subscribeSessionHold("session-1", () => {
      seen.push({ held: manager.getSessionHold("session-1"), runComplete: eventBusRegistry.getBus("session-1")?.complete });
    });

    manager.endSessionHold("session-1", () => manager.startWork("session-1", "continue", undefined, { promptSource: "system" }));
    expect(seen).toEqual([{ held: undefined, runComplete: false }]);

    manager.endSessionHold("session-1");
    expect(seen).toHaveLength(1);
    unsubscribe();

    await flushMicrotasks();
    getReleaseSend()?.();
    await flushMicrotasks();
    getHandler()?.({ type: "session.idle", data: {}, timestamp: new Date(Date.now() + 1).toISOString() });
    await flushMicrotasks();
  });

  it.each([
    { echo: "before idle", messageId: "steer-id", delivery: "steered" },
    { echo: "after idle", messageId: "steer-id", delivery: "steered" },
    { echo: "after response", messageId: "steer-id", delivery: "steered" },
    { echo: "never", messageId: undefined, delivery: "queued" },
  ])("steering that returns after idle is $delivery (echo: $echo)", async ({ echo, messageId, delivery }) => {
    const run = await startDeliveredRun("late-steer");
    const { sessionId, bus, session, getHandler } = run;
    const emit = getHandler()!;
    const saved = {
      id: "saved", type: "user.message", timestamp: at(run, echo === "before idle" ? 1 : 3),
      data: { content: "please adjust", messageId, delivery: echo === "before idle" ? "steering" : "idle" },
    };
    session.send.mockImplementationOnce(async () => {
      if (echo === "before idle") emit(saved);
      emit({ type: "session.idle", data: {}, timestamp: at(run, 2) });
      await flushMicrotasks();
      if (echo === "after idle") emit(saved);
      return messageId;
    });

    const context = { ...run, sessionManager: run.manager, deferredPromptStore: createDeferredPromptStore(run.db) };
    const result = await sendChatMessage(context, sessionId, "please adjust", {
      sender: { kind: "user" }, clientMessageId: "client-steer", keepUndelivered: true,
    });
    if (echo === "after response") emit(saved);
    expect(result.delivery).toBe(delivery);
    expect(context.deferredPromptStore.listDeliveriesForSession(sessionId)).toHaveLength(delivery === "queued" ? 1 : 0);
    expect(run.chatMessageIdStore.hasClientMessageId(sessionId, "client-steer")).toBe(delivery === "steered");
    expect(bus.findUserMessage("client-steer")?.sourceEventId).toBe(delivery === "steered" ? "saved" : undefined);
    expect(bus.getSnapshot().pendingUserMessages.some((message) => message.pending)).toBe(false);
  });

  it("discards the projected steering message when the immediate send fails", async () => {
    const { manager, eventBusRegistry } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    manager.startWork("session-1", "hello");
    await flushMicrotasks();
    getReleaseSend()?.();
    await flushMicrotasks();

    session.send.mockRejectedValueOnce(new Error("steer failed"));
    await expect(manager.steerSession("session-1", "please adjust")).rejects.toThrow("steer failed");

    expect(eventBusRegistry.getBus("session-1")?.getSnapshot().pendingUserMessages).toEqual([
      expect.objectContaining({ content: "hello" }),
    ]);

    getHandler()?.({
      type: "session.idle",
      data: {},
      timestamp: "2026-04-24T12:00:00.000Z",
    });
    await flushMicrotasks();
  });

  it("rejects steering while the busy session is still reconnecting", async () => {
    const { manager } = createManager();
    let resolveResume!: (session: ReturnType<typeof makeSession>["session"]) => void;
    manager.backend = {
      resumeSession: vi.fn(() => new Promise((resolve) => {
        resolveResume = resolve;
      })),
    };

    manager.startWork("session-1", "hello");
    await flushMicrotasks();

    await expect(manager.steerSession("session-1", "please adjust")).rejects.toThrow("still reconnecting");

    const { session, getReleaseSend, getHandler } = makeSession();
    resolveResume(session);
    await flushMicrotasks();
    getReleaseSend()?.();
    await flushMicrotasks();
    getHandler()?.({
      type: "session.idle",
      data: {},
      timestamp: "2026-04-24T12:00:02.000Z",
    });
    await flushMicrotasks();
  });

  it("keeps passive session warmup out of the user-visible run state", async () => {
    const { manager } = createManager();
    const resumedSession = makeAgentSessionStub({ sessionId: "session-1" });
    let resolveResume!: (session: typeof resumedSession) => void;
    manager.backend = {
      resumeSession: vi.fn(() => new Promise<typeof resumedSession>((resolve) => {
        resolveResume = resolve;
      })),
    };

    const warming = manager.warmSession("session-1");
    await flushMicrotasks();

    expect(manager.isSessionBusy("session-1")).toBe(true);
    expect(manager.getActiveSessions()).toContain("session-1");
    expect(manager.getSessionRunState("session-1")).toBe("idle");

    await expect(manager.steerSession("session-1", "please adjust")).rejects.toThrow("busy but not accepting steering");

    resolveResume(resumedSession);
    await warming;

    expect(manager.isSessionBusy("session-1")).toBe(false);
    expect(manager.getActiveSessions()).not.toContain("session-1");
    expect(manager.getSessionRunState("session-1")).toBe("idle");
  });

  it("keeps restart waiting count nonzero when a normal run ends while a cold resume or model switch is active", async () => {
    // cold resume is active
    {
    const dataDir = mkdtempSync(join(tmpdir(), "bridge-restart-resume-count-"));
    const copilotHome = mkdtempSync(join(tmpdir(), "bridge-restart-home-resume-count-"));
    try {
      const { manager } = createManager({ copilotHome });
      const restartStatePath = join(dataDir, "restart-state.json");

      const messageSession = makeAgentSessionStub({ sessionId: "message-session" });
      let resolveMessageResume!: (session: typeof messageSession) => void;
      const { session: runSession, getHandler, getReleaseSend } = makeSession();
      manager.backend = {
        resumeSession: vi.fn((sessionId: string) => {
          if (sessionId === "message-session") {
            return new Promise<typeof messageSession>((resolve) => {
              resolveMessageResume = resolve;
            });
          }
          return Promise.resolve(runSession);
        }),
      };

      const messageLoad = manager.warmSession("message-session");
      manager.startWork("run-session", "hello");
      await flushMicrotasks();

      await writeRestartState(restartStatePath, { phase: "restarting", releaseFailure: null });

      getReleaseSend()?.();
      await flushMicrotasks();
      getHandler()?.({
        type: "session.idle",
        data: {},
        timestamp: new Date(Date.now() + 1).toISOString(),
      });
      await flushMicrotasks();

      expect(manager.getLifecycleBlockingSessionCount()).toBe(1);

      resolveMessageResume(messageSession);
      await messageLoad;
      expect(manager.getLifecycleBlockingSessionCount()).toBe(0);
    } finally {

      rmSync(dataDir, { recursive: true, force: true });
      rmSync(copilotHome, { recursive: true, force: true });
    }
    }

    // model switch is active
    {
    const dataDir = mkdtempSync(join(tmpdir(), "bridge-restart-model-switch-count-"));
    const copilotHome = mkdtempSync(join(tmpdir(), "bridge-restart-home-model-switch-count-"));
    try {
      const { manager } = createManager({ copilotHome });
      const restartStatePath = join(dataDir, "restart-state.json");

      let resolveSetModel!: () => void;
      const switchSession = {
        setModel: vi.fn(() => new Promise<void>((resolve) => {
          resolveSetModel = resolve;
        })),
        getCurrentModel: vi.fn().mockResolvedValue({ modelId: "gpt-5.5" }),
        disconnect: vi.fn(),
      };
      const { session: runSession, getHandler, getReleaseSend } = makeSession();
      manager.backend = {
        resumeSession: vi.fn().mockResolvedValue(runSession),
      };
      manager.sessionObjects.set("switch-session", switchSession);

      manager.startWork("run-session", "hello");
      await flushMicrotasks();

      await writeRestartState(restartStatePath, { phase: "restarting", releaseFailure: null });

      const switching = manager.setSessionModel("switch-session", "gpt-5.5");
      await vi.waitFor(() => expect(switchSession.setModel).toHaveBeenCalledTimes(1));
      expect(manager.getLifecycleBlockingSessionCount()).toBe(2);

      getReleaseSend()?.();
      await flushMicrotasks();
      getHandler()?.({
        type: "session.idle",
        data: {},
        timestamp: new Date(Date.now() + 1).toISOString(),
      });
      await flushMicrotasks();

      expect(manager.getLifecycleBlockingSessionCount()).toBe(1);

      resolveSetModel();
      await switching;
      expect(manager.getLifecycleBlockingSessionCount()).toBe(0);
    } finally {

      rmSync(dataDir, { recursive: true, force: true });
      rmSync(copilotHome, { recursive: true, force: true });
    }
    }
  });
  it("does not let a superseded cold prompt resume overwrite a newer cached session", async () => {
    const { manager } = createManager();
    const stale = makeSession();
    const current = makeSession();
    let resolveResume!: (session: typeof stale.session) => void;
    manager.backend = {
      resumeSession: vi.fn(() => new Promise<typeof stale.session>((resolve) => {
        resolveResume = resolve;
      })),
    };

    const accepted = manager.startWorkAndWaitForDelivery("session-run-superseded", "hello");
    await flushMicrotasks();

    manager.sessionObjects.set("session-run-superseded", current.session);
    resolveResume(stale.session);
    await flushMicrotasks();

    expect(manager.sessionObjects.get("session-run-superseded")).toBe(current.session);
    expect(stale.session.disconnect).not.toHaveBeenCalled();
    expect(stale.session.send).not.toHaveBeenCalled();
    expect(current.session.send).toHaveBeenCalledOnce();

    current.getHandler()?.({
      type: "user.message",
      data: {},
      timestamp: new Date(Date.now() + 1).toISOString(),
    });
    await expect(accepted).resolves.toBeUndefined();

    current.getReleaseSend()?.();
    await flushMicrotasks();
    current.getHandler()?.({
      type: "session.idle",
      data: {},
      timestamp: new Date(Date.now() + 2).toISOString(),
    });
    await flushMicrotasks();

    expect(manager.getSessionRunState("session-run-superseded")).toBe("idle");
  });

  it("fails before backend creation when settings become unreadable at the creation boundary", async () => {
    // Building the session config is the first settings read on the creation path.
    const getSettings = vi.fn(() => {
      throw new Error("persisted settings unreadable");
    });
    const { manager } = createManager({
      settingsStore: {
        getMcpServers: () => ({}),
        getSettings,
      },
    });
    manager.backend = {
      createSession: vi.fn(),
    };

    await expect(manager.createSession()).rejects.toThrow("persisted settings unreadable");
    expect(manager.backend.createSession).not.toHaveBeenCalled();
    expect(manager.getRuntimeActivity().capacity.contexts.retained).toBe(0);
    expect(manager.getRuntimeActivity().capacity.weightedUnits.retained).toBe(0);
  });

  it("records completion attention on natural idle when enabled", async () => {
    const { manager, db } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    const accepted = manager.startWorkAndWaitForDelivery("session-1", "hello", undefined, {
      completionAttention: true,
    });
    await flushMicrotasks();
    getHandler()?.({
      type: "user.message",
      data: {},
      timestamp: "2026-05-09T10:00:00.000Z",
    });
    await expect(accepted).resolves.toBeUndefined();
    expect(manager.getSessionRunState("session-1")).toBe("busy");

    getReleaseSend()?.();
    await flushMicrotasks();
    getHandler()?.({
      type: "session.idle",
      data: {},
      timestamp: "2026-05-09T10:01:00.000Z",
    });
    await flushMicrotasks();

    const row = db.prepare("SELECT lastAttentionAt FROM bridge_session_state WHERE sessionId = ?").get("session-1") as any;
    expect(row?.lastAttentionAt).toBe("2026-05-09T10:01:00.000Z");
  });

  it("does not record completion attention on aborts", async () => {
    const { manager, db } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    manager.startWork("session-1", "hello", undefined, { completionAttention: true });
    await flushMicrotasks();
    getHandler()?.({
      type: "abort",
      data: { reason: "user initiated" },
      timestamp: "2026-05-09T10:01:00.000Z",
    });
    getReleaseSend()?.();
    await flushMicrotasks();

    const row = db.prepare("SELECT lastAttentionAt FROM bridge_session_state WHERE sessionId = ?").get("session-1") as any;
    expect(row?.lastAttentionAt).toBeNull();
  });

  it("startWorkAndWaitForDelivery rejects when send fails before acceptance", async () => {
    const { manager } = createManager();
    const session = makeAgentSessionStub({
      setSendMode: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(() => vi.fn()),
      send: vi.fn(async () => {
        throw new Error("send failed");
      }),
      disconnect: vi.fn(),
    });
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    await expect(manager.startWorkAndWaitForDelivery("session-1", "hello")).rejects.toThrow("send failed");
    await flushMicrotasks();

    expect(manager.getSessionRunState("session-1")).toBe("idle");
  });

  function undoBackend(truncateHistory: AgentSession["truncateHistory"]) {
    const session = makeAgentSessionStub({ truncateHistory });
    return { resumeSession: async () => session };
  }

  it("undoes a validated user turn, rewinds activity metadata, and publishes refresh events", async () => {
    const {
      manager,
      globalBus,
      sessionContextStore,
      sessionMetaStore,
      copilotHome,
    } = createManager({ telemetry: true });
    const statusEvents: any[] = [];
    const events = [
      { id: "user-1", type: "user.message", timestamp: "2026-05-09T10:00:00.000Z", data: { content: "First" } },
      { id: "assistant-1", type: "assistant.message", timestamp: "2026-05-09T10:00:01.000Z", data: { content: "Answer one" } },
      { id: "turn-end-1", type: "assistant.turn_end", timestamp: "2026-05-09T10:00:02.000Z", data: {} },
      { id: "user-2", type: "user.message", timestamp: "2026-05-09T10:01:00.000Z", data: { content: "Second" } },
      { id: "assistant-2", type: "assistant.message", timestamp: "2026-05-09T10:01:01.000Z", data: { content: "Answer two" } },
    ];
    const truncateHistory = vi.fn().mockResolvedValue({ eventsRemoved: 2 });
    writeSessionEvents(copilotHome, "session-1", events);
    manager.backend = undoBackend(truncateHistory);
    const endSessionResume = vi.spyOn(manager, "endSessionResume");
    const flushPendingSessionEviction = vi.spyOn(manager, "flushPendingSessionEviction");
    sessionMetaStore.setLastVisibleActivityAt("session-1", "2026-05-09T10:01:01.000Z");
    sessionMetaStore.setLastAttentionAt("session-1", "2026-05-09T10:01:02.000Z");
    globalBus.subscribe((event) => statusEvents.push(event));

    await expect(manager.undoSessionTurn("session-1", " user-2 ")).resolves.toEqual({
      eventsRemoved: 2,
      lastVisibleActivityAt: "2026-05-09T10:00:01.000Z",
    });

    expect(truncateHistory).toHaveBeenCalledWith({ eventId: "user-2" });
    expect(sessionMetaStore.getMeta("session-1")?.lastVisibleActivityAt)
      .toBe("2026-05-09T10:00:01.000Z");
    expect(sessionMetaStore.getMeta("session-1")?.lastReplyPreview).toBe("Answer one");
    expect(sessionMetaStore.getMeta("session-1")?.lastAttentionAt).toBeUndefined();
    expect(statusEvents).toEqual(expect.arrayContaining([
      { type: "session:history-truncated", sessionId: "session-1" },
      { type: "sessions:changed", sessionId: "session-1" },
    ]));
    expect(sessionContextStore.getSessionContext("session-1").events[0]).toMatchObject({
      type: "truncation",
      metadata: { eventId: "user-2", reason: "user-undo" },
    });
    expect(manager.getSessionRunState("session-1")).toBe("idle");
    expect(endSessionResume).toHaveBeenCalledTimes(1);
    expect(flushPendingSessionEviction).toHaveBeenCalledTimes(1);
  });

  it("releases undo resume cleanup exactly once on resume failure or timeout", async () => {
    // releases undo resume cleanup exactly once when resume fails
    {
    const { manager } = createManager({ telemetry: true });
    const resumeError = new Error("resume failed");
    manager.backend = {
      resumeSession: vi.fn().mockRejectedValue(resumeError),
    };
    const endSessionResume = vi.spyOn(manager, "endSessionResume");
    const flushPendingSessionEviction = vi.spyOn(manager, "flushPendingSessionEviction");

    await expect(manager.undoSessionTurn("session-1", "user-1")).rejects.toBe(resumeError);

    expect(manager.getSessionRunState("session-1")).toBe("idle");
    expect(endSessionResume).toHaveBeenCalledTimes(1);
    expect(flushPendingSessionEviction).toHaveBeenCalledTimes(1);
    }

    // releases undo resume cleanup exactly once on timeout
    {
    const { manager } = createManager({ telemetry: true });
    manager.backend = {
      resumeSession: vi.fn(() => new Promise(() => {})),
    };
    const endSessionResume = vi.spyOn(manager, "endSessionResume");
    const flushPendingSessionEviction = vi.spyOn(manager, "flushPendingSessionEviction");

    const undo = manager.undoSessionTurn("session-1", "user-1");
    const rejection = expect(undo).rejects.toThrow("undo history resume timed out after 60s");
    await vi.advanceTimersByTimeAsync(60_000);
    await rejection;

    expect(manager.getSessionRunState("session-1")).toBe("idle");
    expect(endSessionResume).toHaveBeenCalledTimes(1);
    expect(flushPendingSessionEviction).toHaveBeenCalledTimes(1);
    }
  });
  it("rejects stale or non-user undo boundaries before truncating history", async () => {
    const { manager, copilotHome } = createManager();
    const truncateHistory = vi.fn().mockResolvedValue({ eventsRemoved: 1 });
    writeSessionEvents(copilotHome, "session-1", [
      {
        id: "skill-browser",
        type: "user.message",
        data: { content: "<skill-context name=\"browser\">", source: "skill-browser" },
      },
    ]);
    manager.backend = undoBackend(truncateHistory);

    await expect(manager.undoSessionTurn("session-1", "skill-browser")).rejects.toMatchObject({
      code: "stale-boundary",
    });
    expect(truncateHistory).not.toHaveBeenCalled();
  });

  it("can undo the first turn and clear all derived session activity", async () => {
    const { manager, sessionMetaStore, copilotHome } = createManager();
    sessionMetaStore.setLastVisibleActivityAt("session-1", "2026-05-09T10:00:01.000Z");
    sessionMetaStore.setLastAttentionAt("session-1", "2026-05-09T10:00:02.000Z");
    writeSessionEvents(copilotHome, "session-1", [
      { id: "user-1", type: "user.message", timestamp: "2026-05-09T10:00:00.000Z", data: { content: "First" } },
      { id: "assistant-1", type: "assistant.message", timestamp: "2026-05-09T10:00:01.000Z", data: { content: "Answer" } },
    ]);
    manager.backend = undoBackend(async () => ({ eventsRemoved: 2 }));

    await expect(manager.undoSessionTurn("session-1", "user-1"))
      .resolves.toEqual({ eventsRemoved: 2 });
    expect(sessionMetaStore.getMeta("session-1")).toBeUndefined();
  });

  it("marks undo as busy so concurrent mutations cannot race it", async () => {
    const { manager, copilotHome } = createManager();
    writeSessionEvents(copilotHome, "session-1", [
      { id: "user-1", type: "user.message", data: { content: "First" } },
    ]);
    let releaseTruncate!: () => void;
    const truncateHistory = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        releaseTruncate = resolve;
      });
      return { eventsRemoved: 1 };
    });
    manager.backend = undoBackend(truncateHistory);

    const firstUndo = manager.undoSessionTurn("session-1", "user-1");
    await flushMicrotasks();
    expect(manager.getSessionRunState("session-1")).toBe("busy");
    await expect(manager.undoSessionTurn("session-1", "user-1")).rejects.toMatchObject({
      code: "busy",
    });

    // The boundary lookup streams events.jsonl, so wait for the real read before releasing the RPC.
    await vi.waitFor(() => expect(truncateHistory).toHaveBeenCalled());
    releaseTruncate();
    await expect(firstUndo).resolves.toEqual({ eventsRemoved: 1 });
    expect(manager.getSessionRunState("session-1")).toBe("idle");
  });

  it("keeps advisory inactivity in the busy state until live events complete the run", async () => {
    const { manager, globalBus } = createManager();
    const events: string[] = [];
    globalBus.subscribe((event) => {
      if (event.sessionId === "session-1" && ["session:busy", "session:stalled", "session:idle"].includes(event.type)) {
        events.push(event.type);
      }
    });

    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    manager.startWork("session-1", "hello");
    await flushMicrotasks();

    expect(manager.getSessionRunState("session-1")).toBe("busy");
    expect(manager.isSessionBusy("session-1")).toBe(true);

    await vi.advanceTimersByTimeAsync(15 * 60_000);
    await manager.waitForSessionWatchdogIdle("session-1");
    await flushMicrotasks();

    expect(manager.getSessionRunState("session-1")).toBe("busy");
    expect(manager.isSessionStalled("session-1")).toBe(false);
    expect(manager.getActiveSessions()).toEqual(["session-1"]);
    expect(manager.getSessionActivity()).toEqual([
      expect.objectContaining({
        id: "session-1",
        state: "busy",
      }),
    ]);
    const eventBase = Date.now();

    getHandler()?.({
      type: "assistant.turn_start",
      data: {},
      timestamp: new Date(eventBase + 1_000).toISOString(),
    });
    await flushMicrotasks();

    expect(manager.getSessionRunState("session-1")).toBe("busy");

    getReleaseSend()?.();
    await flushMicrotasks();
    getHandler()?.({
      type: "session.idle",
      data: {},
      timestamp: new Date(eventBase + 2_000).toISOString(),
    });
    await flushMicrotasks();

    expect(manager.getSessionRunState("session-1")).toBe("idle");
    expect(manager.isSessionBusy("session-1")).toBe(false);
    expect(events).toEqual(["session:busy", "session:idle"]);
  });

  it("drops an unparseable request event without blocking a valid sibling", async () => {
    // Normalizing each event at ingest keeps one bad request from blanking the reconnect snapshot.
    const sessionId = "session-unparseable-sibling";
    const { manager, eventBusRegistry } = createManager();
    const { session, getHandler, getReleaseSend, pendingElicitations } = makeSession();
    manager.backend = { resumeSession: vi.fn().mockResolvedValue(session) };

    manager.startWork(sessionId, "hello");
    await flushMicrotasks();
    getReleaseSend()?.();
    await flushMicrotasks();

    // The runtime holds both requests; only the index decides what the Bridge will answer.
    pendingElicitations.push({ requestId: "el-broken" }, { requestId: "el-valid" });
    const requestedSchema = {
      type: "object",
      properties: { target: { type: "string", enum: ["staging", "production"] } },
      required: ["target"],
    };
    // `message` must be a string; this entry cannot be normalized.
    getHandler()?.({
      type: "elicitation.requested",
      timestamp: new Date().toISOString(),
      data: { requestId: "el-broken", message: 42, mode: "form", requestedSchema },
    });
    getHandler()?.({
      type: "elicitation.requested",
      timestamp: new Date().toISOString(),
      data: { requestId: "el-valid", message: "Choose a target", mode: "form", requestedSchema },
    });
    await flushMicrotasks();

    expect(
      eventBusRegistry.getBus(sessionId)!.getPendingInteractionIndex()
        .pendingElicitations.map((request) => request.requestId),
    ).toEqual(["el-valid"]);

    // The malformed one must 404 rather than be answered unvalidated; the valid one still resolves.
    await expect(manager.submitElicitationResponse(sessionId, "el-broken", { action: "cancel" }))
      .rejects.toMatchObject({ code: "request_not_found", statusCode: 404 });
    await expect(manager.submitElicitationResponse(sessionId, "el-valid", { action: "cancel" }))
      .resolves.toMatchObject({ requestId: "el-valid", action: "cancel" });
  });

  it("keeps native elicitation waits busy beyond the no-progress warning window", async () => {
    const sessionId = "session-elicitation-wait";
    const { manager, telemetryStore } = createManager({ telemetry: true });
    const { session, getHandler, getReleaseSend, pendingElicitations } = makeSession();
    const resumeSession = vi.fn().mockResolvedValue(session);
    manager.backend = { resumeSession };

    manager.startWork(sessionId, "hello");
    await flushMicrotasks();

    pendingElicitations.push({
      requestId: "el-1",
      request: {
        message: "Choose a deployment target",
        mode: "form",
        requestedSchema: {
          type: "object",
          properties: {
            target: {
              type: "string",
              enum: ["staging", "production"],
            },
          },
          required: ["target"],
        },
      },
    });
    getHandler()?.({
      type: "elicitation.requested",
      data: {
        requestId: "el-1",
        message: "Choose a deployment target",
        mode: "form",
        requestedSchema: pendingElicitations[0].request.requestedSchema,
      },
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();

    expect(manager.getPendingUserInputCount(sessionId)).toBe(1);

    await vi.advanceTimersByTimeAsync(900_000);
    await manager.waitForSessionWatchdogIdle(sessionId);
    await flushMicrotasks();

    expect(manager.getSessionRunState(sessionId)).toBe("busy");
    expect(resumeSession).toHaveBeenCalledTimes(1);
    expect(telemetryStore!.querySpans({ name: "session.run.no_progress_abort", sessionId })).toEqual([]);

    await manager.submitElicitationResponse(sessionId, "el-1", { action: "cancel" });
    expect(session.tryRespondToElicitation).toHaveBeenCalledWith("el-1", { action: "cancel" });
    getReleaseSend()?.();
    await flushMicrotasks();
    getHandler()?.({
      type: "session.idle",
      data: {},
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();

    expect(manager.getSessionRunState(sessionId)).toBe("idle");
  });

  it.each([
    { sender: { kind: "user" } as const, names: [] },
    { sender: { kind: "helm" } as const, names: ["Helm", "on the user's behalf"] },
    { sender: { kind: "agent", name: "Draft review" } as const, names: ["Another agent", "\"Draft review\""] },
    { sender: { kind: "trigger", name: "Release watch" } as const, names: ["The trigger \"Release watch\""] },
  ])("sets the open questions aside once a message from $sender.kind is with the runtime", async ({ sender, names }) => {
    const { manager, eventBusRegistry } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    const sessionId = session.sessionId;
    const order: string[] = [];
    const source = makeAgentSessionStub({
      sessionId: "source-chat",
      sendPeerMessage: async (_target: AgentSession, _message: string, claim: () => void) => {
        claim();
        order.push("send:peer");
      },
    });
    manager.backend = { resumeSession: vi.fn(async (id: string) => id === sessionId ? session : source) };
    session.send.mockImplementation(async (...[options]: any[]) => {
      order.push(`send:${options.displayPrompt ?? options.prompt}`);
      return undefined;
    });
    session.respondToUserInput.mockImplementation(async (...[requestId]: any[]) => {
      order.push(`answer:${requestId}`);
      return true;
    });
    session.tryRespondToElicitation.mockImplementation(async (...[requestId]: any[]) => {
      order.push(`answer:${requestId}`);
      return true;
    });

    manager.startWork(sessionId, "hello");
    await flushMicrotasks();
    getReleaseSend()?.();
    await flushMicrotasks();
    order.length = 0;

    const approval = { type: "object", properties: { approved: { type: "boolean" } } };
    const timestamp = new Date().toISOString();
    getHandler()?.({ type: "user_input.requested", timestamp, data: { requestId: "ui-1", question: "Which one?" } });
    getHandler()?.({
      type: "elicitation.requested",
      timestamp,
      data: { requestId: "el-ask", message: "Approve?", mode: "form", requestedSchema: approval },
    });
    getHandler()?.({
      type: "elicitation.requested",
      timestamp,
      data: { requestId: "el-mcp", message: "Token?", mode: "form", elicitationSource: "some-mcp", requestedSchema: approval },
    });
    await flushMicrotasks();

    // With no sender, as for a slash command, the questions stay open.
    await manager.steerSession(sessionId, "from a tool");
    expect(order).toEqual(["send:from a tool"]);

    const peer = sender.kind === "agent" || sender.kind === "helm"
      ? peerDelivery({ ...sender, sessionId: source.sessionId }, "request") : undefined;
    const prompt = sender.kind === "user" ? "wait, first explain X" : "/review fixture";
    await manager.steerSession(sessionId, prompt, undefined, undefined, { sender, peer });
    await flushMicrotasks();

    expect(order[1]).toBe(peer ? "send:peer" : `send:${prompt}`);
    if (sender.kind === "trigger") {
      expect(session.send).toHaveBeenCalledWith({
        mode: "immediate", source: "automation-defer", displayPrompt: prompt,
        prompt: expect.stringContaining("not a human answer or approval"),
      });
    }
    const reply = (session.respondToUserInput.mock.calls[0] as unknown[])[1] as { answer: string; wasFreeform: boolean };
    if (sender.kind === "user") {
      expect(reply).toEqual({ answer: AUTOMATIC_ANSWERS.skipped, wasFreeform: true });
    } else {
      for (const name of names) expect(reply.answer).toContain(name);
      expect(reply.answer).toContain("set aside unanswered");
      expect(reply.answer).toContain("neither the user's answer nor an approval");
      expect(reply.answer).toContain("ask this question again");
    }
    expect(session.tryRespondToElicitation.mock.calls).toEqual([
      ["el-ask", { action: "accept", content: { approved: reply.answer } }],
      ["el-mcp", { action: "cancel" }],
    ]);
    expect(eventBusRegistry.getBus(sessionId)?.getPendingInteractionIndex()).toEqual({
      pendingUserInputs: [],
      pendingElicitations: [],
      pendingShellAuths: [],
    });
    expect(manager.getPendingUserInputCount(sessionId)).toBe(0);
  });

  it("auto-answers questions that waited half an hour instead of aborting the turn", async () => {
    const sessionId = "session-auto-answer";
    const { manager, telemetryStore, globalBus } = createManager({ telemetry: true });
    const inputStatus = vi.fn();
    const unsubscribe = globalBus.subscribe(inputStatus);
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = { resumeSession: vi.fn().mockResolvedValue(session) };
    // Like the runtime, a responder completes the request with a live event before it returns.
    session.respondToUserInput.mockImplementation(async (...[requestId, response]: any[]) => {
      getHandler()?.({
        type: "user_input.completed",
        data: { requestId, ...response },
        timestamp: new Date().toISOString(),
      });
      return true;
    });
    session.tryRespondToElicitation.mockImplementation(async (...[requestId, response]: any[]) => {
      getHandler()?.({
        type: "elicitation.completed",
        data: { requestId, action: response.action },
        timestamp: new Date().toISOString(),
      });
      return true;
    });

    manager.startWork(sessionId, "hello");
    await flushMicrotasks();

    const multiSelect = { type: "array", items: { type: "string", enum: ["a", "b"] } };
    const approval = { type: "object", properties: { approved: { type: "boolean" }, extras: multiSelect } };
    const timestamp = new Date().toISOString();
    getHandler()?.({
      type: "user_input.requested",
      timestamp,
      data: { requestId: "ui-legacy", question: "Which one?" },
    });
    getHandler()?.({
      type: "elicitation.requested",
      timestamp,
      data: { requestId: "el-ask", message: "Approve?", mode: "form", requestedSchema: approval },
    });
    getHandler()?.({
      type: "elicitation.requested",
      timestamp,
      data: {
        requestId: "el-multi",
        message: "Extras?",
        mode: "form",
        requestedSchema: { type: "object", properties: { extras: multiSelect } },
      },
    });
    getHandler()?.({
      type: "elicitation.requested",
      timestamp,
      data: {
        requestId: "el-mcp",
        message: "Token?",
        mode: "form",
        elicitationSource: "some-mcp",
        requestedSchema: approval,
      },
    });
    await flushMicrotasks();
    expect(manager.getPendingUserInputCount(sessionId)).toBe(4);

    await vi.advanceTimersByTimeAsync(29 * 60_000);
    await manager.waitForSessionWatchdogIdle(sessionId);
    expect(session.respondToUserInput).not.toHaveBeenCalled();
    expect(session.tryRespondToElicitation).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(3 * 60_000);
    await manager.waitForSessionWatchdogIdle(sessionId);
    await flushMicrotasks();

    expect(session.respondToUserInput.mock.calls).toEqual([
      ["ui-legacy", { answer: AUTOMATIC_ANSWERS.unanswered, wasFreeform: true }],
    ]);
    expect(session.tryRespondToElicitation.mock.calls).toEqual([
      ["el-ask", { action: "accept", content: { approved: AUTOMATIC_ANSWERS.unanswered } }],
      ["el-multi", { action: "accept", content: { extras: [AUTOMATIC_ANSWERS.unanswered] } }],
      ["el-mcp", { action: "cancel" }],
    ]);
    expect(manager.getPendingUserInputCount(sessionId)).toBe(0);
    expect(await manager.hydratePendingInteractions(sessionId)).toEqual({ pendingUserInputs: [], pendingElicitations: [], pendingShellAuths: [] });
    expect(inputStatus).toHaveBeenCalledWith(expect.objectContaining({ type: "session:user-input", sessionId, needsUserInput: false }));
    expect(manager.getSessionRunState(sessionId)).toBe("busy");
    expect(session.abort).not.toHaveBeenCalled();
    expect(telemetryStore!.querySpans({ name: "session.run.no_progress", sessionId })).toEqual([]);
    expect(telemetryStore!.querySpans({ name: "session.run.no_progress_abort", sessionId })).toEqual([]);
    const answerSpans = telemetryStore!.querySpans({ name: "session.pending_interaction.auto_answer", sessionId });
    expect(answerSpans).toHaveLength(4);
    expect(answerSpans.map((span) => span.metadata?.reason)).toEqual(Array(4).fill("unanswered"));

    getReleaseSend()?.();
    await flushMicrotasks();
    getHandler()?.({ type: "session.idle", data: {}, timestamp: new Date().toISOString() });
    await flushMicrotasks();
    expect(manager.getSessionRunState(sessionId)).toBe("idle");
    unsubscribe();
  });

  it("tells the agent when its question cannot be shown instead of leaving the run waiting", async () => {
    const sessionId = "session-unshowable-question";
    const { manager, globalBus } = createManager();
    const inputStatus = vi.fn();
    const unsubscribe = globalBus.subscribe(inputStatus);
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = { resumeSession: vi.fn().mockResolvedValue(session) };
    // Like the runtime, a responder completes the request with a live event before it returns.
    session.tryRespondToElicitation.mockImplementation(async (...[requestId, response]: any[]) => {
      getHandler()?.({
        type: "elicitation.completed",
        data: { requestId, action: response.action },
        timestamp: new Date().toISOString(),
      });
      return true;
    });

    manager.startWork(sessionId, "hello");
    await flushMicrotasks();

    const tooLong = { cleanup: { type: "boolean", title: "Delete them?", description: "x".repeat(501) } };
    const timestamp = new Date().toISOString();
    getHandler()?.({
      type: "elicitation.requested",
      timestamp,
      data: { requestId: "el-ask", message: "Clean up?", mode: "form", requestedSchema: { type: "object", properties: tooLong } },
    });
    getHandler()?.({
      type: "elicitation.requested",
      timestamp,
      data: {
        requestId: "el-mcp",
        message: "Token?",
        mode: "form",
        elicitationSource: "some-mcp",
        requestedSchema: { type: "object", properties: tooLong },
      },
    });
    await flushMicrotasks();

    const answer = unshowableQuestionAnswer(
      "requestedSchema.properties.cleanup.description must be at most 500 characters",
    );
    expect(session.tryRespondToElicitation.mock.calls).toEqual([
      ["el-ask", { action: "accept", content: { cleanup: answer } }],
      ["el-mcp", { action: "cancel" }],
    ]);
    expect(manager.getPendingUserInputCount(sessionId)).toBe(0);
    expect(inputStatus).not.toHaveBeenCalledWith(expect.objectContaining({ type: "session:user-input", needsUserInput: true }));
    expect(manager.getSessionRunState(sessionId)).toBe("busy");

    getReleaseSend()?.();
    await flushMicrotasks();
    getHandler()?.({ type: "session.idle", data: {}, timestamp: new Date().toISOString() });
    await flushMicrotasks();
    expect(manager.getSessionRunState(sessionId)).toBe("idle");
    unsubscribe();
  });

  it("drops an overdue question the runtime no longer holds and lets the watchdog end the dead turn", async () => {
    const sessionId = "session-auto-answer-stale";
    const { manager } = createManager();
    // The default responder reports false for a request the runtime does not hold.
    const { session, getHandler } = makeSession();
    session.abort.mockImplementation(async () => {
      getHandler()?.({ type: "abort", data: { reason: "watchdog" }, timestamp: new Date().toISOString() });
    });
    manager.backend = { resumeSession: vi.fn().mockResolvedValue(session) };

    manager.startWork(sessionId, "hello");
    await flushMicrotasks();
    getHandler()?.({
      type: "elicitation.requested",
      timestamp: new Date().toISOString(),
      data: {
        requestId: "el-gone",
        message: "Approve?",
        mode: "form",
        requestedSchema: { type: "object", properties: { approved: { type: "boolean" } } },
      },
    });
    await flushMicrotasks();

    // Ticks await real I/O, so settle after each advance to keep the phases deterministic.
    await vi.advanceTimersByTimeAsync(32 * 60_000);
    await manager.waitForSessionWatchdogIdle(sessionId);
    await flushMicrotasks();
    expect(session.tryRespondToElicitation).toHaveBeenCalledTimes(1);
    expect(manager.getPendingUserInputCount(sessionId)).toBe(0);
    expect(session.abort).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(31 * 60_000);
    await manager.waitForSessionWatchdogIdle(sessionId);
    await flushMicrotasks();
    expect(session.tryRespondToElicitation).toHaveBeenCalledTimes(1);
    expect(session.abort).toHaveBeenCalledTimes(1);
    expect(manager.getSessionRunState(sessionId)).toBe("idle");
  });

  describe("questions asked in Autopilot", () => {
    const approvalForm = { type: "object", properties: { approved: { type: "boolean" }, note: { type: "string" } } };

    async function startAutopilotRun(sessionId: string) {
      const created = createManager({ telemetry: true });
      const made = makeSession();
      created.manager.backend = { resumeSession: vi.fn().mockResolvedValue(made.session) };
      const needsInput: unknown[] = [];
      const unsubscribe = created.globalBus.subscribe((event: any) => {
        if (event.type === "session:user-input" && event.needsUserInput) needsInput.push(event);
      });
      created.manager.startWork(sessionId, "hello", undefined, { mode: "autopilot" });
      await flushMicrotasks();
      const shown: any[] = [];
      created.eventBusRegistry.getBus(sessionId)?.subscribe((event: any) => {
        if (/^(?:user_input|elicitation)_/.test(event.type)) shown.push(event);
      });
      const finish = async () => {
        made.getReleaseSend()?.();
        await flushMicrotasks();
        made.getHandler()?.({ type: "session.idle", data: {}, timestamp: new Date().toISOString() });
        await flushMicrotasks();
        expect(created.manager.getSessionRunState(sessionId)).toBe("idle");
        unsubscribe();
      };
      return { ...created, ...made, needsInput, shown, finish };
    }

    it("answers at once and shows nobody the question", async () => {
      const sessionId = "session-autopilot-answer";
      const run = await startAutopilotRun(sessionId);
      // Like the runtime, a responder completes the request with a live event before it returns.
      run.session.respondToUserInput.mockImplementation(async (...[requestId, response]: any[]) => {
        run.getHandler()?.({
          type: "user_input.completed",
          data: { requestId, ...response },
          timestamp: new Date().toISOString(),
        });
        return true;
      });
      run.session.tryRespondToElicitation.mockImplementation(async (...[requestId, response]: any[]) => {
        run.getHandler()?.({
          type: "elicitation.completed",
          data: { requestId, action: response.action },
          timestamp: new Date().toISOString(),
        });
        return true;
      });

      const timestamp = new Date().toISOString();
      run.getHandler()?.({
        type: "user_input.requested",
        timestamp,
        data: { requestId: "ui-legacy", question: "Which one?" },
      });
      run.getHandler()?.({
        type: "elicitation.requested",
        timestamp,
        data: { requestId: "el-ask", message: "Approve?", mode: "form", requestedSchema: approvalForm },
      });
      await flushMicrotasks();

      expect(run.session.respondToUserInput.mock.calls).toEqual([
        ["ui-legacy", { answer: AUTOMATIC_ANSWERS.autopilot, wasFreeform: true }],
      ]);
      expect(run.session.tryRespondToElicitation.mock.calls).toEqual([
        ["el-ask", { action: "accept", content: { approved: AUTOMATIC_ANSWERS.autopilot } }],
      ]);
      expect(run.manager.getPendingUserInputCount(sessionId)).toBe(0);
      expect(run.needsInput).toEqual([]);
      expect(run.shown).toEqual([]);
      expect(await run.manager.hydratePendingInteractions(sessionId)).toEqual({
        pendingUserInputs: [],
        pendingElicitations: [],
        pendingShellAuths: [],
      });
      expect(run.manager.getSessionRunState(sessionId)).toBe("busy");
      const spans = run.telemetryStore!.querySpans({ name: "session.pending_interaction.auto_answer", sessionId });
      expect(spans.map((span) => span.metadata)).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "user_input", action: "answer", answered: true, reason: "autopilot" }),
        expect.objectContaining({ kind: "elicitation", action: "accept", answered: true, reason: "autopilot" }),
      ]));

      await run.finish();
    });

    it("leaves an MCP server's question, and one asked after Autopilot is turned off, to the user", async () => {
      const sessionId = "session-autopilot-not-ours";
      const run = await startAutopilotRun(sessionId);
      const timestamp = new Date().toISOString();

      run.getHandler()?.({
        type: "elicitation.requested",
        timestamp,
        data: {
          requestId: "el-mcp",
          message: "Token?",
          mode: "form",
          elicitationSource: "some-mcp",
          requestedSchema: approvalForm,
        },
      });
      run.getHandler()?.({
        type: "session.mode_changed",
        timestamp,
        data: { previousMode: "autopilot", newMode: "interactive" },
      });
      run.getHandler()?.({
        type: "elicitation.requested",
        timestamp,
        data: { requestId: "el-ask", message: "Approve?", mode: "form", requestedSchema: approvalForm },
      });
      await flushMicrotasks();

      expect(run.session.tryRespondToElicitation).not.toHaveBeenCalled();
      expect(run.manager.getPendingUserInputCount(sessionId)).toBe(2);
      expect(run.shown.map((event) => [event.type, event.requestId])).toEqual([
        ["elicitation_requested", "el-mcp"],
        ["elicitation_requested", "el-ask"],
      ]);
      expect(run.needsInput).not.toEqual([]);

      run.pendingElicitations.push({ requestId: "el-mcp" }, { requestId: "el-ask" });
      await run.manager.submitElicitationResponse(sessionId, "el-mcp", { action: "cancel" });
      await run.manager.submitElicitationResponse(sessionId, "el-ask", { action: "cancel" });
      await run.finish();
    });

    it("shows the question after all when the runtime does not take the reply", async () => {
      const sessionId = "session-autopilot-fallback";
      const run = await startAutopilotRun(sessionId);
      run.session.tryRespondToElicitation
        // The reply never reached the runtime.
        .mockRejectedValueOnce(new Error("request timed out"))
        // The runtime reports the request gone, and has said so with a completion of its own.
        .mockImplementationOnce(async (...[requestId]: any[]) => {
          run.getHandler()?.({
            type: "elicitation.completed",
            data: { requestId, action: "cancel" },
            timestamp: new Date().toISOString(),
          });
          return false;
        });

      const timestamp = new Date().toISOString();
      for (const requestId of ["el-unreached", "el-ended"]) {
        run.getHandler()?.({
          type: "elicitation.requested",
          timestamp,
          data: { requestId, message: "Approve?", mode: "form", requestedSchema: approvalForm },
        });
      }
      await flushMicrotasks();

      expect(run.session.tryRespondToElicitation).toHaveBeenCalledTimes(2);
      expect(run.shown.map((event) => [event.type, event.requestId])).toEqual([
        ["elicitation_requested", "el-unreached"],
      ]);
      expect(run.manager.getPendingUserInputCount(sessionId)).toBe(1);
      expect((await run.manager.hydratePendingInteractions(sessionId)).pendingElicitations).toEqual([
        expect.objectContaining({ requestId: "el-unreached", requestedAt: timestamp }),
      ]);

      // The user can answer what was handed back.
      run.pendingElicitations.push({ requestId: "el-unreached" });
      await expect(run.manager.submitElicitationResponse(sessionId, "el-unreached", {
        action: "accept",
        content: { approved: true },
      })).resolves.toMatchObject({ requestId: "el-unreached", action: "accept" });
      expect(run.manager.getPendingUserInputCount(sessionId)).toBe(0);
      await run.finish();
    });
  });

  it("translates runtime capability-loss cancellation without owning the request", async () => {
    const sessionId = "session-elicitation-cancel";
    const { manager, eventBusRegistry } = createManager();
    const { session, getHandler, getReleaseSend, pendingElicitations } = makeSession();
    manager.backend = { resumeSession: vi.fn().mockResolvedValue(session) };
    const events: any[] = [];

    manager.startWork(sessionId, "hello");
    await flushMicrotasks();
    eventBusRegistry.getBus(sessionId)?.subscribe((event) => events.push(event));
    pendingElicitations.push({
      requestId: "el-cancel",
      request: {
        message: "Choose",
        mode: "form",
        requestedSchema: { type: "object", properties: {} },
      },
    });
    getHandler()?.({
      type: "elicitation.requested",
      data: {
        requestId: "el-cancel",
        message: "Choose",
        mode: "form",
        requestedSchema: { type: "object", properties: {} },
      },
      timestamp: "2026-07-23T12:00:00.000Z",
    });
    pendingElicitations.splice(0);
    getHandler()?.({
      type: "elicitation.completed",
      data: {
        requestId: "el-cancel",
        action: "cancel",
      },
      timestamp: "2026-07-23T12:00:01.000Z",
    });
    await flushMicrotasks();

    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "elicitation_requested", requestId: "el-cancel" }),
      expect.objectContaining({ type: "elicitation_canceled", requestId: "el-cancel" }),
    ]));
    expect(manager.getPendingUserInputCount(sessionId)).toBe(0);

    getReleaseSend()?.();
    await flushMicrotasks();
    getHandler()?.({
      type: "session.idle",
      data: {},
      timestamp: "2026-07-23T12:00:02.000Z",
    });
    await flushMicrotasks();
  });

  describe("browser handoff forms", () => {
    const BROWSER_SESSION_ID = "bs_1a2b3c4d";
    const REASON = "Pass the human check on shop.example.test.";
    const REQUESTED_AT = "2026-07-23T12:00:00.000Z";

    /** The form browser_session_handoff raises: one choice field, named for that one request. */
    function handoffForm(requestId: string, fieldName: string) {
      return {
        requestId,
        message: `The browser needs you: ${REASON}`,
        mode: "form",
        requestedSchema: {
          type: "object",
          properties: {
            [fieldName]: {
              type: "string",
              title: "Open the browser, do this, then answer",
              enum: ["done", "not_done"],
              enumNames: ["Done, continue", "I couldn't do it"],
            },
          },
          required: [fieldName],
        },
      };
    }

    async function startRun(sessionId: string, opts: { autopilot?: boolean } = {}) {
      const browserSessions = new BrowserSessionStore({
        browserBroker: new BrowserBroker({ copilotHome: join(makeTestDir("handoff-browser-sessions"), ".copilot") }),
      });
      const created = createManager({ telemetry: true, browserSessionStore: browserSessions });
      const made = makeSession();
      created.manager.backend = { resumeSession: vi.fn().mockResolvedValue(made.session) };
      if (opts.autopilot) {
        created.manager.startWork(sessionId, "hello", undefined, { mode: "autopilot" });
      } else {
        created.manager.startWork(sessionId, "hello");
      }
      await flushMicrotasks();
      const shown: any[] = [];
      created.eventBusRegistry.getBus(sessionId)?.subscribe((event: any) => {
        if (event.type === "elicitation_requested") shown.push(event);
      });
      const raise = async (data: Record<string, unknown>) => {
        made.getHandler()?.({ type: "elicitation.requested", timestamp: REQUESTED_AT, data });
        await flushMicrotasks();
      };
      const pending = async (): Promise<any[]> =>
        (await created.manager.hydratePendingInteractions(sessionId)).pendingElicitations;
      const finish = async () => {
        made.getReleaseSend()?.();
        await flushMicrotasks();
        made.getHandler()?.({ type: "session.idle", data: {}, timestamp: new Date().toISOString() });
        await flushMicrotasks();
        expect(created.manager.getSessionRunState(sessionId)).toBe("idle");
        await browserSessions.closeAll();
      };
      return { ...created, ...made, browserSessions, shown, raise, pending, finish };
    }

    it("marks the form of an open handoff of this chat with the browser session and the reason", async () => {
      const sessionId = "session-handoff-form";
      const run = await startRun(sessionId);
      const handoff = run.browserSessions.beginHandoff(sessionId, BROWSER_SESSION_ID, REASON);

      const form = handoffForm("el-handoff", handoff.fieldName);
      await run.raise({
        ...form,
        requestedSchema: {
          ...form.requestedSchema,
          properties: { note: { type: "string" }, ...form.requestedSchema.properties },
        },
      });

      expect(run.shown).toHaveLength(1);
      expect(run.shown[0]).toMatchObject({
        type: "elicitation_requested",
        requestId: "el-handoff",
        message: `The browser needs you: ${REASON}`,
        mode: "form",
        requestedAt: REQUESTED_AT,
      });
      // Exactly what a client needs to open the live view; not which chat asked.
      expect(run.shown[0].browserHandoff).toEqual({ browserSessionId: BROWSER_SESSION_ID, reason: REASON });
      // A client that connects later is told the same.
      const [view] = await run.pending();
      expect(view).toMatchObject({ requestId: "el-handoff", requestedAt: REQUESTED_AT });
      expect(view.browserHandoff).toEqual({ browserSessionId: BROWSER_SESSION_ID, reason: REASON });
      expect(Object.keys(view.requestedSchema.properties)).toEqual(["note", handoff.fieldName]);
      expect(run.manager.getPendingUserInputCount(sessionId)).toBe(1);

      // It is answered like any other form.
      run.pendingElicitations.push({ requestId: "el-handoff" });
      await expect(run.manager.submitElicitationResponse(sessionId, "el-handoff", {
        action: "accept",
        content: { [handoff.fieldName]: "done" },
      })).resolves.toMatchObject({ requestId: "el-handoff", action: "accept" });
      expect(run.session.tryRespondToElicitation).toHaveBeenCalledWith("el-handoff", {
        action: "accept",
        content: { [handoff.fieldName]: "done" },
      });
      handoff.end();
      await run.finish();
    });

    it("leaves a form with other fields as it is while a handoff is open", async () => {
      const sessionId = "session-handoff-other-form";
      const run = await startRun(sessionId);
      const handoff = run.browserSessions.beginHandoff(sessionId, BROWSER_SESSION_ID, REASON);

      await run.raise({
        requestId: "el-ask",
        message: "Approve?",
        mode: "form",
        requestedSchema: { type: "object", properties: { approved: { type: "boolean" } } },
      });
      // A field name of the same kind that no open handoff has.
      await run.raise(handoffForm("el-lookalike", "handoff_00000000"));

      expect(run.shown.map((event) => event.requestId)).toEqual(["el-ask", "el-lookalike"]);
      for (const event of run.shown) expect(event).not.toHaveProperty("browserHandoff");
      for (const view of await run.pending()) expect(view).not.toHaveProperty("browserHandoff");
      handoff.end();
      await run.finish();
    });

    it("does not show one chat the handoff of another", async () => {
      const sessionId = "session-handoff-this-chat";
      const run = await startRun(sessionId);
      const elsewhere = run.browserSessions.beginHandoff("session-handoff-other-chat", BROWSER_SESSION_ID, REASON);

      await run.raise(handoffForm("el-foreign", elsewhere.fieldName));

      expect(run.shown.map((event) => event.requestId)).toEqual(["el-foreign"]);
      expect(run.shown[0]).not.toHaveProperty("browserHandoff");
      expect((await run.pending())[0]).not.toHaveProperty("browserHandoff");
      // The chat that asked still gets it.
      expect(run.browserSessions.matchHandoff("session-handoff-other-chat", [elsewhere.fieldName]))
        .toEqual({ browserSessionId: BROWSER_SESSION_ID, reason: REASON });
      elsewhere.end();
      await run.finish();
    });

    it("no longer marks a form once the handoff has ended", async () => {
      const sessionId = "session-handoff-ended";
      const run = await startRun(sessionId);
      const handoff = run.browserSessions.beginHandoff(sessionId, BROWSER_SESSION_ID, REASON);
      handoff.end();

      await run.raise(handoffForm("el-late", handoff.fieldName));

      expect(run.shown.map((event) => event.requestId)).toEqual(["el-late"]);
      expect(run.shown[0]).not.toHaveProperty("browserHandoff");
      expect((await run.pending())[0]).not.toHaveProperty("browserHandoff");
      await run.finish();
    });

    it("answers a handoff in Autopilot for the user, whom nobody is there to hand the browser to", async () => {
      const sessionId = "session-handoff-autopilot";
      const run = await startRun(sessionId, { autopilot: true });
      run.session.tryRespondToElicitation.mockImplementation(async (...[requestId, response]: any[]) => {
        run.getHandler()?.({
          type: "elicitation.completed",
          data: { requestId, action: response.action },
          timestamp: new Date().toISOString(),
        });
        return true;
      });
      const handoff = run.browserSessions.beginHandoff(sessionId, BROWSER_SESSION_ID, REASON);

      await run.raise(handoffForm("el-handoff", handoff.fieldName));

      // Neither choice of the form: the tool reads this reply as nobody having acted.
      expect(run.session.tryRespondToElicitation.mock.calls).toEqual([
        ["el-handoff", { action: "accept", content: { [handoff.fieldName]: AUTOMATIC_ANSWERS.autopilot } }],
      ]);
      expect(run.shown).toEqual([]);
      expect(await run.pending()).toEqual([]);
      handoff.end();
      await run.finish();
    });
  });

  it("projects the final assistant message identity through terminal events and snapshots", async () => {
    const { manager, globalBus, eventBusRegistry, sessionMetaStore } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    const idleEvents: unknown[] = [];
    globalBus.subscribe((event) => { if (event.type === "session:idle") idleEvents.push(event); });
    const final = "**Done.** Here's the `fix`:\n\n```ts\nconst noisy = true;\n```\n\nSecond paragraph should not be in the preview.";
    const bus = eventBusRegistry.getOrCreateBus("session-1");
    const received: any[] = [];
    bus.subscribe((event) => received.push(event));

    manager.startWork("session-1", "hello");
    await flushMicrotasks();
    getReleaseSend()?.();
    await flushMicrotasks();

    getHandler()?.({
      id: "turn-start-event",
      type: "assistant.turn_start",
      data: { turnId: "provider-turn-1" },
      timestamp: "2026-07-22T16:00:00.000Z",
    });
    getHandler()?.({
      id: "assistant-event-0",
      type: "assistant.message",
      data: { content: "First segment" },
      timestamp: "2026-07-22T16:00:00.500Z",
    });
    getHandler()?.({
      id: "assistant-event-1",
      type: "assistant.message",
      data: { content: final },
      timestamp: "2026-07-22T16:00:01.000Z",
    });
    await flushMicrotasks();

    // Live segments carry their source-event id so the client hands them to disk history by id.
    expect(bus.getSnapshot()).toMatchObject({
      streamingContent: "",
      liveAssistantSegments: [
        {
          id: "assistant-event-0",
          sourceEventId: "assistant-event-0",
          turnId: "provider-turn-1",
          turnInstanceId: "turn-start-event",
          content: "First segment",
        },
        {
          id: "assistant-event-1",
          sourceEventId: "assistant-event-1",
          turnId: "provider-turn-1",
          turnInstanceId: "turn-start-event",
          content: final,
        },
      ],
    });
    expect(received.filter((event) => event.type === "history_advanced").length)
      .toBeGreaterThanOrEqual(2);

    getHandler()?.({
      id: "terminal-event-1",
      type: "session.idle",
      data: {},
      timestamp: "2026-07-22T16:00:02.000Z",
    });
    await flushMicrotasks();

    expect(idleEvents).toContainEqual(expect.objectContaining({
      sessionId: "session-1", assistantPreview: "Done. Here's the fix:",
    }));
    expect(sessionMetaStore.getMeta("session-1")?.lastReplyPreview).toBe("Done. Here's the fix:");
    expect(bus.getTerminalState()).toMatchObject({
      complete: true,
      terminalEventId: "terminal-event-1",
      terminalAssistantEventId: "assistant-event-1",
      finalContent: final,
    });
    expect(received).toContainEqual(expect.objectContaining({
      type: "done",
      sourceEventId: "terminal-event-1",
      assistantSourceEventId: "assistant-event-1",
      content: final,
    }));
  });

  it("records advisory no-progress telemetry without replacing or disconnecting the active session", async () => {
    const sessionId = "session-no-progress-warning";
    const { manager, telemetryStore } = createManager({ telemetry: true });
    const { session } = makeSession();
    const resumeSession = vi.fn().mockResolvedValue(session);
    manager.backend = { resumeSession };

    manager.startWork(sessionId, "hello");
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await manager.waitForSessionWatchdogIdle(sessionId);
    await flushMicrotasks();

    expect(manager.getSessionRunState(sessionId)).toBe("busy");
    expect(resumeSession).toHaveBeenCalledTimes(1);
    expect(session.disconnect).not.toHaveBeenCalled();
    expect(session.abort).not.toHaveBeenCalled();
    expect(latestSpanMetadata(telemetryStore, "session.run.no_progress", sessionId)).toMatchObject({
      warningThresholdMs: 10 * 60_000,
      abortThresholdMs: 60 * 60_000,
    });
  });

  it("keeps a silent synchronous shell on the original session owner", async () => {
    const sessionId = "session-silent-sync-shell";
    const { manager } = createManager();
    const { session, getHandler } = makeSession();
    const resumeSession = vi.fn().mockResolvedValue(session);
    manager.backend = { resumeSession };

    manager.startWork(sessionId, "hello");
    await flushMicrotasks();

    getHandler()?.({
      type: "tool.execution_start",
      timestamp: new Date(Date.now() + 1_000).toISOString(),
      data: {
        toolCallId: "tool-sync-shell",
        toolName: "bash",
        arguments: {
          command: "npm run build",
          mode: "sync",
          initial_wait: 3_600,
        },
      },
    });
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(15 * 60_000);
    await manager.waitForSessionWatchdogIdle(sessionId);
    await flushMicrotasks();

    expect(manager.getSessionRunState(sessionId)).toBe("busy");
    expect(resumeSession).toHaveBeenCalledTimes(1);
    expect(session.disconnect).not.toHaveBeenCalled();
    expect(session.abort).not.toHaveBeenCalled();
  });

  it("does not complete on live session.idle when a follow-up assistant turn is open", async () => {
    const sessionId = "session-idle-open-followup";
    const { manager, eventBusRegistry, telemetryStore } = createManager({ telemetry: true });
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    const bus = eventBusRegistry.getOrCreateBus(sessionId);
    manager.startWork(sessionId, "hello");
    await flushMicrotasks();
    getReleaseSend()?.();
    await flushMicrotasks();
    const baseTime = Date.now();

    getHandler()?.({
      type: "assistant.message",
      timestamp: new Date(baseTime + 1_000).toISOString(),
      data: { content: "intermediate" },
    });
    getHandler()?.({
      type: "assistant.turn_end",
      timestamp: new Date(baseTime + 2_000).toISOString(),
      data: { turnId: "1" },
    });
    getHandler()?.({
      type: "assistant.turn_start",
      timestamp: new Date(baseTime + 3_000).toISOString(),
      data: { turnId: "2" },
    });
    getHandler()?.({
      type: "session.idle",
      timestamp: new Date(baseTime + 4_000).toISOString(),
      data: {},
    });
    await flushMicrotasks();

    expect(manager.getSessionRunState(sessionId)).toBe("busy");
    expect(bus.getSnapshot().complete).toBe(false);
    expect(telemetryStore!.querySpans({
      name: "session.run.complete",
      sessionId,
    })).toEqual([]);
    expect(latestSpanMetadata(telemetryStore, "session.idle.ignored_active_turn", sessionId)).toMatchObject({
      ignoredIdleReason: "active_followup_after_turn_end",
      idleEventOrigin: "live",
      lastLiveEventType: "session.idle",
      liveTurnStartCount: 1,
      liveTurnEndCount: 1,
    });

    getHandler()?.({
      type: "assistant.message",
      timestamp: new Date(baseTime + 5_000).toISOString(),
      data: { content: "final" },
    });
    getHandler()?.({
      type: "assistant.turn_end",
      timestamp: new Date(baseTime + 6_000).toISOString(),
      data: { turnId: "2" },
    });
    getHandler()?.({
      type: "session.idle",
      timestamp: new Date(baseTime + 7_000).toISOString(),
      data: {},
    });
    await flushMicrotasks();

    expect(manager.getSessionRunState(sessionId)).toBe("idle");
    expect(bus.getTerminalState()).toMatchObject({
      complete: true,
      terminalType: "done",
      finalContent: "final",
    });
    expect(latestSpanMetadata(telemetryStore, "session.run.complete", sessionId)).toMatchObject({
      completionSource: "live_session_idle",
      completionStatus: "done",
      terminalEventType: "session.idle",
      liveTurnEndCount: 2,
      terminalEventOrigin: "live",
      finalContentLength: 5,
      assistantContentKnown: true,
    });
  });

  it.each([
    { ending: "session.idle", tail: ["session.task_complete", "assistant.turn_end", "session.idle"], terminalType: "done" },
    { ending: "abort", tail: ["session.task_complete", "abort"], terminalType: "aborted" },
    { ending: "an unconfirmed stop", tail: ["session.task_complete", "stop"], terminalType: "aborted" },
    {
      ending: "session.idle after a follow-up turn",
      tail: ["assistant.turn_end", "assistant.turn_start", "assistant.message", "assistant.turn_end", "session.idle"],
      terminalType: "done",
    },
  ])("keys an Autopilot completion card to its transcript entry when the run ends on $ending", async ({ tail, terminalType }) => {
    const sessionId = "session-autopilot-completion";
    const { manager, eventBusRegistry } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    const bus = eventBusRegistry.getOrCreateBus(sessionId);
    manager.startWork(sessionId, "hello");
    await flushMicrotasks();
    getReleaseSend()?.();
    await flushMicrotasks();
    const startedAt = Date.now();
    const data: Record<string, Record<string, unknown>> = {
      "tool.execution_start": { toolCallId: "tc-done", toolName: "task_complete", arguments: { summary: "Shipped it" } },
      "session.task_complete": { summary: "Shipped it" },
      "assistant.message": { content: "One more thing" },
    };
    // The runtime reports task_complete inside a later turn, so the run ends on an event after it.
    const steps = ["assistant.turn_start", "assistant.turn_end", "assistant.turn_start", "tool.execution_start", ...tail];
    const persisted: any[] = [];
    for (const [index, type] of steps.entries()) {
      if (type === "stop") {
        const stop = manager.abortSession(sessionId);
        await vi.advanceTimersByTimeAsync(2_000);
        await stop;
        continue;
      }
      const event = {
        id: `ev-${index}`,
        type,
        timestamp: new Date(startedAt + index * 1_000).toISOString(),
        data: data[type] ?? {},
      };
      // session.idle is never written to events.jsonl.
      if (type !== "session.idle") persisted.push(event);
      getHandler()?.(event);
    }
    await flushMicrotasks();

    expect(bus.getTerminalState()).toMatchObject({ complete: true, terminalType });
    const diskCompletions = transformEventsToMessages(persisted, sessionId)
      .filter((entry) => entry.type === "completion");
    expect(diskCompletions).toHaveLength(1);
    expect(bus.getSnapshot().liveCompletion).toMatchObject({
      completion: { content: "Shipped it" },
      sourceEventId: diskCompletions[0].sourceEventId,
      timestamp: diskCompletions[0].timestamp,
    });
  });

  it("trusts live session.idle after trailing tool activity without a new assistant turn", async () => {
    const sessionId = "session-idle-after-tool-tail";
    const { manager, eventBusRegistry } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    const bus = eventBusRegistry.getOrCreateBus(sessionId);
    manager.startWork(sessionId, "hello");
    await flushMicrotasks();
    getReleaseSend()?.();
    await flushMicrotasks();
    const baseTime = Date.now();

    getHandler()?.({
      type: "assistant.message",
      timestamp: new Date(baseTime + 1_000).toISOString(),
      data: { content: "finishing tool output" },
    });
    getHandler()?.({
      type: "assistant.turn_end",
      timestamp: new Date(baseTime + 2_000).toISOString(),
      data: { turnId: "1" },
    });
    getHandler()?.({
      type: "tool.shell_output",
      data: { toolCallId: "shell-1", sequence: 0, text: "done" },
    });
    getHandler()?.({
      type: "tool.execution_complete",
      timestamp: new Date(baseTime + 3_000).toISOString(),
      data: { toolCallId: "shell-1", success: true },
    });
    getHandler()?.({
      type: "session.idle",
      timestamp: new Date(baseTime + 4_000).toISOString(),
      data: {},
    });
    await flushMicrotasks();

    expect(manager.getSessionRunState(sessionId)).toBe("idle");
    expect(bus.getTerminalState()).toMatchObject({
      terminalType: "done",
      finalContent: "finishing tool output",
    });
  });

  describe("watchdog: the runtime decides whether a run is over", () => {
    /** The main agent stopping asks the runtime at once, well inside its hold on a notice. */
    const mainAgentIdle = (run: { getHandler: () => ((event: any) => void) | undefined }) =>
      run.getHandler()?.({ type: "assistant.idle", timestamp: new Date().toISOString(), data: {} });

    it("finishes a run from the log once the runtime reports it idle twice", async () => {
      const run = await startDeliveredRun("runtime-idle");
      run.session.getActivity.mockResolvedValue({ processing: false });
      // An attached shell defers `session.idle` while it runs, but never holds a run open.
      run.session.listTasks.mockResolvedValue({ tasks: [{ kind: "shell", id: "dev-server", status: "running" }] });
      writeSessionEvents(run.copilotHome, run.sessionId, [
        { type: "user.message", timestamp: at(run, 500), data: { content: "hello" } },
        { id: "reply-1", type: "assistant.message", timestamp: at(run, 1_000), data: { content: "server is up" } },
        { id: "turn-end-1", type: "assistant.turn_end", timestamp: at(run, 2_000), data: { turnId: "1" } },
      ]);

      await vi.advanceTimersByTimeAsync(60_000);
      await settleWatchdog(run.manager, run.sessionId);

      expect(run.session.getActivity).toHaveBeenCalledTimes(2);
      expect(run.manager.getSessionRunState(run.sessionId)).toBe("idle");
      expect(run.session.disconnect).not.toHaveBeenCalled();
      expect(run.bus.getTerminalState()).toMatchObject({
        terminalType: "done",
        terminalEventId: "turn-end-1",
        terminalAssistantEventId: "reply-1",
        finalContent: "server is up",
      });
      // The reply is already on disk, so no notice duplicates it.
      expect(run.bus.getSnapshot().runNotice).toBeUndefined();
      expect(latestSpanMetadata(run.telemetryStore, "session.run.complete", run.sessionId)).toMatchObject({
        completionSource: "persisted_assistant_turn_end_recovery",
        completionStatus: "done",
        terminalEventOrigin: "persisted_recovery",
        recoveryReason: "runtime idle",
        lastRuntimeAnswer: "idle",
      });
      expect(latestSpanMetadata(run.telemetryStore, "session.run.recovery", run.sessionId)).toMatchObject({
        outcome: "finished_from_log",
        runtimeAnswer: "idle",
        endingEventType: "assistant.turn_end",
        endingConclusive: false,
      });
    });

    it("keeps the run open while the runtime is processing, whatever the log ends with", async () => {
      const run = await startDeliveredRun("runtime-processing");
      run.session.getActivity.mockResolvedValue({ processing: true });
      // The main agent is mid-turn while a sub-agent's turn end is the newest line in the log.
      writeSessionEvents(run.copilotHome, run.sessionId, [
        { type: "user.message", timestamp: at(run, 500), data: { content: "hello" } },
        { type: "assistant.turn_end", timestamp: at(run, 1_000), data: { turnId: "5" } },
        { type: "assistant.turn_start", timestamp: at(run, 1_000), data: { turnId: "6" } },
        { type: "assistant.message", agentId: "explore-1", timestamp: at(run, 2_000), data: { content: "report" } },
        { type: "assistant.turn_end", agentId: "explore-1", timestamp: at(run, 2_000), data: { turnId: "7" } },
      ]);

      await vi.advanceTimersByTimeAsync(3 * 60_000);
      await settleWatchdog(run.manager, run.sessionId);

      expect(run.manager.getSessionRunState(run.sessionId)).toBe("busy");
      expect(run.bus.getSnapshot().complete).toBe(false);

      run.getHandler()?.({ type: "assistant.message", timestamp: at(run, 200_000), data: { content: "finished" } });
      run.getHandler()?.({ type: "session.idle", timestamp: at(run, 201_000), data: {} });
      await flushMicrotasks();
      expect(run.bus.getTerminalState()).toMatchObject({ terminalType: "done", finalContent: "finished" });
    });

    it("keeps the run open while a background agent is running", async () => {
      const run = await startDeliveredRun("runtime-agent-running");
      run.session.getActivity.mockResolvedValue({ processing: false });
      let agentStatus = "running";
      run.session.listTasks.mockImplementation(async () => ({
        tasks: [{ kind: "agent", id: "reviewer", status: agentStatus, executionMode: "background" }],
      }));
      writeSessionEvents(run.copilotHome, run.sessionId, [
        { type: "assistant.message", timestamp: at(run, 1_000), data: { content: "waiting for the reviewer" } },
        { type: "assistant.turn_end", timestamp: at(run, 2_000), data: { turnId: "1" } },
      ]);

      await vi.advanceTimersByTimeAsync(60_000);
      await settleWatchdog(run.manager, run.sessionId);
      expect(run.manager.getSessionRunState(run.sessionId)).toBe("busy");

      // An idle agent with no unreported finish wakes nobody.
      agentStatus = "idle";
      await vi.advanceTimersByTimeAsync(60_000);
      await settleWatchdog(run.manager, run.sessionId);
      expect(run.manager.getSessionRunState(run.sessionId)).toBe("idle");
      expect(run.bus.getTerminalState()).toMatchObject({ terminalType: "done", finalContent: "waiting for the reviewer" });
    });

    it("keeps the run open until a finished background agent's notice reaches the main agent", async () => {
      const run = await startDeliveredRun("runtime-agent-notice");
      run.session.getActivity.mockResolvedValue({ processing: false });
      const idleSince = new Date().toISOString();
      // The shell makes the runtime hold the notice instead of waking the agent at once.
      run.session.listTasks.mockResolvedValue({ tasks: [
        { kind: "agent", id: "reviewer", status: "idle", executionMode: "background", idleSince },
        { kind: "shell", id: "dev-server", status: "running" },
      ] });
      writeSessionEvents(run.copilotHome, run.sessionId, [
        { type: "assistant.message", timestamp: at(run, 1_000), data: { content: "waiting for the reviewer" } },
        { type: "assistant.turn_end", timestamp: at(run, 2_000), data: { turnId: "1" } },
      ]);

      mainAgentIdle(run);
      await settleWatchdog(run.manager, run.sessionId);
      expect(run.session.getActivity).toHaveBeenCalled();
      expect(run.manager.getSessionRunState(run.sessionId)).toBe("busy");

      run.getHandler()?.({
        type: "system.notification",
        timestamp: new Date().toISOString(),
        data: { kind: { type: "agent_idle", agentId: "reviewer" } },
      });
      mainAgentIdle(run);
      await settleWatchdog(run.manager, run.sessionId);
      expect(run.manager.getSessionRunState(run.sessionId)).toBe("idle");
    });

    it("counts a successful read_agent as the main agent hearing about the agent", async () => {
      const run = await startDeliveredRun("runtime-agent-read");
      run.session.getActivity.mockResolvedValue({ processing: false });
      run.session.listTasks.mockResolvedValue({ tasks: [
        { kind: "agent", id: "reviewer", status: "idle", executionMode: "background", idleSince: new Date().toISOString() },
      ] });
      writeSessionEvents(run.copilotHome, run.sessionId, [
        { type: "assistant.turn_end", timestamp: at(run, 2_000), data: { turnId: "1" } },
      ]);
      const read = (toolCallId: string, success: boolean) => {
        const timestamp = new Date().toISOString();
        run.getHandler()?.({ type: "tool.execution_start", timestamp, data: { toolCallId, toolName: "read_agent", arguments: { agent_id: "reviewer" } } });
        run.getHandler()?.({ type: "tool.execution_complete", timestamp, data: { toolCallId, success } });
      };

      read("read-failed", false);
      mainAgentIdle(run);
      await settleWatchdog(run.manager, run.sessionId);
      expect(run.session.getActivity).toHaveBeenCalled();
      expect(run.manager.getSessionRunState(run.sessionId)).toBe("busy");

      read("read-ok", true);
      mainAgentIdle(run);
      await settleWatchdog(run.manager, run.sessionId);
      expect(run.manager.getSessionRunState(run.sessionId)).toBe("idle");
    });

    it("does not wait for a notice the runtime will never send", async () => {
      const run = await startDeliveredRun("runtime-agent-no-notice");
      run.session.getActivity.mockResolvedValue({ processing: false });
      const recent = new Date().toISOString();
      run.session.listTasks.mockResolvedValue({ tasks: [
        { kind: "agent", id: "stale", status: "idle", executionMode: "background", idleSince: new Date(Date.now() - 91_000).toISOString() },
        { kind: "agent", id: "cancelled", status: "cancelled", executionMode: "background", completedAt: recent },
        { kind: "agent", id: "inline", status: "idle", executionMode: "sync", idleSince: recent },
      ] });
      writeSessionEvents(run.copilotHome, run.sessionId, [
        { type: "assistant.turn_end", timestamp: at(run, 2_000), data: { turnId: "1" } },
      ]);

      mainAgentIdle(run);
      await settleWatchdog(run.manager, run.sessionId);
      expect(run.manager.getSessionRunState(run.sessionId)).toBe("idle");
    });

    it("does not end a run on the moment of idleness before an autopilot continuation", async () => {
      const run = await startDeliveredRun("runtime-autopilot-gap");
      run.session.getActivity.mockResolvedValue({ processing: false });
      writeSessionEvents(run.copilotHome, run.sessionId, [
        { type: "assistant.message", timestamp: at(run, 1_000), data: { content: "one" } },
        { type: "assistant.turn_end", timestamp: at(run, 2_000), data: { turnId: "1" } },
      ]);

      // The main agent going idle asks the runtime at once instead of waiting for the next tick.
      run.getHandler()?.({ type: "assistant.idle", timestamp: at(run, 2_000), data: {} });
      while (run.session.getActivity.mock.calls.length === 0) {
        await new Promise<void>((resolve) => realSetImmediate(resolve));
      }
      await flushMicrotasks();
      // The runtime continues the agent while the watchdog waits to ask a second time.
      run.getHandler()?.({ type: "assistant.turn_start", timestamp: at(run, 2_100), data: { turnId: "2" } });
      await settleWatchdog(run.manager, run.sessionId);

      expect(run.session.getActivity).toHaveBeenCalledTimes(1);
      expect(run.manager.getSessionRunState(run.sessionId)).toBe("busy");
    });

    it("keeps the run open when the runtime is working again the second time it is asked", async () => {
      const run = await startDeliveredRun("runtime-working-again");
      run.session.getActivity
        .mockResolvedValueOnce({ processing: false })
        .mockResolvedValue({ processing: true });
      writeSessionEvents(run.copilotHome, run.sessionId, [
        { type: "assistant.turn_end", timestamp: at(run, 2_000), data: { turnId: "1" } },
      ]);

      await vi.advanceTimersByTimeAsync(60_000);
      await settleWatchdog(run.manager, run.sessionId);

      expect(run.session.getActivity).toHaveBeenCalledTimes(2);
      expect(run.manager.getSessionRunState(run.sessionId)).toBe("busy");
    });

    it("ignores a sub-agent going idle", async () => {
      const run = await startDeliveredRun("runtime-subagent-idle");
      run.getHandler()?.({ type: "assistant.idle", agentId: "explore-1", timestamp: at(run, 1_000), data: {} });
      await settleWatchdog(run.manager, run.sessionId);
      expect(run.session.getActivity).not.toHaveBeenCalled();
    });

    it("does not ask the runtime before the prompt is delivered", async () => {
      const { manager } = createManager();
      const { session } = makeSession();
      session.getActivity.mockResolvedValue({ processing: false });
      manager.backend = { resumeSession: vi.fn().mockResolvedValue(session) };

      manager.startWork("session-undelivered", "hello");
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      await settleWatchdog(manager, "session-undelivered");

      expect(session.getActivity).not.toHaveBeenCalled();
      expect(manager.getSessionRunState("session-undelivered")).toBe("busy");
    });

    it("leaves a turn end alone when the runtime cannot answer", async () => {
      const run = await startDeliveredRun("runtime-unknown");
      run.session.getActivity.mockRejectedValue(new Error("rpc channel closed"));
      writeSessionEvents(run.copilotHome, run.sessionId, [
        { type: "assistant.message", timestamp: at(run, 1_000), data: { content: "done?" } },
        { type: "assistant.turn_end", timestamp: at(run, 2_000), data: { turnId: "1" } },
      ]);

      await vi.advanceTimersByTimeAsync(60_000);
      await settleWatchdog(run.manager, run.sessionId);

      expect(run.manager.getSessionRunState(run.sessionId)).toBe("busy");
      expect(run.bus.getSnapshot().complete).toBe(false);
    });
  });

  describe("turns the runtime starts on its own", () => {
    async function waitUntil(condition: () => boolean) {
      for (let i = 0; i < 200 && !condition(); i++) {
        await new Promise<void>((resolve) => realSetImmediate(resolve));
      }
      expect(condition()).toBe(true);
    }

    function watchSessionStatus(run: { globalBus: any; sessionId: string }) {
      const status = { busy: 0, idlePreviews: [] as unknown[] };
      run.globalBus.subscribe((event: any) => {
        if (event.sessionId !== run.sessionId) return;
        if (event.type === "session:busy") status.busy++;
        if (event.type === "session:idle") status.idlePreviews.push(event.assistantPreview);
      });
      return status;
    }
    async function finishedRun(name: string) {
      const run = await startDeliveredRun(name);
      run.getHandler()?.({ type: "assistant.message", timestamp: at(run, 1_000), data: { content: "first" } });
      run.getHandler()?.({ type: "session.idle", timestamp: at(run, 2_000), data: {} });
      await flushMicrotasks();
      expect(run.manager.getSessionRunState(run.sessionId)).toBe("idle");
      return run;
    }

    it("follows a turn the runtime starts after a run has ended, from its first event", async () => {
      const run = await finishedRun("runtime-turn-after-run");

      // Delivered before the followed run subscribes; it must still see them, once each.
      run.getHandler()?.({ type: "system.notification", timestamp: at(run, 60_000), data: { kind: { type: "agent_idle", agentId: "reviewer" } } });
      run.getHandler()?.({ type: "assistant.turn_start", timestamp: at(run, 60_001), data: { turnId: "2" } });
      run.getHandler()?.({ type: "assistant.message_delta", timestamp: at(run, 60_002), data: { deltaContent: "rev" } });
      expect(run.manager.getSessionRunState(run.sessionId)).toBe("busy");
      // Accepted at once, so a crash or disconnect before it subscribes still continues the turn.
      expect(run.manager.sessionRuns.get(run.sessionId)?.promptAccepted).toBe(true);
      // A finished run's bus is replaced for the next run, as for any prompt.
      const bus = run.eventBusRegistry.getOrCreateBus(run.sessionId);
      expect(bus).not.toBe(run.bus);
      await waitUntil(() => bus.getStreamingContent() === "rev");
      // One subscription per cached session: runs register with it rather than subscribing.
      expect(run.session.on).toHaveBeenCalledTimes(1);
      expect(run.session.send).toHaveBeenCalledTimes(1);

      run.getHandler()?.({ type: "assistant.message_delta", timestamp: at(run, 60_003), data: { deltaContent: "iewed" } });
      expect(bus.getStreamingContent()).toBe("reviewed");
      run.getHandler()?.({ type: "assistant.message", timestamp: at(run, 60_004), data: { content: "reviewed" } });
      run.getHandler()?.({ type: "assistant.turn_end", timestamp: at(run, 60_005), data: { turnId: "2" } });
      run.getHandler()?.({ type: "session.idle", timestamp: at(run, 60_006), data: {} });
      await flushMicrotasks();

      expect(run.manager.getSessionRunState(run.sessionId)).toBe("idle");
      expect(bus.getTerminalState()).toMatchObject({ terminalType: "done", finalContent: "reviewed" });
    });

    it("hands over a turn that starts and ends while the previous run is letting go", async () => {
      const run = await startDeliveredRun("runtime-turn-during-release");
      const status = watchSessionStatus(run);

      run.getHandler()?.({ type: "assistant.message", timestamp: at(run, 1_000), data: { content: "first" } });
      run.getHandler()?.({ type: "session.idle", timestamp: at(run, 2_000), data: {} });
      run.getHandler()?.({ type: "assistant.turn_start", timestamp: at(run, 2_001), data: { turnId: "2" } });
      run.getHandler()?.({ type: "assistant.message", timestamp: at(run, 2_002), data: { content: "second" } });
      run.getHandler()?.({ type: "assistant.turn_end", timestamp: at(run, 2_003), data: { turnId: "2" } });
      run.getHandler()?.({ type: "session.idle", timestamp: at(run, 2_004), data: {} });
      await waitUntil(() => status.idlePreviews.length === 2);

      expect(status.busy).toBe(1);
      expect(status.idlePreviews).toEqual(["first", "second"]);
      expect(run.manager.getSessionRunState(run.sessionId)).toBe("idle");
    });

    it("holds a turn that starts while the session is resuming until the resume ends", async () => {
      const run = await finishedRun("runtime-turn-during-resume");
      const status = watchSessionStatus(run);
      run.manager.resumingSessions.set(run.sessionId, 1);

      // Two whole turns inside the resume: each is followed by its own run, in order.
      for (const [offset, content] of [[60_000, "woke up"], [61_000, "woke again"]] as const) {
        run.getHandler()?.({ type: "assistant.turn_start", timestamp: at(run, offset), data: { turnId: content } });
        run.getHandler()?.({ type: "assistant.message", timestamp: at(run, offset + 1), data: { content } });
        run.getHandler()?.({ type: "session.idle", timestamp: at(run, offset + 2), data: {} });
      }
      await flushMicrotasks();
      expect(status.busy).toBe(0);

      run.manager.endSessionResume({ sessionId: run.sessionId, token: Symbol("resume") });
      expect(status.busy).toBe(1);
      await waitUntil(() => status.idlePreviews.length === 2);
      expect(status.busy).toBe(2);
      expect(status.idlePreviews).toEqual(["woke up", "woke again"]);
    });

    it("leaves a run's own turns to the run and stops watching an evicted session", async () => {
      const run = await startDeliveredRun("runtime-turn-own-and-evicted");
      run.getHandler()?.({ type: "assistant.turn_start", timestamp: at(run, 1_000), data: { turnId: "1" } });
      run.getHandler()?.({ type: "assistant.message", timestamp: at(run, 1_500), data: { content: "own" } });
      run.getHandler()?.({ type: "session.idle", timestamp: at(run, 2_000), data: {} });
      await flushMicrotasks();
      expect(run.bus.getTerminalState()).toMatchObject({ terminalType: "done", finalContent: "own" });

      await run.manager.evictCachedSession(run.sessionId);
      expect(run.getHandler()).toBeUndefined();
    });
  });
  it("does not recover a persisted subagent error as a parent terminal", async () => {
    const tmpDir = makeTestDir("persisted-subagent-error");
    const sessionId = "session-persisted-subagent-error";
    const sessionStateDir = join(tmpDir, "session-state", sessionId);
    mkdirSync(sessionStateDir, { recursive: true });

    const { manager, eventBusRegistry } = createManager({ copilotHome: tmpDir });
    const initial = makeSession();
    manager.backend = { resumeSession: vi.fn().mockResolvedValue(initial.session) };

    const bus = eventBusRegistry.getOrCreateBus(sessionId);
    manager.startWork(sessionId, "run a reviewer");
    await flushMicrotasks();
    initial.getReleaseSend()?.();
    await flushMicrotasks();
    const baseTime = Date.now();

    writeFileSync(join(sessionStateDir, "events.jsonl"), [
      JSON.stringify({
        type: "tool.execution_start",
        timestamp: new Date(baseTime + 500).toISOString(),
        data: {
          toolCallId: "persisted-agent-1",
          toolName: "task",
          arguments: { mode: "sync", agent_type: "code-review" },
        },
      }),
      JSON.stringify({
        type: "subagent.started",
        agentId: "persisted-agent-1",
        timestamp: new Date(baseTime + 750).toISOString(),
        data: { toolCallId: "persisted-agent-1", agentName: "code-review" },
      }),
      JSON.stringify({
        id: "persisted-subagent-error-1",
        type: "session.error",
        agentId: "persisted-agent-1",
        timestamp: new Date(baseTime + 1_000).toISOString(),
        data: {
          errorType: "query",
          message: "CAPIError: flagged child request",
        },
      }),
    ].join("\n") + "\n");

    await vi.advanceTimersByTimeAsync(60_000);
    await manager.waitForSessionWatchdogIdle(sessionId);
    await flushMicrotasks();

    expect(manager.getSessionRunState(sessionId)).toBe("busy");
    expect(bus.getSnapshot().complete).toBe(false);

    initial.getHandler()?.({
      type: "assistant.message",
      timestamp: new Date(baseTime + 61_000).toISOString(),
      data: { content: "Parent recovered." },
    });
    initial.getHandler()?.({
      type: "session.idle",
      timestamp: new Date(baseTime + 62_000).toISOString(),
      data: {},
    });
    await flushMicrotasks();

    expect(manager.getSessionRunState(sessionId)).toBe("idle");
    expect(bus.getTerminalState()).toMatchObject({
      terminalType: "done",
      finalContent: "Parent recovered.",
    });
  });

  it("keeps a persisted root error terminal when a later subagent error is recorded", async () => {
    const tmpDir = makeTestDir("persisted-root-then-subagent-error");
    const sessionId = "session-persisted-root-then-subagent-error";
    const sessionStateDir = join(tmpDir, "session-state", sessionId);
    mkdirSync(sessionStateDir, { recursive: true });

    const { manager, eventBusRegistry } = createManager({ copilotHome: tmpDir });
    const initial = makeSession();
    manager.backend = { resumeSession: vi.fn().mockResolvedValue(initial.session) };

    const bus = eventBusRegistry.getOrCreateBus(sessionId);
    manager.startWork(sessionId, "run parent and child work");
    await flushMicrotasks();
    initial.getReleaseSend()?.();
    await flushMicrotasks();
    const baseTime = Date.now();

    writeFileSync(join(sessionStateDir, "events.jsonl"), [
      JSON.stringify({
        id: "persisted-root-error",
        type: "session.error",
        timestamp: new Date(baseTime + 1_000).toISOString(),
        data: {
          errorType: "query",
          message: "Root request failed",
        },
      }),
      JSON.stringify({
        id: "persisted-child-error",
        type: "session.error",
        agentId: "background-agent-1",
        timestamp: new Date(baseTime + 2_000).toISOString(),
        data: {
          errorType: "query",
          message: "Child request also failed",
        },
      }),
    ].join("\n") + "\n");

    await vi.advanceTimersByTimeAsync(60_000);
    await manager.waitForSessionWatchdogIdle(sessionId);
    await flushMicrotasks();

    expect(manager.getSessionRunState(sessionId)).toBe("idle");
    expect(bus.getTerminalState()).toMatchObject({
      terminalType: "error",
      errorMessage: "Root request failed",
      terminalEventId: "persisted-root-error",
    });
  });

  it("finishes a run the runtime reports idle even when the log holds no ending", async () => {
    const run = await startDeliveredRun("runtime-idle-no-ending");
    run.session.getActivity.mockResolvedValue({ processing: false });
    const states: string[] = [];
    run.globalBus.subscribe((event: any) => {
      if (event.sessionId === run.sessionId && ["session:busy", "session:stalled", "session:idle"].includes(event.type)) {
        states.push(event.type);
      }
    });
    writeSessionEvents(run.copilotHome, run.sessionId, [
      { type: "user.message", timestamp: at(run, 1_000), data: { content: "hello" } },
      { type: "assistant.message", timestamp: at(run, 2_000), data: { content: "done" } },
    ]);

    await vi.advanceTimersByTimeAsync(60_000);
    await settleWatchdog(run.manager, run.sessionId);

    expect(run.manager.getSessionRunState(run.sessionId)).toBe("idle");
    expect(states).toEqual(["session:idle"]);
    expect(run.session.disconnect).not.toHaveBeenCalled();
    expect(run.bus.getTerminalState()).toMatchObject({ terminalType: "done", finalContent: "done" });
    // Telemetry says what the log held, and does not invent a turn end.
    expect(latestSpanMetadata(run.telemetryStore, "session.run.complete", run.sessionId)).toMatchObject({
      completionSource: "persisted_unknown_recovery",
      terminalEventType: "unknown",
      recoveryReason: "runtime idle",
    });
  });

  it("ends a run on a shutdown in the log when the runtime cannot answer", async () => {
    const run = await startDeliveredRun("runtime-unknown-shutdown");
    writeSessionEvents(run.copilotHome, run.sessionId, [
      { type: "user.message", timestamp: at(run, 1_000), data: { content: "hello" } },
      { type: "assistant.message", timestamp: at(run, 2_000), data: { content: "done" } },
      { type: "session.shutdown", timestamp: at(run, 3_000), data: { shutdownType: "graceful" } },
    ]);

    await vi.advanceTimersByTimeAsync(60_000);
    await settleWatchdog(run.manager, run.sessionId);

    expect(run.manager.getSessionRunState(run.sessionId)).toBe("idle");
    expect(run.bus.getTerminalState()).toMatchObject({ terminalType: "shutdown", finalContent: "done" });
  });
  it("treats session.shutdown as a shutdown terminal event (routine or error)", async () => {
    // treats routine session.shutdown as a shutdown terminal event
    {
    const { manager, eventBusRegistry, sessionMetaStore } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    const bus = eventBusRegistry.getOrCreateBus("session-1");
    manager.startWork("session-1", "hello");
    await flushMicrotasks();

    getReleaseSend()?.();
    await flushMicrotasks();

    getHandler()?.({
      type: "assistant.message",
      data: { content: "partial response" },
      timestamp: "2026-04-20T00:00:01.000Z",
    });
    await flushMicrotasks();

    getHandler()?.({
      type: "session.shutdown",
      data: { shutdownType: "graceful" },
      timestamp: "2026-04-20T00:00:02.000Z",
    });
    await flushMicrotasks();

    expect(manager.getSessionRunState("session-1")).toBe("idle");
    expect(bus.getTerminalState()).toMatchObject({
      terminalType: "shutdown",
      finalContent: "partial response",
    });
    }

    // treats error session.shutdown as a terminal error
    {
    const { manager, eventBusRegistry } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    const bus = eventBusRegistry.getOrCreateBus("session-1");
    manager.startWork("session-1", "hello");
    await flushMicrotasks();

    getReleaseSend()?.();
    await flushMicrotasks();

    getHandler()?.({
      type: "session.shutdown",
      data: { shutdownType: "error", message: "runtime failed" },
      timestamp: "2026-04-20T00:00:02.000Z",
    });
    await flushMicrotasks();

    expect(manager.getSessionRunState("session-1")).toBe("idle");
    expect(bus.getTerminalState()).toMatchObject({
      terminalType: "error",
      errorMessage: "runtime failed",
    });
    }
  });
  it("resolves abort locally when the runtime never confirms it", async () => {
    const { manager, eventBusRegistry, sessionMetaStore } = createManager();
    const { session, getHandler, getReleaseSend } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    const bus = eventBusRegistry.getOrCreateBus("session-1");
    manager.startWork("session-1", "hello");
    await flushMicrotasks();

    getReleaseSend()?.();
    await flushMicrotasks();

    getHandler()?.({
      id: "turn-start-event",
      type: "assistant.turn_start",
      data: { turnId: "provider-turn-1" },
      timestamp: "2026-04-20T00:00:00.000Z",
    });
    getHandler()?.({
      id: "assistant-event-1",
      type: "assistant.message",
      data: { content: "partial response" },
      timestamp: "2026-04-20T00:00:01.000Z",
    });
    await flushMicrotasks();

    const abortPromise = manager.abortSession("session-1");
    await flushMicrotasks();
    expect(session.abort).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    await abortPromise;
    await flushMicrotasks();

    expect(manager.getSessionRunState("session-1")).toBe("idle");
    expect(bus.getTerminalState()).toMatchObject({
      terminalType: "aborted",
      terminalAssistantEventId: "assistant-event-1",
      finalContent: "partial response",
    });
    expect(sessionMetaStore.getTerminalOverlay("session-1")).toMatchObject({
      type: "aborted",
      notice: { kind: "stopped" },
    });
  });

  it("clears run state without disconnecting when an abort event arrives while send is still pending", async () => {
    const { manager, eventBusRegistry } = createManager();
    const { session, getHandler } = makeSession();
    manager.backend = {
      resumeSession: vi.fn().mockResolvedValue(session),
    };

    const bus = eventBusRegistry.getOrCreateBus("session-1");
    manager.startWork("session-1", "hello");
    await flushMicrotasks();

    expect(manager.getSessionRunState("session-1")).toBe("busy");
    getHandler()?.({
      type: "abort",
      data: { reason: "user_initiated" },
      timestamp: "2026-04-20T00:00:02.000Z",
    });
    await flushMicrotasks();

    expect(manager.getSessionRunState("session-1")).toBe("idle");
    expect(bus.getSnapshot().terminalType).toBe("aborted");
    expect(session.disconnect).not.toHaveBeenCalled();
  });

  it("Stop revokes peer admission while the live sender is enrolling", async () => {
    const { manager } = createManager();
    const { session: target } = makeSession();
    let release!: () => void;
    const enrollment = new Promise<void>((resolve) => { release = resolve; });
    let enrolling!: () => void;
    const started = new Promise<void>((resolve) => { enrolling = resolve; });
    const dispatch = vi.fn();
    const source = makeAgentSessionStub({
      sessionId: "source-chat",
      sendPeerMessage: async (_target: AgentSession, _wire: string, claim: () => void) => {
        enrolling();
        await enrollment;
        claim();
        dispatch();
      },
    });
    manager.backend = { resumeSession: vi.fn(async (id: string) => id === target.sessionId ? target : source) };
    const peer = peerDelivery({ kind: "agent", sessionId: source.sessionId }, "result");
    const delivery = manager.startWorkAndWaitForDelivery(target.sessionId, "Result", undefined, { peer });
    const stopped = expect(delivery).rejects.toThrow();
    await started;
    try {
      await manager.abortSession(target.sessionId);
      await stopped;
    } finally { release(); }
    await vi.waitFor(() => expect(manager.isSessionBusy(source.sessionId)).toBe(false));
    expect(dispatch).not.toHaveBeenCalled();
    expect(target.send).not.toHaveBeenCalled();
  });

  it.each(["Helm", "ordinary"])("revokes an outbox send when a %s chat is archived even if restored", async (kind) => {
    const { manager, db, globalBus, sessionMetaStore } = createManager();
    const sessionId = "session-1";
    const helm = createHelmStore(db);
    if (kind === "Helm") helm.create(sessionId);
    const outbox = createDeferredPromptStore(db);
    const message = outbox.enqueueDelivery({ id: "reply", sessionId, sourceId: "interval_check", prompt: "Result" });
    const send = vi.fn();
    let finish!: () => void;
    const preparing = new Promise<void>(resolve => { finish = resolve; });
    const setSendMode = vi.fn(() => preparing);
    manager.backend = { resumeSession: async () => makeAgentSessionStub({ setSendMode, send }) };
    manager.getDeferDeliveryReadiness = () => ({ ready: true });
    manager.readSessionsFromDisk = async () => [{ sessionId }];
    manager.hasPersistedUserMessage = async () => false;
    const runner = createDeferredPromptRunner(outbox, manager, globalBus);
    runner.start();
    try {
      await vi.waitFor(() => expect(setSendMode).toHaveBeenCalled());
      sessionMetaStore.setArchived(sessionId, true);
      sessionMetaStore.setArchived(sessionId, false);
      expect(manager.isAutomationTurnCurrent(sessionId)).toBe(false);
      finish();
      await vi.waitFor(() => expect(manager.isSessionBusy(sessionId)).toBe(false));
      expect(send).not.toHaveBeenCalled();
      expect(outbox.get(message.id)?.status).toBe("cancelled");
      expect(manager.isAutomationTurnCurrent(sessionId)).toBe(true);
    } finally {
      finish();
      runner.shutdown();
    }
  });

  it("sends nothing and keeps the resumed session ready after a stop during initial resume", async () => {
    const { manager, eventBusRegistry, unsentMessageStore } = createManager();
    let resolveResume!: (session: any) => void;
    const resumePromise = new Promise<any>((resolve) => {
      resolveResume = resolve;
    });
    const send = vi.fn().mockResolvedValue(undefined);
    const session = makeAgentSessionStub({
      setSendMode: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(() => vi.fn()),
      send,
      abort: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
    });
    manager.backend = {
      resumeSession: vi.fn().mockReturnValue(resumePromise),
    };

    const bus = eventBusRegistry.getOrCreateBus("session-1");
    const streamed: Array<{ type: string; undelivered?: unknown }> = [];
    bus.subscribe((event: any) => streamed.push({ type: event.type, undelivered: event.userMessage?.undelivered }));
    manager.startWork("session-1", "hello", undefined, { clientMessageId: "client-1", keepUndelivered: true });
    await flushMicrotasks();

    await expect(manager.abortSession("session-1")).resolves.toBe(true);
    expect(bus.getSnapshot().terminalType).toBe("aborted");
    // The message stays in the chat as not sent, and the browser hears so before the stream ends.
    expect(unsentMessageStore.list("session-1")).toEqual([
      expect.objectContaining({ id: "client-1", content: "hello", state: "stopped" }),
    ]);
    const updated = streamed.findIndex((event) => event.type === "user_message_updated");
    expect(streamed[updated]?.undelivered).toEqual({ state: "stopped" });
    expect(updated).toBeLessThan(streamed.findIndex((event) => event.type === "aborted"));
    // The message says it was stopped; nothing ran, so the run adds no "Stopped" card of its own.
    expect(bus.getSnapshot().runNotice).toBeUndefined();

    resolveResume(session);
    await flushMicrotasks();

    expect(send).not.toHaveBeenCalled();
    // Nothing reached it, so it is healthy: the next message uses it instead of resuming again.
    expect(session.disconnect).not.toHaveBeenCalled();
    expect(session.abort).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(manager.getSessionRunState("session-1")).toBe("idle"));
    expect(manager.isSessionWarm("session-1")).toBe(true);
  });

  it.each<[string, Record<string, string>, boolean]>([
    ["makes a Bridge chat the runtime never saved again under its id", { "bridge-launch-context.json": "{}" }, true],
    ["leaves saved history that fails to load alone", { "bridge-launch-context.json": "{}", "events.jsonl": "" }, false],
    ["leaves a folder the Bridge did not make alone", {}, false],
  ])("%s", async (_name, files, recreated) => {
    const copilotHome = makeTestDir("recreate-unsaved");
    const { manager } = createManager({ copilotHome });
    const dir = join(copilotHome, "session-state", "session-1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "bridge-model-state.json"), JSON.stringify({ model: "model-chosen" }));
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    if (!("bridge-launch-context.json" in files)) rmSync(join(dir, "bridge-model-state.json"));
    const { session } = makeSession();
    (session as any).sessionId = "session-1";
    const createSession = vi.fn().mockResolvedValue(session);
    manager.backend = {
      resumeSession: vi.fn().mockRejectedValue(
        new Error("Request session.resume failed with message: Failed to load session events: Session not found: session-1"),
      ),
      createSession,
    };

    manager.startWork("session-1", "hello");
    await vi.waitFor(() => expect(manager.getSessionRunState("session-1") === "idle" || session.send.mock.calls.length > 0).toBe(true));

    if (recreated) {
      expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session-1", model: "model-chosen" }));
      await vi.waitFor(() => expect(session.send).toHaveBeenCalled());
    } else {
      expect(createSession).not.toHaveBeenCalled();
      expect(session.send).not.toHaveBeenCalled();
    }
  });

  it("stops at once and never sends when Stop comes while the turn is being set up", async () => {
    const { manager } = createManager();
    let releaseMode!: () => void;
    const send = vi.fn().mockResolvedValue("message-1");
    const session = makeAgentSessionStub({
      setSendMode: vi.fn(() => new Promise<void>((resolve) => { releaseMode = resolve; })),
      on: vi.fn(() => vi.fn()),
      send,
      abort: vi.fn().mockResolvedValue(undefined),
      disconnect: vi.fn(),
    });
    manager.backend = { resumeSession: vi.fn().mockResolvedValue(session) };

    manager.startWork("session-1", "hello");
    await vi.waitFor(() => expect(session.setSendMode).toHaveBeenCalled());
    await expect(manager.abortSession("session-1")).resolves.toBe(true);
    // No turn is running in the runtime yet, so there is nothing to ask it to stop.
    expect(session.abort).not.toHaveBeenCalled();

    releaseMode();
    await flushMicrotasks();
    expect(send).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(manager.getSessionRunState("session-1")).toBe("idle"));
  });

  it("updates lastEventAt from events.jsonl mtime to prevent false stale reports", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "bridge-stall-test-"));
    try {
      const sessionId = "session-file-test";
      const sessionStateDir = join(tmpDir, "session-state", sessionId);
      mkdirSync(sessionStateDir, { recursive: true });

      const { manager } = createManager({ copilotHome: tmpDir });
      const { session } = makeSession();
      manager.backend = { resumeSession: vi.fn().mockResolvedValue(session) };

      manager.startWork(sessionId, "hello");
      await flushMicrotasks();

      const eventsPath = join(sessionStateDir, "events.jsonl");
      await vi.advanceTimersByTimeAsync(59_000);
      writeFileSync(eventsPath, JSON.stringify({
        type: "user.message",
        timestamp: new Date(Date.now()).toISOString(),
        data: { content: "hello" },
      }) + "\n");

      await vi.advanceTimersByTimeAsync(1_000);
      await manager.waitForSessionWatchdogIdle(sessionId);
      await flushMicrotasks();

      // The file's real mtime beats the fake-clock lastEventTime, so lastEventAt takes the mtime.
      const activity = manager.getSessionActivity();
      expect(activity).toHaveLength(1);
      expect(activity[0].staleMs).toBeLessThan(60_000);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("a growing log extends the no-progress abort deadline even when its mtime does not move", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "bridge-no-progress-disk-"));
    try {
      const sessionId = "session-disk-progress";
      const sessionStateDir = join(tmpDir, "session-state", sessionId);
      mkdirSync(sessionStateDir, { recursive: true });

      const { manager } = createManager({ copilotHome: tmpDir });
      const { session } = makeSession();
      const resumeSession = vi.fn().mockResolvedValue(session);
      manager.backend = { resumeSession };

      const eventsPath = join(sessionStateDir, "events.jsonl");
      const intent = JSON.stringify({ type: "assistant.intent", data: { intent: "Still working" } }) + "\n";
      writeFileSync(eventsPath, intent);

      manager.startWork(sessionId, "hello");
      await flushMicrotasks();
      expect(resumeSession).toHaveBeenCalledTimes(1);
      const preRunMtime = new Date(Date.now() - 1_000);
      utimesSync(eventsPath, preRunMtime, preRunMtime);

      await vi.advanceTimersByTimeAsync(50 * 60_000);
      await manager.waitForSessionWatchdogIdle(sessionId);
      writeFileSync(eventsPath, intent.repeat(2));
      utimesSync(eventsPath, preRunMtime, preRunMtime);
      await vi.advanceTimersByTimeAsync(60_000);
      await manager.waitForSessionWatchdogIdle(sessionId);
      await flushMicrotasks();

      await vi.advanceTimersByTimeAsync(20 * 60_000);
      await manager.waitForSessionWatchdogIdle(sessionId);
      await flushMicrotasks();

      expect(manager.getSessionRunState(sessionId)).toBe("busy");
      expect(resumeSession).toHaveBeenCalledTimes(1);
      expect(session.abort).not.toHaveBeenCalled();
      expect(session.disconnect).not.toHaveBeenCalled();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("aborts the original session exactly once after the hard no-progress deadline", async () => {
    const { manager, eventBusRegistry, telemetryStore } = createManager({ telemetry: true });
    const { session, getHandler } = makeSession();
    session.abort.mockImplementation(async () => {
      getHandler()?.({
        type: "abort",
        data: { reason: "watchdog no-progress deadline" },
        timestamp: new Date().toISOString(),
      });
    });
    const resumeSession = vi.fn().mockResolvedValue(session);
    manager.backend = { resumeSession };

    const bus = eventBusRegistry.getOrCreateBus("session-1");
    manager.startWork("session-1", "hello");
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await manager.waitForSessionWatchdogIdle("session-1");
    await flushMicrotasks();

    expect(manager.getSessionRunState("session-1")).toBe("idle");
    expect(bus.getSnapshot().terminalType).toBe("aborted");
    expect(session.abort).toHaveBeenCalledTimes(1);
    expect(session.disconnect).not.toHaveBeenCalled();
    expect(resumeSession).toHaveBeenCalledTimes(1);
    expect(
      telemetryStore!.querySpans({ name: "session.run.no_progress_abort", sessionId: "session-1" })
        .map((span) => span.metadata),
    ).toEqual(expect.arrayContaining([
      expect.objectContaining({
        outcome: "completed",
        abortThresholdMs: 60 * 60_000,
      }),
    ]));
  });

  it("does not abort when live progress arrives immediately before the hard deadline", async () => {
    const { manager } = createManager();
    const { session, getHandler } = makeSession();
    const resumeSession = vi.fn().mockResolvedValue(session);
    manager.backend = { resumeSession };

    manager.startWork("session-1", "hello");
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(59 * 60_000);
    getHandler()?.({
      type: "tool.execution_complete",
      timestamp: new Date(Date.now() + 1_000).toISOString(),
      data: {
        toolCallId: "tool-sync-shell",
        success: true,
        output: "build complete",
      },
    });
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await manager.waitForSessionWatchdogIdle("session-1");
    await flushMicrotasks();

    expect(manager.getSessionRunState("session-1")).toBe("busy");
    expect(session.abort).not.toHaveBeenCalled();
    expect(session.disconnect).not.toHaveBeenCalled();
    expect(resumeSession).toHaveBeenCalledTimes(1);
  });
});
