import { createElement, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "./api";
import { queryKeys } from "./queryClient";
import { patchSessionQueryData, useSessionsQuery } from "./hooks/queries/useSessions";
import { clearImageDimensionCacheForTests, getCachedImageSize } from "./lib/image-dimensions";

const telemetryBatcherMock = vi.hoisted(() => ({
  enqueue: vi.fn(),
  flush: vi.fn(),
  flushSync: vi.fn(),
  getPendingCount: vi.fn(() => 0),
  dispose: vi.fn(),
}));

vi.mock("./telemetry-batcher", () => ({
  createTelemetryBatcher: () => telemetryBatcherMock,
}));

import {
  getKnownToolName,
  normalizeLiveTools,
  normalizeRunNotice,
  retireSegmentsAtTurnBoundary,
  upsertLiveTool,
  useSessionStream,
} from "./useSessionStream";
import {
  createReactDomHarness,
  waitTick,
  waitUntilAct,
  type Act,
} from "./test-react-harness";

class MockEventSource {
  static instances: MockEventSource[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;

  readonly url: string;
  readyState = MockEventSource.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  close = vi.fn(() => {
    this.readyState = MockEventSource.CLOSED;
  });

  constructor(url: string | URL) {
    this.url = String(url);
    MockEventSource.instances.push(this);
  }

  open() {
    this.readyState = MockEventSource.OPEN;
    this.onopen?.(new Event("open"));
  }

  emit(event: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(event) }));
  }

  fail() {
    this.readyState = MockEventSource.CONNECTING;
    this.onerror?.(new Event("error"));
  }

  failClosed() {
    this.readyState = MockEventSource.CLOSED;
    this.onerror?.(new Event("error"));
  }
}

type HookState = ReturnType<typeof useSessionStream>;

async function withHarness(
  run: (helpers: {
    getState: () => HookState;
    getSessions: () => Session[];
    queryClient: QueryClient;
    getSource: () => MockEventSource;
    settled: ReturnType<typeof vi.fn<() => void>>;
    titleChanged: ReturnType<typeof vi.fn<() => void>>;
    mcpStatusChanged: ReturnType<typeof vi.fn<(servers: unknown[]) => void>>;
    setSessionId: (sessionId: string | null) => void;
    act: Act;
  }) => Promise<void>,
) {
  const harness = await createReactDomHarness();
  const queryClient = new QueryClient();
  queryClient.setQueryData<Session[]>(queryKeys.sessions({ includeArchived: false }),
    ["session-1", "session-2"].map((sessionId) => ({
      sessionId,
      summary: sessionId,
      modifiedTime: "2026-04-27T18:00:00.000Z",
      runState: "idle",
      triggerSummary: { count: 0, runningCount: 0, nextRunAt: null },
    })));
  let state: HookState | null = null;
  let sessions: Session[] = [];
  let updateSessionId: ((sessionId: string | null) => void) | null = null;
  const settled = vi.fn<() => void>();
  const titleChanged = vi.fn<() => void>();
  const mcpStatusChanged = vi.fn<(servers: unknown[]) => void>();

  function TestComponent() {
    const [sessionId, setSessionId] = useState<string | null>("session-1");
    updateSessionId = setSessionId;
    state = useSessionStream(sessionId, settled, titleChanged, mcpStatusChanged);
    sessions = useSessionsQuery(false, { enabled: false, refetchInterval: false }).data ?? [];
    return null;
  }

  try {
    await harness.render(createElement(QueryClientProvider, { client: queryClient }, createElement(TestComponent)));
    await waitUntilAct(harness.act, () => state !== null);
    await run({
      getState: () => {
        if (!state) throw new Error("Hook is not rendered");
        return state;
      },
      getSessions: () => sessions,
      queryClient,
      getSource: () => {
        const source = MockEventSource.instances.at(-1);
        if (!source) throw new Error("No EventSource was created");
        return source;
      },
      settled,
      titleChanged,
      mcpStatusChanged,
      setSessionId: (sessionId) => {
        if (!updateSessionId) throw new Error("Session setter is unavailable");
        updateSessionId(sessionId);
      },
      act: harness.act,
    });
  } finally {
    await harness.cleanup();
    queryClient.clear();
  }
}

async function emitAndWait(
  act: Act,
  source: MockEventSource,
  event: unknown,
  predicate: () => boolean,
) {
  await act(async () => {
    source.emit(event);
  });
  await waitUntilAct(act, predicate);
}

beforeEach(() => {
  MockEventSource.instances = [];
  vi.stubGlobal("EventSource", MockEventSource);
  telemetryBatcherMock.enqueue.mockClear();
});

afterEach(() => {
  clearImageDimensionCacheForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Build an ephemeral stream snapshot with sensible defaults for the fields under test. */
function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    type: "snapshot",
    runId: "run-1",
    complete: false,
    streamingContent: "",
    liveAssistantSegments: [],
    pendingUserMessages: [],
    liveTools: [],
    liveVisuals: [],
    intentText: "",
    contextSummary: null,
    pendingUserInputs: [],
    pendingElicitations: [],
    ...overrides,
  };
}

