import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deleteDbEntryPage,
  createSession,
  createTaskSession,
  fetchExternalSessionUse,
  fetchSessionFork,
  fetchSessionReset,
  getSessionReadThroughActivityTime,
  getSessionRunState,
  isSessionActive,
  listSessionResets,
  serializeSettingsPatch,
  setSessionContext,
  startSessionFork,
  startSessionReset,
  updateDbEntryPage,
  type Session,
} from "./api";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("session run-state helpers", () => {
  it("reports the server runState and treats only idle as inactive", () => {
    expect(getSessionRunState({ runState: "stalled" })).toBe("stalled");
    expect(isSessionActive({ runState: "stalled" })).toBe(true);
    expect(isSessionActive({ runState: "busy" })).toBe(true);
    expect(isSessionActive({ runState: "idle" })).toBe(false);
  });
});

describe("getSessionReadThroughActivityTime", () => {
  it("does not use visible activity that has not been rendered", () => {
    expect(getSessionReadThroughActivityTime(
      {
        sessionId: "session-1",
        lastVisibleActivityAt: "2026-05-07T21:10:00.000Z",
        lastAttentionAt: "2026-05-07T21:05:00.000Z",
      } as Session,
      "2026-05-07T21:00:00.000Z",
    )).toBe("2026-05-07T21:05:00.000Z");
  });

  it("falls back to the rendered visible cursor when attention is older", () => {
    expect(getSessionReadThroughActivityTime(
      {
        lastAttentionAt: "2026-05-07T20:55:00.000Z",
      },
      "2026-05-07T21:00:00.000Z",
    )).toBe("2026-05-07T21:00:00.000Z");
  });
});

describe("external session use client API", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("batches large session lists and merges confirmed IDs", async () => {
    const sessionIds = Array.from(
      { length: 501 },
      (_, index) => `${String(index).padStart(8, "0")}-0000-4000-8000-000000000000`,
    );
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({
          status: "available",
          inUse: [sessionIds[0]],
          checkedAt: "2026-08-26T20:00:00.000Z",
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({
          status: "available",
          inUse: [sessionIds[500]],
          checkedAt: "2026-08-26T20:00:01.000Z",
        }),
      }));

    await expect(fetchExternalSessionUse(sessionIds)).resolves.toEqual({
      status: "available",
      inUse: [sessionIds[0], sessionIds[500]],
      checkedAt: "2026-08-26T20:00:01.000Z",
    });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
  });
});

describe("serializeSettingsPatch", () => {
  it("serializes response-style preferences without changing other instructions", () => {
    const updates = {
      model: "selected-model", reasoningEffort: "high", contextTier: "long_context" as const,
      responseStyle: { detail: "detailed" as const, guidance: "Use plain prose.\nKeep useful examples." },
      customInstructions: "Prefer TypeScript.",
    };
    expect(serializeSettingsPatch(updates)).toBe(JSON.stringify(updates));
  });

  it("serializes explicit resets without dropping or changing unrelated preferences", () => {
    const wire = serializeSettingsPatch({
      theme: "dark", customInstructions: "Prefer plain prose", model: undefined, reasoningEffort: undefined, contextTier: undefined,
      lastModelPreset: undefined, responseStyle: undefined, computerUse: undefined,
      providers: undefined, browser: undefined, identity: undefined, helm: undefined,
    });
    expect(JSON.parse(wire)).toEqual({
      theme: "dark", customInstructions: "Prefer plain prose", model: "", reasoningEffort: "", contextTier: "",
      lastModelPreset: "", responseStyle: {}, computerUse: {},
      providers: null, browser: null, identity: null, helm: null,
    });
  });

  describe("session creation client API", () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    function stubSessionResponse(sessionId: string) {
      vi.stubGlobal("fetch", vi.fn(async () => ({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ sessionId }),
      })));
    }

    it("sends explicit model, effort, and context for a new quick chat", async () => {
      stubSessionResponse("session-1");

      await expect(createSession({
        model: "gpt-5.6",
        reasoningEffort: "high",
        contextTier: "long_context",
      })).resolves.toBe("session-1");

      expect(vi.mocked(fetch).mock.calls[0]).toEqual([
        "/api/sessions",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            model: "gpt-5.6",
            reasoningEffort: "high",
            contextTier: "long_context",
          }),
        }),
      ]);
    });

    it("omits a blank model override for a task session", async () => {
      stubSessionResponse("task-session");

      await expect(createTaskSession("task-1", { model: "" })).resolves.toBe("task-session");

      expect(vi.mocked(fetch).mock.calls[0]).toEqual([
        "/api/tasks/task-1/session",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({}),
        }),
      ]);
    });

  });
});