describe("useSessionStream EventSource lifecycle", () => {
  it.each(["message", "retry"])("shows an idle session as working during a pending %s request", async (kind) => {
    await withHarness(async ({ getState, getSessions, queryClient, act }) => {
      let resolve!: (response: Response) => void;
      vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise<Response>((innerResolve) => {
        resolve = innerResolve;
      }));
      const refresh = vi.spyOn(queryClient, "invalidateQueries");
      let delivery!: Promise<unknown>;
      await act(async () => {
        delivery = kind === "message" ? getState().sendMessage("hello") : getState().retryFailedRun("failed-run");
      });
      await waitUntilAct(act, () => getSessions()[0]?.runState === "busy");
      expect(queryClient.getQueryData<Session[]>(queryKeys.sessions({ includeArchived: false }))?.[0].runState)
        .toBe("idle");
      expect(getSessions()[1].runState).toBe("idle");

      await act(async () => {
        patchSessionQueryData(queryClient, ["session-1"], { runState: "busy" });
        resolve(new Response(JSON.stringify({ status: "accepted" }), { status: 202 }));
        await delivery;
      });
      expect(getSessions()[0].runState).toBe("busy");
      expect(refresh).toHaveBeenCalledWith({
        queryKey: queryKeys.sessions({ includeArchived: false }), exact: true,
      });
      await act(async () => patchSessionQueryData(queryClient, ["session-1"], { runState: "idle" }));
      await waitUntilAct(act, () => getSessions()[0].runState === "idle");
    });
  });

  it.each(["rejected", "queued", "command"])("clears the pending status for a %s send", async (outcome) => {
    await withHarness(async ({ getState, getSessions, act }) => {
      let resolve!: (response: Response) => void;
      let reject!: (error: Error) => void;
      vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise<Response>((innerResolve, innerReject) => {
        resolve = innerResolve;
        reject = innerReject;
      }));
      let delivery!: Promise<unknown>;
      await act(async () => { delivery = getState().sendMessage("hello"); });
      await waitUntilAct(act, () => getSessions()[0]?.runState === "busy");
      await act(async () => {
        if (outcome === "rejected") {
          reject(new Error("Send unavailable"));
          await expect(delivery).rejects.toThrow("Send unavailable");
        } else {
          resolve(new Response(JSON.stringify({ status: "accepted", mode: outcome }), { status: 202 }));
          await delivery;
        }
      });
      await waitUntilAct(act, () => getSessions()[0].runState === "idle");
    });
  });

  it("does not roll back a newer busy event when message delivery fails", async () => {
    await withHarness(async ({ getState, getSessions, queryClient, act }) => {
      let reject!: (error: Error) => void;
      vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise<Response>((_resolve, innerReject) => {
        reject = innerReject;
      }));
      let delivery!: Promise<unknown>;
      await act(async () => { delivery = getState().sendMessage("hello"); });
      await waitUntilAct(act, () => getSessions()[0]?.runState === "busy");
      await act(async () => {
        patchSessionQueryData(queryClient, ["session-1"], { runState: "busy" });
        reject(new Error("Connection lost"));
        await expect(delivery).rejects.toThrow("Connection lost");
      });
      expect(getSessions()[0].runState).toBe("busy");
    });
  });

  it("keeps a healthy stream when asked to ensure a connection, and replaces a closed one", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().ensureConnected("session-1"));
      const first = getSource();
      first.open();
      await emitAndWait(act, first, snapshot({ streamingContent: "partial" }),
        () => getState().streamingContent === "partial");

      // A routine history refresh asks again; tearing the stream down would blank the overlay.
      await act(async () => getState().ensureConnected("session-1"));
      expect(MockEventSource.instances).toHaveLength(1);
      expect(first.close).not.toHaveBeenCalled();
      expect(getState().streamingContent).toBe("partial");

      await act(async () => first.failClosed());
      await act(async () => getState().ensureConnected("session-1"));
      expect(MockEventSource.instances).toHaveLength(2);

      // An explicit reconnect always replaces the stream: the caller suspects it died unnoticed.
      await act(async () => getState().reconnect("session-1"));
      expect(MockEventSource.instances).toHaveLength(3);
    });
  });

  it("publishes normalized MCP snapshots without mirroring them in stream state", async () => {
    await withHarness(async ({ getState, getSource, mcpStatusChanged, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await act(async () => source.emit(snapshot({
        mcpServers: [
          { name: "demo", status: "connected", source: "sdk" },
          { name: "future", status: "new-sdk-value" },
        ],
      })));
      expect(mcpStatusChanged).toHaveBeenLastCalledWith([
        { name: "demo", status: "connected", source: "sdk" },
        { name: "future", status: "unknown" },
      ]);
      expect(getState()).not.toHaveProperty("mcpServers");

      await act(async () => source.emit({
        type: "mcp_status",
        servers: [{ name: "demo", status: "failed", error: "offline" }],
      }));
      expect(mcpStatusChanged).toHaveBeenLastCalledWith([
        { name: "demo", status: "failed", error: "offline" },
      ]);
    });
  });

  it("sends the chosen message, opens its stream and settles without waiting for the list refresh", async () => {
    await withHarness(async ({ getState, getSource, queryClient, act }) => {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true,
        json: async () => ({ status: "accepted" }),
      } as Response);

      const refresh = vi.spyOn(queryClient, "invalidateQueries").mockReturnValue(new Promise<void>(() => {}));

      let settled = false;
      await act(async () => {
        void getState().sendMessage("hello", undefined, "autopilot", "client-message-1")
          .then(() => { settled = true; });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(refresh).toHaveBeenCalledWith({
        queryKey: queryKeys.sessions({ includeArchived: false }), exact: true,
      });
      expect(settled).toBe(true);

      expect(fetchMock).toHaveBeenCalledOnce();
      expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
        sessionId: "session-1",
        prompt: "hello",
        mode: "autopilot",
        clientMessageId: "client-message-1",
      });
      expect(getSource().url).toBe("/api/sessions/session-1/stream");
      expect(getState()).toMatchObject({
        pendingOrigin: "message",
        runMode: "autopilot",
        streamStatus: "sending",
      });
    });
  });

  it.each(["error", "interrupted"] as const)("restores a saved %s and restarts that run in the right mode", async (kind) => {
    await withHarness(async ({ getState, getSource, setSessionId, act }) => {
      const notice = { kind, message: "Incomplete", retryRunId: "failed-run" };
      await act(async () => getState().restoreRunNotice("session-1", notice, 0));
      expect(getState().runNotice).toEqual(notice);
      await act(async () => setSessionId("session-2"));
      expect(getState().runNotice).toBeNull();
      await act(async () => getState().restoreRunNotice("session-1", notice, 0));
      expect(getState().runNotice).toBeNull();
      await act(async () => setSessionId("session-1"));
      await act(async () => getState().restoreRunNotice("session-1", notice, 0));
      expect(getState().runNotice).toEqual(notice);
      expect(MockEventSource.instances).toHaveLength(0);

      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true, json: async () => ({ status: "accepted" }),
      } as Response);
      await act(async () => getState().retryFailedRun(getState().runNotice!.retryRunId!));
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/sessions/session-1/retry");
      expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ runId: "failed-run" });
      expect(getSource().url).toBe("/api/sessions/session-1/stream");
      expect(getState().runMode).toEqual(kind === "error" ? "interactive" : { kind: "persistent" });
      expect(getState().pendingUserMessages).toEqual([]);
    });
  });

  it("binds Stop to the displayed run, never an unknown or replacement run", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({ status: 409 } as Response);
      await act(async () => getState().reconnect("session-1"));
      await act(async () => { await expect(getState().abortSession()).rejects.toThrow("Try Stop again"); });
      expect(fetchMock).not.toHaveBeenCalled();
      await act(async () => getSource().emit(snapshot({ runId: "old-run" })));
      const stopOldRun = getState().abortSession;
      await act(async () => getSource().emit(snapshot({ runId: "new-run" })));
      await act(async () => { await expect(stopOldRun()).rejects.toThrow("That run ended"); });
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/sessions/session-1/abort", expect.objectContaining({
        body: JSON.stringify({ runId: "old-run" }),
      }));
      expect(getState().runId).toBe("new-run");
    });
  });

  it("does not overwrite an active run or a newer terminal notice with a stale history response", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();
      const readEpoch = getState().historyEpoch;
      await act(async () => getState().restoreRunNotice("session-1", { kind: "error", message: "old error" }, readEpoch));
      expect(getState().runNotice).toBeNull();
      await act(async () => source.emit({
        type: "error", runNotice: { kind: "error", message: "new error", retryRunId: "new-run" },
      }));
      await act(async () => getState().restoreRunNotice("session-1", undefined, readEpoch));
      expect(getState().runNotice?.message).toBe("new error");
      await act(async () => getState().restoreRunNotice("session-1", undefined, getState().historyEpoch));
      expect(getState().runNotice).toBeNull();
    });
  });

  it("keeps the failed notice when the retry request fails", async () => {
    await withHarness(async ({ getState, act }) => {
      const notice = { kind: "error" as const, message: "upstream failed", retryRunId: "failed-run" };
      await act(async () => getState().restoreRunNotice("session-1", notice, 0));
      vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network unavailable"));
      await act(async () => {
        await expect(getState().retryFailedRun("failed-run")).rejects.toThrow("network unavailable");
      });
      expect(getState().runNotice).toEqual(notice);
      expect(getState().isStreaming).toBe(false);
    });
  });

  it("keeps live state while EventSource reconnects after a transport error", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();
      await emitAndWait(act, source, snapshot({
        turnId: "provider-turn-1",
        turnInstanceId: "turn-start-event-1",
        streamingContent: "working",
      }), () => getState().streamingContent === "working");

      await act(async () => source.fail());

      expect(source.close).not.toHaveBeenCalled();
      expect(MockEventSource.instances).toHaveLength(1);
      expect(getState()).toMatchObject({
        isStreaming: true,
        streamingContent: "working",
        activeTurnId: "provider-turn-1",
        activeTurnInstanceId: "turn-start-event-1",
      });
    });
  });

  it("settles instead of sticking when EventSource reports a fatal close", async () => {
    await withHarness(async ({ getState, getSource, settled, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();
      const before = getState().historyEpoch;
      await act(async () => source.failClosed());
      await waitUntilAct(act, () => getState().streamStatus === "idle");

      expect(source.close).toHaveBeenCalledOnce();
      expect(settled).toHaveBeenCalledOnce();
      // Nothing announced what the run committed after the stream died, so the view must re-read.
      expect(getState().historyEpoch).toBe(before + 1);
    });
  });

  it.each(["steered", "queued"])("does not replace the active EventSource for %s sends", async (mode) => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const original = getSource();
      vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true,
        json: async () => ({ status: "accepted", mode }),
      } as Response);

      await act(async () => {
        await getState().sendMessage("steer me");
      });

      expect(MockEventSource.instances).toHaveLength(1);
      expect(getSource()).toBe(original);
    });
  });

  it("does not open an old session stream when navigation wins the send race", async () => {
    await withHarness(async ({ getState, getSessions, setSessionId, act }) => {
      let resolveSend!: (response: Response) => void;
      vi.spyOn(globalThis, "fetch").mockReturnValue(new Promise<Response>((resolve) => {
        resolveSend = resolve;
      }));

      let sendPromise!: Promise<unknown>;
      await act(async () => {
        sendPromise = getState().sendMessage("hello");
        await waitTick();
      });
      await act(async () => {
        setSessionId("session-2");
        await waitTick();
      });
      await waitUntilAct(act, () => getSessions()[0].runState === "busy");
      expect(getSessions()[1].runState).toBe("idle");
      resolveSend({
        ok: true,
        json: async () => ({ status: "accepted" }),
      } as Response);
      await act(async () => {
        await sendPromise;
      });

      expect(MockEventSource.instances).toHaveLength(0);
      expect(getState().streamStatus).toBe("idle");
      await waitUntilAct(act, () => getSessions()[0].runState === "idle");
    });
  });
});

describe("useSessionStream ephemeral state", () => {
  it("restores provider retry state on snapshot, clears abandoned partial deltas, and clears retry on next turn", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();
      const waiting = { phase: "waiting", retryAt: "2026-10-13T00:00:05Z" };
      await emitAndWait(act, source, snapshot({ streamingContent: "abandoned partial" }),
        () => getState().streamingContent === "abandoned partial");
      await emitAndWait(act, source, { type: "provider_retry", providerRetry: waiting },
        () => getState().providerRetry?.phase === "waiting");
      expect(getState().providerRetry).toEqual(waiting);
      expect(getState().streamingContent).toBe("");
      await emitAndWait(act, source, { type: "provider_retry", providerRetry: { ...waiting, phase: "retrying" } },
        () => getState().providerRetry?.phase === "retrying");
      await emitAndWait(act, source, { type: "delta", content: "stale before turn" },
        () => getState().streamingContent === "stale before turn");
      await emitAndWait(act, source, { type: "delta", content: "kept text", restart: true },
        () => getState().streamingContent === "kept text");
      await emitAndWait(act, source, { type: "thinking", turnId: "retry-turn" },
        () => getState().providerRetry === undefined && getState().streamingContent === "");
      await emitAndWait(act, source, { type: "provider_retry", providerRetry: waiting }, () => Boolean(getState().providerRetry));
      await emitAndWait(act, source, { type: "aborted", content: "" }, () => !getState().isStreaming);
      expect(getState().providerRetry).toBeUndefined();
    });
  });

  it("keeps advancing the epoch across runs even though the signal carries no sequence", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, snapshot({ runId: "run-1" }),
        () => getState().streamStatus !== "sending");
      const afterFirstRun = getState().historyEpoch;

      // A snapshot from a different run means committed history moved while disconnected.
      await emitAndWait(act, source, snapshot({ runId: "run-2" }),
        () => getState().historyEpoch > afterFirstRun);
      const afterSecondRun = getState().historyEpoch;

      await emitAndWait(act, source, { type: "history_advanced" },
        () => getState().historyEpoch > afterSecondRun);

      expect(getState().historyEpoch).toBe(afterSecondRun + 1);
    });
  });

  it("resets to idle and bumps the epoch when the server requires a resync", async () => {
    await withHarness(async ({ getState, getSource, settled, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, snapshot({ streamingContent: "typing" }),
        () => getState().streamingContent === "typing");
      const before = getState().historyEpoch;

      await emitAndWait(act, source, { type: "resync_required" },
        () => getState().streamStatus === "idle");

      const state = getState();
      expect(state.streamingContent).toBe("");
      expect(state.isStreaming).toBe(false);
      expect(state.historyEpoch).toBe(before + 1);
      expect(settled).toHaveBeenCalled();
    });
  });

  it("updates the context summary from a context_update event", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(
        act,
        source,
        { type: "context_update", summary: { sessionId: "session-1", tokensUsed: 4200, usageRatio: 0.42 } },
        () => getState().contextSummary !== null,
      );

      expect(getState().contextSummary).toMatchObject({ sessionId: "session-1", tokensUsed: 4200 });
    });
  });

  it("appends deduplicated context_boundary events and advances historyEpoch", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();
      const before = getState().historyEpoch;

      await emitAndWait(
        act,
        source,
        {
          type: "context_boundary",
          id: "live-boundary-1",
          kind: "compacted",
          messagesCleared: 6,
          tokensRemoved: 9000,
          timestamp: "2026-09-20T09:00:00.000Z",
        },
        () => getState().liveContextBoundaries.length === 1,
      );

      expect(getState().historyEpoch).toBe(before + 1);
      expect(getState().liveContextBoundaries).toEqual([
        expect.objectContaining({
          id: "live-boundary-1",
          kind: "compacted",
          messagesCleared: 6,
          tokensRemoved: 9000,
          timestamp: "2026-09-20T09:00:00.000Z",
        }),
      ]);

      // A reconnect snapshot repeating the same live-boundary id deduplicates cleanly.
      await emitAndWait(
        act,
        source,
        snapshot({
          streamingContent: "reconnected",
          liveContextBoundaries: [{
            id: "live-boundary-1",
            kind: "compacted",
            messagesCleared: 6,
            tokensRemoved: 9000,
            timestamp: "2026-09-20T09:00:00.000Z",
          }],
        }),
        () => getState().streamingContent === "reconnected",
      );
      expect(getState().liveContextBoundaries).toHaveLength(1);
      expect(getState().liveContextBoundaries[0]?.id).toBe("live-boundary-1");
    });
  });

  it("merges live sub-agent instructions and late responses onto the agent tool", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, {
        type: "tool_update",
        toolCallId: "agent-1",
        name: "🤖 Explore Agent",
        isSubAgent: true,
        args: { description: "Inspect scheduler tests" },
        agentInstructions: [
          { kind: "task", content: "Inspect the scheduler tests." },
          { kind: "follow_up", content: "Also check Windows." },
        ],
      }, () => getState().liveTools.length === 1);

      await emitAndWait(act, source, {
        type: "tool_update",
        toolCallId: "agent-1",
        name: "🤖 Explore Agent",
        isSubAgent: true,
        result: "The filesystem read races fake timers.",
        completedAt: "2026-07-24T10:00:04.000Z",
      }, () => getState().liveTools[0]?.result !== undefined);

      expect(getState().liveTools).toMatchObject([
        {
          toolCallId: "agent-1",
          args: { description: "Inspect scheduler tests" },
          agentInstructions: [
            { kind: "task", content: "Inspect the scheduler tests." },
            { kind: "follow_up", content: "Also check Windows." },
          ],
          result: "The filesystem read races fake timers.",
          completedAt: "2026-07-24T10:00:04.000Z",
        },
      ]);
    });
  });

  it("ignores hidden tools so they never affect run status", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await act(async () => {
        source.emit({ type: "tool_start", toolCallId: "tc-hidden", name: "task_complete" });
        source.emit({ type: "tool_start", toolCallId: "tc-intent", name: "report_intent" });
      });
      await waitTick();

      expect(getState().liveTools).toEqual([]);
    });
  });

  it("stamps assistant segments with the source event id they will be committed under", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, { type: "delta", content: "partial " },
        () => getState().streamingContent === "partial ");
      await emitAndWait(act, source, {
        type: "assistant_partial",
        content: "partial answer",
        sourceEventId: "assistant-event-1",
        turnId: "provider-turn-1",
      }, () => getState().liveAssistantSegments.length === 1);

      expect(getState().streamingContent).toBe("");
      expect(getState().liveAssistantSegments[0]).toMatchObject({
        content: "partial answer",
        sourceEventId: "assistant-event-1",
        turnId: "provider-turn-1",
      });
    });
  });

  it("keeps bridge-native assistant output that events.jsonl will never contain", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, {
        type: "assistant_partial",
        content: "/context output",
        bridgeNative: true,
      }, () => getState().liveAssistantSegments.length === 1);

      expect(getState().liveAssistantSegments[0]?.sourceEventId).toBeUndefined();
      expect(getState().liveAssistantSegments[0]?.bridgeNative).toBe(true);

      // A new turn proves persisted segments reached disk; native output must survive it.
      await emitAndWait(act, source, {
        type: "assistant_partial",
        content: "persisted",
        sourceEventId: "assistant-1",
      }, () => getState().liveAssistantSegments.length === 2);
      await emitAndWait(act, source, { type: "thinking", turnId: "turn-2" },
        () => getState().liveAssistantSegments.length === 1);

      expect(getState().liveAssistantSegments[0]?.content).toBe("/context output");
    });
  });

  it("applies the pending user message lifecycle", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, {
        type: "user_message",
        userMessage: { id: "pending-1", content: "hello there", pending: true },
      }, () => getState().pendingUserMessages.length === 1);

      await emitAndWait(act, source, {
        type: "user_message_updated",
        userMessage: { id: "pending-1", content: "hello there, updated", pending: true },
      }, () => getState().pendingUserMessages[0]?.content === "hello there, updated");

      await emitAndWait(act, source, {
        type: "user_message_committed",
        id: "pending-1",
        sourceEventId: "user-event-1",
        timestamp: "2026-07-24T10:00:00.000Z",
      }, () => getState().pendingUserMessages[0]?.sourceEventId === "user-event-1");

      // The prompt stays after commit so the view hands it to disk history by identity.
      expect(getState().pendingUserMessages).toMatchObject([
        { id: "pending-1", sourceEventId: "user-event-1" },
      ]);

      await emitAndWait(act, source, {
        type: "user_message_discarded",
        id: "pending-1",
      }, () => getState().pendingUserMessages.length === 0);
    });
  });

  it("replaces the whole ephemeral overlay from reconnect snapshots", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, snapshot({
        streamingContent: "stale",
        liveAssistantSegments: [{ id: "assistant-1", content: "hello", sourceEventId: "assistant-1" }],
        pendingUserMessages: [{ id: "pending-1", content: "run it" }],
        liveTools: [{ toolCallId: "tc-stale", name: "bash" }],
      }), () => getState().liveTools.length === 1);
      expect(getState().liveAssistantSegments).toMatchObject([{ sourceEventId: "assistant-1" }]);
      expect(getState().pendingUserMessages).toMatchObject([{ id: "pending-1", content: "run it" }]);

      await emitAndWait(act, source, snapshot({
        streamingContent: "",
        liveTools: [{ toolCallId: "tc-fresh", name: "view" }],
      }), () => getState().liveTools[0]?.toolCallId === "tc-fresh");

      expect(getState().liveTools).toHaveLength(1);
      expect(getState().liveAssistantSegments).toEqual([]);
      expect(getState().pendingUserMessages).toEqual([]);
      expect(getState().streamingContent).toBe("");
    });
  });

  it.each(["publication", "snapshot"])("keeps live visual dimensions from a %s", async (source) => {
    await withHarness(async ({ getState, getSource, act }) => {
      const url = "/api/sessions/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/visuals/chart";
      const visual = {
        artifactId: "chart",
        kind: "image",
        title: "Chart",
        displayName: "chart.png",
        mimeType: "image/png",
        size: 1024,
        url,
        downloadUrl: `${url}?download=1`,
        width: 480,
        height: 240,
      };
      await act(async () => getState().reconnect("session-1"));
      await emitAndWait(
        act,
        getSource(),
        source === "publication" ? { type: "visual_published", ...visual } : snapshot({ liveVisuals: [visual] }),
        () => getState().liveVisuals.length === 1,
      );
      expect(getState().liveVisuals[0]).toMatchObject({ width: 480, height: 240 });
      expect(getCachedImageSize(`/staging/demo${url}`)).toEqual({ width: 480, height: 240 });
    });
  });

  it("does not count the user's own message as run output", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, snapshot({ pendingUserMessages: [{ id: "client-1", content: "hello" }] }),
        () => getState().pendingUserMessages.length === 1);
      await emitAndWait(act, source, {
        type: "user_message_updated",
        userMessage: { id: "client-1", content: "hello", messageId: "runtime-1" },
      }, () => getState().pendingUserMessages[0]?.messageId === "runtime-1");
      await emitAndWait(act, source, { type: "user_message", userMessage: { id: "client-2", content: "steer" } },
        () => getState().pendingUserMessages.length === 2);

      expect(getState().hadVisibleOutput).toBe(false);
    });
  });

  it("streams model thinking, closes it when the reply starts, and commits it by message id", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, { type: "thinking", turnId: "turn-1", turnInstanceId: "turn-start-1" },
        () => getState().streamStatus === "thinking");
      await emitAndWait(act, source, { type: "reasoning_delta", reasoningId: "r-1", content: "Nine remain, " },
        () => getState().liveReasoning.length === 1);
      await emitAndWait(act, source, { type: "reasoning_delta", reasoningId: "r-1", content: "then he doubles them." },
        () => getState().liveReasoning[0]?.content === "Nine remain, then he doubles them.");

      expect(getState().liveReasoning[0]).toMatchObject({ id: "r-1", turnId: "turn-1", turnInstanceId: "turn-start-1" });
      expect(getState().liveReasoning[0]?.completedAt).toBeUndefined();
      // Thinking is not output: the run is still waiting for its first visible text.
      expect(getState().streamStatus).toBe("thinking");
      expect(getState().hadVisibleOutput).toBe(false);

      await emitAndWait(act, source, { type: "delta", content: "Eighteen." },
        () => getState().liveReasoning[0]?.completedAt !== undefined);

      await emitAndWait(act, source, {
        type: "reasoning_committed",
        content: "Nine remain, then he doubles them.",
        sourceEventId: "assistant-message-1",
        timestamp: "2026-09-20T08:00:03.000Z",
      }, () => getState().liveReasoning[0]?.sourceEventId === "assistant-message-1");
      // The complete block arrives after the message that committed it and changes nothing.
      await act(async () => source.emit({ type: "reasoning", reasoningId: "r-1", content: "Nine remain, then he doubles them." }));

      expect(getState().liveReasoning).toMatchObject([{
        id: "r-1",
        sourceEventId: "assistant-message-1",
        committedAt: "2026-09-20T08:00:03.000Z",
      }]);

      // Committed thinking stays one more turn, as its history read is usually still in flight.
      await emitAndWait(act, source, { type: "thinking", turnId: "turn-2", turnInstanceId: "turn-start-2" },
        () => getState().activeTurnInstanceId === "turn-start-2");
      expect(getState().liveReasoning.map((block) => block.id)).toEqual(["r-1"]);

      await emitAndWait(act, source, { type: "thinking", turnId: "turn-3", turnInstanceId: "turn-start-3" },
        () => getState().liveReasoning.length === 0);
    });
  });

  it("keeps the completed tool result through late progress and until the next turn reaches disk", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, { type: "thinking", turnId: "turn-1", turnInstanceId: "turn-start-1" },
        () => getState().activeTurnInstanceId === "turn-start-1");
      await emitAndWait(act, source, {
        type: "tool_start", toolCallId: "tc-done", name: "view", turnInstanceId: "turn-start-1", timestamp: "2026-09-20T08:00:01.000Z",
      }, () => getState().liveTools.length === 1);
      await emitAndWait(act, source, {
        type: "tool_start", toolCallId: "tc-open", name: "bash", turnInstanceId: "turn-start-1", timestamp: "2026-09-20T08:00:01.000Z",
      }, () => getState().liveTools.length === 2);
      await emitAndWait(act, source, { type: "tool_progress", toolCallId: "tc-done", message: "running" },
        () => getState().liveTools[0]?.progressText === "running");
      await emitAndWait(act, source, {
        type: "tool_done", toolCallId: "tc-done", name: "view", turnInstanceId: "turn-start-1", success: true, result: "ok",
      }, () => getState().liveTools.some((tool) => tool.toolCallId === "tc-done" && tool.completedAt !== undefined));

      expect(getState().liveTools[0]).toMatchObject({ toolCallId: "tc-done", success: true, result: "ok" });
      const completedAt = getState().liveTools[0]?.completedAt;
      await act(async () => source.emit({ type: "tool_progress", toolCallId: "tc-done", message: "late" }));
      await waitTick();
      expect(getState().liveTools[0]?.completedAt).toBe(completedAt);

      // Its disk read is in flight; dropping the tool now would show a disk entry still "running".
      await emitAndWait(act, source, { type: "thinking", turnId: "turn-2", turnInstanceId: "turn-start-2" },
        () => getState().activeTurnInstanceId === "turn-start-2");
      expect(getState().liveTools).toMatchObject([{ toolCallId: "tc-done", success: true, result: "ok" }]);

      await emitAndWait(act, source, { type: "thinking", turnId: "turn-3", turnInstanceId: "turn-start-3" },
        () => getState().liveTools.length === 0);
    });
  });

  it("keeps a sub-agent's calls through the main agent's turns, and moves them along at the agent's own", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();
      const liveIds = () => getState().liveTools.map((tool) => tool.toolCallId);

      await emitAndWait(act, source, { type: "thinking", turnId: "0", turnInstanceId: "main-1" },
        () => getState().activeTurnInstanceId === "main-1");
      await emitAndWait(act, source, {
        type: "tool_start", toolCallId: "task-bg", name: "task", turnInstanceId: "main-1", timestamp: "2026-10-01T10:00:01.000Z",
      }, () => liveIds().length === 1);
      await emitAndWait(act, source, {
        type: "tool_done", toolCallId: "task-bg", turnInstanceId: "main-1", success: true, timestamp: "2026-10-01T10:00:01.020Z",
      }, () => getState().liveTools[0]?.completedAt !== undefined);
      await emitAndWait(act, source, { type: "agent_turn", agentToolCallId: "task-bg", turnInstanceId: "agent-1" },
        () => getState().agentTurnInstanceIds["task-bg"] === "agent-1");
      await emitAndWait(act, source, {
        type: "tool_start", toolCallId: "bg-done", name: "view", parentToolCallId: "task-bg", turnInstanceId: "agent-1", timestamp: "2026-10-01T10:00:02.000Z",
      }, () => liveIds().length === 2);
      await emitAndWait(act, source, {
        type: "tool_done", toolCallId: "bg-done", turnInstanceId: "agent-1", success: true, timestamp: "2026-10-01T10:00:03.000Z",
      }, () => getState().liveTools[1]?.completedAt !== undefined);
      await emitAndWait(act, source, {
        type: "tool_start", toolCallId: "bg-open", name: "bash", parentToolCallId: "task-bg", turnInstanceId: "agent-1", timestamp: "2026-10-01T10:00:04.000Z",
      }, () => liveIds().length === 3);

      // Main agent moves on twice: its finished call lasts one turn, the agent's are untouched.
      await emitAndWait(act, source, { type: "thinking", turnId: "1", turnInstanceId: "main-2" },
        () => getState().activeTurnInstanceId === "main-2");
      expect(liveIds()).toEqual(["task-bg", "bg-done", "bg-open"]);
      await emitAndWait(act, source, { type: "thinking", turnId: "2", turnInstanceId: "main-3" },
        () => getState().activeTurnInstanceId === "main-3");
      expect(liveIds()).toEqual(["bg-done", "bg-open"]);
      // An agent's call is never in the main agent's turn.
      expect(getState().liveTools.map((tool) => tool.turnInstanceId)).toEqual(["agent-1", "agent-1"]);

      // The agent's own turns do for its calls what the main agent's do for the main agent's.
      await emitAndWait(act, source, { type: "agent_turn", agentToolCallId: "task-bg", turnInstanceId: "agent-2" },
        () => getState().agentTurnInstanceIds["task-bg"] === "agent-2");
      expect(liveIds()).toEqual(["bg-done", "bg-open"]);
      await emitAndWait(act, source, { type: "agent_turn", agentToolCallId: "task-bg", turnInstanceId: "agent-3" },
        () => getState().agentTurnInstanceIds["task-bg"] === "agent-3");
      // A call still in flight is never let go.
      expect(liveIds()).toEqual(["bg-open"]);
    });
  });

  it("knows the main agent is waiting from the moment it stops until it starts a turn again", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, { type: "thinking", turnId: "0", turnInstanceId: "main-1" },
        () => getState().activeTurnInstanceId === "main-1");
      expect(getState().mainAgentIdle).toBe(false);

      await emitAndWait(act, source, { type: "main_idle" }, () => getState().mainAgentIdle);
      // Background work is holding the run open, so it is still streaming.
      expect(getState().isStreaming).toBe(true);

      await emitAndWait(act, source, { type: "thinking", turnId: "1", turnInstanceId: "main-2" },
        () => !getState().mainAgentIdle);

      await emitAndWait(act, source, { type: "main_idle" }, () => getState().mainAgentIdle);
      await emitAndWait(act, source, { type: "done", content: "Done" }, () => getState().streamStatus === "idle");
      expect(getState().mainAgentIdle).toBe(false);
    });
  });

  it("restores the agents' turns and the wait from a reconnect snapshot", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, snapshot({
        turnId: "3",
        turnInstanceId: "main-4",
        mainAgentIdle: true,
        agentTurns: [["task-bg", "agent-7"], ["bad"], "nonsense"],
        liveTools: [
          { toolCallId: "main-view", name: "view", completedAt: "2026-10-01T10:00:05.000Z" },
          { toolCallId: "bg-view", name: "view", parentToolCallId: "task-bg", turnInstanceId: "agent-7", completedAt: "2026-10-01T10:00:06.000Z" },
          // Started before the agent's first turn was known: no turn, not the main agent's.
          { toolCallId: "bg-early", name: "view", parentToolCallId: "task-bg" },
        ],
      }), () => getState().liveTools.length === 3);

      expect(getState().mainAgentIdle).toBe(true);
      expect(getState().agentTurnInstanceIds).toEqual({ "task-bg": "agent-7" });
      expect(getState().liveTools.map((tool) => [tool.toolCallId, tool.turnInstanceId])).toEqual([
        ["main-view", "main-4"],
        ["bg-view", "agent-7"],
        ["bg-early", undefined],
      ]);

      // The next turn of the agent's is applied to the right calls.
      await emitAndWait(act, source, { type: "agent_turn", agentToolCallId: "task-bg", turnInstanceId: "agent-8" },
        () => getState().agentTurnInstanceIds["task-bg"] === "agent-8");
      await emitAndWait(act, source, { type: "agent_turn", agentToolCallId: "task-bg", turnInstanceId: "agent-9" },
        () => getState().agentTurnInstanceIds["task-bg"] === "agent-9");
      expect(getState().liveTools.map((tool) => tool.toolCallId)).toEqual(["main-view", "bg-early"]);

      await emitAndWait(act, source, snapshot({ complete: true, terminalType: "done", mainAgentIdle: true, agentTurns: [["task-bg", "agent-9"]] }),
        () => getState().streamStatus === "idle");
      expect(getState().mainAgentIdle).toBe(false);
      expect(getState().agentTurnInstanceIds).toEqual({});
    });
  });

  it("tracks compaction_state events, holdStartedAt, and snapshot hydration through completion", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, snapshot({
        hold: "context-compact",
        holdStartedAt: "2026-12-21T16:00:00.000Z",
        intentText: "Compacting context",
      }), () => getState().hold === "context-compact");
      expect(getState().holdStartedAt).toBe("2026-12-21T16:00:00.000Z");

      await emitAndWait(act, source, snapshot({
        compacting: true,
        compactionStartedAt: "2026-12-21T16:01:00.000Z",
      }), () => getState().compacting);
      expect(getState().hold).toBeNull();
      expect(getState().holdStartedAt).toBeUndefined();
      expect(getState().compactionStartedAt).toBe("2026-12-21T16:01:00.000Z");

      await emitAndWait(act, source, { type: "compaction_state", compacting: false }, () => !getState().compacting);
      expect(getState().compactionStartedAt).toBeUndefined();

      await emitAndWait(act, source, {
        type: "compaction_state",
        compacting: true,
        compactionStartedAt: "2026-12-21T16:02:00.000Z",
      }, () => getState().compacting);
      await emitAndWait(act, source, { type: "done", content: "Done" }, () => getState().streamStatus === "idle");
      expect(getState().compacting).toBe(false);
      expect(getState().compactionStartedAt).toBeUndefined();
    });
  });

  it("restores in-flight thinking from a reconnect snapshot and drops it if the run is cut short", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, snapshot({
        liveReasoning: [
          { id: "r-0", content: "committed thought", sourceEventId: "assistant-message-0", completedAt: "2026-09-20T08:00:00.000Z" },
          { id: "r-1", content: "still thinking", startedAt: "2026-09-20T08:00:01.000Z" },
          { id: "bad", content: 42 },
        ],
      }), () => getState().liveReasoning.length === 2);
      expect(getState().streamStatus).toBe("thinking");

      await emitAndWait(act, source, { type: "aborted", content: "" }, () => getState().streamStatus === "idle");

      expect(getState().liveReasoning.map((block) => block.id)).toEqual(["r-0"]);
    });
  });
});