describe("session fork client API", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("queues a fork and fetches its background status", async () => {
    const accepted = {
      reused: false,
      job: {
        id: "fork-job-1",
        sourceSessionId: "session/one",
        status: "queued",
        bounded: true,
        createdAt: "2026-08-18T16:00:00.000Z",
        updatedAt: "2026-08-18T16:00:00.000Z",
      },
    } as const;
    const completed = {
      ...accepted.job,
      status: "succeeded",
      sessionId: "forked-session",
      completedAt: "2026-08-18T16:00:05.000Z",
      updatedAt: "2026-08-18T16:00:05.000Z",
    } as const;
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 202,
        statusText: "Accepted",
        json: async () => accepted,
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => completed,
      }));

    await expect(startSessionFork("session/one", { toEventId: "event-2" })).resolves.toEqual(accepted);
    await expect(fetchSessionFork("fork/job")).resolves.toEqual(completed);

    expect(vi.mocked(fetch).mock.calls).toEqual([
      [
        "/api/sessions/session%2Fone/fork",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ toEventId: "event-2" }),
        }),
      ],
      ["/api/session-forks/fork%2Fjob", expect.objectContaining({ signal: undefined })],
    ]);
  });

  it("encodes session ids for context switches, resets, and task-targeted forks", async () => {
    const contextResp = {
      sessionId: "session/one",
      taskId: "task-2",
      taskTitle: "Budget review",
      promotedFromHelm: true,
      deferredReload: false,
    };
    const resetResp = {
      reused: false,
      job: {
        id: "reset-1",
        sourceSessionId: "session/one",
        mode: "fresh" as const,
        carryForward: true,
        status: "queued" as const,
        createdAt: "2026-08-18T16:00:00.000Z",
        updatedAt: "2026-08-18T16:00:00.000Z",
      },
    };
    const forkAccepted = {
      reused: false,
      job: {
        id: "fork-2",
        sourceSessionId: "session/one",
        status: "queued",
        bounded: false,
        createdAt: "2026-08-18T16:00:00.000Z",
        updatedAt: "2026-08-18T16:00:00.000Z",
      },
    };
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, statusText: "OK", json: async () => contextResp })
      .mockResolvedValueOnce({ ok: true, status: 202, statusText: "Accepted", json: async () => resetResp })
      .mockResolvedValueOnce({ ok: true, status: 202, statusText: "Accepted", json: async () => forkAccepted })
      .mockResolvedValueOnce({ ok: true, status: 200, statusText: "OK", json: async () => ({ jobs: [resetResp.job] }) })
      .mockResolvedValueOnce({ ok: true, status: 200, statusText: "OK", json: async () => resetResp.job }));

    await expect(setSessionContext("session/one", { taskId: "task-2" })).resolves.toEqual(contextResp);
    await expect(startSessionReset("session/one", { mode: "fresh", carryForward: true })).resolves.toEqual(resetResp);
    await expect(startSessionFork("session/one", { targetTaskId: "task-2", pinInMultiview: true })).resolves.toEqual(forkAccepted);
    await expect(listSessionResets("session/one")).resolves.toEqual({ jobs: [resetResp.job] });
    await expect(fetchSessionReset("reset/1")).resolves.toEqual(resetResp.job);

    expect(vi.mocked(fetch).mock.calls).toEqual([
      [
        "/api/sessions/session%2Fone/context",
        expect.objectContaining({
          method: "PUT",
          body: JSON.stringify({ taskId: "task-2" }),
        }),
      ],
      [
        "/api/sessions/session%2Fone/reset",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ mode: "fresh", carryForward: true }),
        }),
      ],
      [
        "/api/sessions/session%2Fone/fork",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ targetTaskId: "task-2", pinInMultiview: true }),
        }),
      ],
      [
        "/api/session-resets?sessionId=session%2Fone",
        expect.any(Object),
      ],
      [
        "/api/session-resets/reset%2F1",
        expect.any(Object),
      ],
    ]);
  });
});

describe("docs DB entry client API", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubJsonResponse(body: unknown, init: { ok?: boolean; status?: number; statusText?: string } = {}) {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: init.ok ?? true,
      status: init.status ?? 200,
      statusText: init.statusText ?? "OK",
      json: async () => body,
    })));
  }

  it("encodes each path segment and sends PATCH content or a bodyless DELETE", async () => {
    stubJsonResponse({});

    await updateDbEntryPage("incidents/march outage", { content: "---\ntitle: X\n---\n\nbody" });
    await deleteDbEntryPage("incidents/march outage");

    expect(vi.mocked(fetch).mock.calls).toEqual([
      [
        "/api/docs/db/incidents/march%20outage",
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content: "---\ntitle: X\n---\n\nbody" }),
        },
      ],
      ["/api/docs/db/incidents/march%20outage", { method: "DELETE" }],
    ]);
  });

  it("throws the server error message on failure", async () => {
    stubJsonResponse({ error: "Invalid frontmatter: bad" }, { ok: false, status: 400 });

    await expect(updateDbEntryPage("incidents/x", { content: "bad" }))
      .rejects.toThrow("Invalid frontmatter: bad");
  });
});