describe("useSessionStream terminal handling", () => {
  it("closes and surfaces a bridge-native run notice on abort", async () => {
    await withHarness(async ({ getState, getSource, settled, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, {
        type: "aborted",
        content: "partial",
        runNotice: { kind: "stopped", timestamp: "2026-07-24T10:00:00.000Z" },
      }, () => getState().streamStatus === "idle");

      expect(source.close).toHaveBeenCalled();
      expect(settled).toHaveBeenCalled();
      expect(getState().runNotice).toMatchObject({ kind: "stopped" });
      expect(getState().liveTools).toEqual([]);
    });
  });

  it("surfaces an error notice and leaves the transcript to disk history", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, {
        type: "error",
        message: "boom",
        runNotice: { kind: "error", message: "boom" },
      }, () => getState().streamStatus === "idle");

      expect(getState().runNotice).toMatchObject({ kind: "error", message: "boom" });
    });
  });

  it("bumps the history epoch and clears live segments when history is truncated", async () => {
    await withHarness(async ({ getState, getSource, settled, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();
      await emitAndWait(act, source, {
        type: "assistant_partial",
        content: "before truncation",
        sourceEventId: "assistant-1",
      }, () => getState().liveAssistantSegments.length === 1);
      const before = getState().historyEpoch;

      await emitAndWait(act, source, { type: "history_truncated", eventsRemoved: 4 },
        () => getState().liveAssistantSegments.length === 0);

      expect(getState().historyEpoch).toBeGreaterThan(before);
      expect(settled).toHaveBeenCalled();
    });
  });

  it("replays a completed run from a terminal snapshot", async () => {
    await withHarness(async ({ getState, getSource, settled, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, snapshot({
        complete: true,
        terminalType: "aborted",
        runNotice: { kind: "stopped" },
      }), () => getState().streamStatus === "idle");

      expect(source.close).toHaveBeenCalled();
      expect(settled).toHaveBeenCalled();
      expect(getState().runNotice).toMatchObject({ kind: "stopped" });
    });
  });

  it("advances the epoch when a run this stream was following turns out to have finished", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();
      await emitAndWait(act, source, snapshot({ streamingContent: "typing" }),
        () => getState().streamingContent === "typing");
      const before = getState().historyEpoch;

      // The connection dropped and came back after the run ended: same run, no terminal event.
      await emitAndWait(act, source, snapshot({ complete: true, terminalType: "done" }),
        () => getState().streamStatus === "idle");

      expect(getState().historyEpoch).toBe(before + 1);
    });
  });

  it("settles a normal run without a notice and drops its output only after it finishes", async () => {
    await withHarness(async ({ getState, getSource, titleChanged, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();
      await emitAndWait(act, source, {
        type: "user_message",
        userMessage: { id: "prompt-1", content: "the prompt", pending: true },
      }, () => getState().pendingUserMessages.length === 1);
      await emitAndWait(act, source, {
        type: "assistant_partial",
        content: "the reply",
        sourceEventId: "assistant-1",
      }, () => getState().liveAssistantSegments.length === 1);

      // Mid-run this is the only copy there is.
      await act(async () => getState().dropFinishedRunOutput());
      expect(getState().liveAssistantSegments).toHaveLength(1);

      const before = getState().historyEpoch;
      await emitAndWait(act, source, { type: "done", content: "the reply", sourceEventId: "t-1" },
        () => getState().streamStatus === "idle");
      expect(getState().runNotice).toBeNull();
      expect(getState().historyEpoch).toBeGreaterThan(before);
      expect(titleChanged).toHaveBeenCalled();
      // Kept so the view can hand it off to disk history, which an undone turn never reaches.
      expect(getState().liveAssistantSegments).toHaveLength(1);
      const epoch = getState().historyEpoch;

      await act(async () => getState().dropFinishedRunOutput());
      expect(getState().liveAssistantSegments).toEqual([]);
      expect(getState().pendingUserMessages).toEqual([]);
      expect(getState().historyEpoch).toBe(epoch);
    });
  });
});

describe("useSessionStream pending interactions", () => {
  it("hydrates and resolves pending interactions", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, snapshot({
        pendingUserInputs: [
          { requestId: "input-1", question: "Continue?", allowFreeform: true },
        ],
        pendingElicitations: [
          { requestId: "elicit-1", message: "Pick one", mode: "form", requestedSchema: { properties: {} } },
        ],
        pendingShellAuths: [
          { requestId: "auth-1", program: "sudo", prompt: "Password:", inputKind: "secret", command: "sudo -A true", cwd: "/" },
        ],
      }), () => getState().pendingUserInputs.length === 1);

      expect(getState().pendingElicitations).toHaveLength(1);
      expect(getState().pendingShellAuths).toEqual([expect.objectContaining({ requestId: "auth-1", inputKind: "secret" })]);

      await emitAndWait(act, source, { type: "user_input_answered", requestId: "input-1" },
        () => getState().pendingUserInputs.length === 0);
      await emitAndWait(act, source, { type: "elicitation_resolved", requestId: "elicit-1" },
        () => getState().pendingElicitations.length === 0);
      await emitAndWait(act, source, { type: "shell_auth_resolved", requestId: "auth-1", action: "accept" },
        () => getState().pendingShellAuths.length === 0);
      await emitAndWait(act, source, {
        type: "shell_auth_requested", requestId: "auth-2", program: "ssh", prompt: "Continue connecting?",
        inputKind: "confirm", command: "ssh host.example.com", cwd: "/",
      }, () => getState().pendingShellAuths.length === 1);
      await emitAndWait(act, source, { type: "shell_auth_canceled", requestId: "auth-2", reason: "expired" },
        () => getState().pendingShellAuths.length === 0);
    });
  });

  it("ignores a late cancellation after a locally resolved elicitation", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, {
        type: "elicitation_requested",
        requestId: "elicit-1",
        message: "Pick one",
        mode: "form",
        requestedSchema: { properties: {} },
      }, () => getState().pendingElicitations.length === 1);
      await emitAndWait(act, source, { type: "elicitation_resolved", requestId: "elicit-1" },
        () => getState().pendingElicitations.length === 0);

      await act(async () => {
        source.emit({ type: "elicitation_canceled", requestId: "elicit-1", reason: "superseded" });
      });
      await waitTick();

      expect(getState().elicitationCancellation).toBeNull();
    });
  });

  it("keeps the browser handoff a pending form stands for", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, {
        type: "elicitation_requested",
        requestId: "elicit-1",
        message: "The browser needs you: pass the check",
        mode: "form",
        requestedSchema: { properties: {} },
        browserHandoff: { browserSessionId: "bs_12345678", reason: "pass the check", extra: "dropped" },
      }, () => getState().pendingElicitations.length === 1);
      await emitAndWait(act, source, {
        type: "elicitation_requested",
        requestId: "elicit-2",
        message: "Pick one",
        mode: "form",
        requestedSchema: { properties: {} },
        browserHandoff: { reason: "no session" },
      }, () => getState().pendingElicitations.length === 2);

      expect(getState().pendingElicitations[0].browserHandoff)
        .toEqual({ browserSessionId: "bs_12345678", reason: "pass the check" });
      expect(getState().pendingElicitations[1].browserHandoff).toBeUndefined();
    });
  });

  it("surfaces pending elicitation cancellation when a run aborts", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();

      await emitAndWait(act, source, {
        type: "elicitation_requested",
        requestId: "elicit-1",
        message: "Pick one",
        mode: "form",
        requestedSchema: { properties: {} },
      }, () => getState().pendingElicitations.length === 1);

      await emitAndWait(act, source, { type: "aborted", content: "" },
        () => getState().streamStatus === "idle");

      expect(getState().elicitationCancellation).toMatchObject({
        requestId: "elicit-1",
        question: "Pick one",
      });
    });
  });
});

describe("stream helpers", () => {
  it("keeps known tool names, rejects placeholders, normalizes live tools, and drops hidden ones", () => {
    expect(getKnownToolName("bash")).toBe("bash");
    expect(getKnownToolName("unknown")).toBeUndefined();
    expect(getKnownToolName("  ")).toBeUndefined();
    expect(getKnownToolName(42)).toBeUndefined();

    const tools = normalizeLiveTools([
      { toolCallId: "tc-1", name: "bash" },
      { toolCallId: "tc-2", name: "task_complete" },
      { toolCallId: "", name: "grep" },
      { toolCallId: "tc-3", name: "session_rename", args: { sessionId: "session-1" } },
    ], "session-1", "turn-1", "turn-instance-1");

    expect(tools).toMatchObject([
      { toolCallId: "tc-1", name: "bash", turnId: "turn-1", turnInstanceId: "turn-instance-1" },
    ]);
  });

  it("merges tool patches without losing earlier metadata", () => {
    const merged = upsertLiveTool(
      [{
        toolCallId: "tc-1",
        name: "bash",
        args: { command: "ls" },
        agentInstructions: [{ kind: "task", content: "Inspect it" }],
        startedAt: "t0",
      }],
      { toolCallId: "tc-1", name: "unknown", progressText: "running" },
    );

    expect(merged).toMatchObject([
      {
        toolCallId: "tc-1",
        name: "bash",
        args: { command: "ls" },
        agentInstructions: [{ kind: "task", content: "Inspect it" }],
        startedAt: "t0",
        progressText: "running",
      },
    ]);
  });

  it("keeps the ending turn's disk-backed segments for one more turn, and native ones always", () => {
    const segments = [
      { id: "old", content: "two turns ago", sourceEventId: "old", turnInstanceId: "turn-a" },
      { id: "a", content: "just persisted", sourceEventId: "a", turnInstanceId: "turn-b" },
      // An SDK event without an id can never be matched against disk, so it is not kept.
      { id: "b", content: "sdk without id", turnInstanceId: "turn-b" },
      { id: "c", content: "native", bridgeNative: true },
    ];

    // Its history read is usually still in flight when the next turn starts.
    expect(retireSegmentsAtTurnBoundary(segments, "turn-b")).toMatchObject([{ id: "a" }, { id: "c" }]);
    // Without a known ending turn nothing disk-backed can be kept safely.
    expect(retireSegmentsAtTurnBoundary(segments, undefined)).toMatchObject([{ id: "c" }]);
  });

  it("normalizes run notices and rejects unknown kinds", () => {
    expect(normalizeRunNotice({ kind: "stopped" })).toMatchObject({ kind: "stopped" });
    expect(normalizeRunNotice(Object.assign([], { kind: "stopped" }))).toBeNull();
    expect(normalizeRunNotice({ kind: "nonsense" })).toBeNull();
    expect(normalizeRunNotice(null)).toBeNull();
  });
});

describe("useSessionStream run mode", () => {
  it("takes the run mode from the server so a reload still knows the run is on Autopilot", async () => {
    await withHarness(async ({ getState, getSource, act }) => {
      await act(async () => getState().reconnect("session-1"));
      const source = getSource();
      source.open();
      await emitAndWait(act, source, snapshot({ runMode: "autopilot" }), () => getState().runMode === "autopilot");

      await emitAndWait(act, source, { type: "run_mode", runMode: "interactive" }, () => getState().runMode === "interactive");

      // A snapshot of a different run that cannot name its mode leaves it unknown.
      await emitAndWait(act, source, snapshot({ runId: "run-2" }), () => getState().runMode === undefined);
    });
  });
});
