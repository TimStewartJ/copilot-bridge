import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, type InfiniteData } from "@tanstack/react-query";
import type { Session, TaskArchivedSessionsResponse } from "../../api";
import type { StatusEvent } from "../../useStatusStream";
import { queryKeys } from "../../queryClient";
import { helmStateQueryKey } from "../../helm/helm-api";
import { emptyBackgroundAgentsSummary } from "../../../shared/session-agents.js";
import { TASK_OVERVIEW_KEY } from "./useTaskOverview";
import { projectSessionEvent, projectVoiceSessionActivity, settleVoiceSessionActivity, type SessionEventEffects } from "./session-events";

const clients: QueryClient[] = [];
afterEach(() => { for (const client of clients.splice(0)) client.clear(); });

function fixture() {
  const queryClient = new QueryClient();
  clients.push(queryClient);
  const sessions: Session[] = ["one", "two"].map((sessionId) => ({
    sessionId,
    summary: sessionId,
    runState: "idle",
    modifiedTime: "2026-10-16T17:00:00.000Z",
    triggerSummary: { count: 0, runningCount: 0, nextRunAt: null },
  }));
  const activeKey = queryKeys.sessions({ includeArchived: false });
  const allKey = queryKeys.sessions({ includeArchived: true });
  const pagesKey = queryKeys.taskArchivedSessions("task");
  queryClient.setQueryData(activeKey, sessions);
  queryClient.setQueryData(allKey, sessions);
  queryClient.setQueryData<InfiniteData<TaskArchivedSessionsResponse>>(pagesKey, {
    pages: [{ sessions, offset: 0, total: 2 }],
    pageParams: [0],
  });
  const effects = {
    queries: { invalidateQueries: vi.fn(async () => undefined) },
    isHelmSession: vi.fn(() => false),
    onBusy: vi.fn(),
    onArchived: vi.fn(),
    onHistoryTruncated: vi.fn(),
  } satisfies SessionEventEffects;
  return {
    queryClient, effects, activeKey, allKey, pagesKey,
    project: (event: StatusEvent) => projectSessionEvent(queryClient, event, effects),
  };
}

describe("session event projection", () => {
  it.each([
    [{ runState: "busy", intentText: "Checking results" }, "Checking results", "busy", false],
    [{ runState: "busy", intentText: "Uploading voice input" }, "Sending voice message", "busy", true],
    [{ runState: "idle", intentText: "Old intent" }, "Sending voice message", "busy", false],
    [{ runState: "stalled", intentText: "Checking results" }, "Checking results", "stalled", false],
  ] satisfies [Partial<Session>, string, Session["runState"], boolean][])(
    "replaces only its own voice placeholder, keeps a run's intent and stalled state: %j",
    (initial, intentText, runState, projectedFirst) => {
      const { queryClient, activeKey, allKey, pagesKey } = fixture();
      if (projectedFirst) projectVoiceSessionActivity(queryClient, { sessionId: "one", status: "uploading" });
      for (const key of [activeKey, allKey]) {
        queryClient.setQueryData<Session[]>(key, (rows) => rows?.map((row) => ({ ...row, ...initial })));
      }
      projectVoiceSessionActivity(queryClient, { sessionId: "one", status: "sending" });
      expect(queryClient.getQueryData<Session[]>(activeKey)?.[0]).toMatchObject({ intentText, runState });
      expect(queryClient.getQueryData<Session[]>(allKey)?.[0]).toMatchObject({ intentText, runState });
      expect(queryClient.getQueryData<InfiniteData<TaskArchivedSessionsResponse>>(pagesKey)?.pages[0].sessions[0])
        .toMatchObject({ intentText: "Sending voice message", runState: "busy" });
    },
  );

  it.each([
    [true, undefined, { runState: "idle", intentText: null }],
    [true, "Checking results", { runState: "busy", intentText: "Checking results" }],
    // An agent's intent is never read as the placeholder, whatever it says.
    [false, "Processing voice input", { runState: "busy", intentText: "Processing voice input" }],
  ] satisfies [boolean, string | undefined, Partial<Session>][])(
    "clears a chat's dictation activity when no run started, and leaves a run's own intent alone: %j",
    (projected, agentIntent, expected) => {
      const { queryClient, activeKey, project } = fixture();
      if (projected) projectVoiceSessionActivity(queryClient, { sessionId: "one", status: "transcribing" });
      if (agentIntent) {
        project({ type: "session:busy", sessionId: "one" });
        project({ type: "session:intent", sessionId: "one", intent: agentIntent });
      }
      settleVoiceSessionActivity(queryClient, "one");
      expect(queryClient.getQueryData<Session[]>(activeKey)?.[0]).toMatchObject(expected);
    },
  );

  it("only inserts a newly created voice chat, even before Helm and task lists load", () => {
    const { queryClient, activeKey, allKey } = fixture();
    const active = () => queryClient.getQueryData<Session[]>(activeKey)!;
    queryClient.setQueryData(allKey, [...active(), { sessionId: "archived", archived: true }]);
    projectVoiceSessionActivity(queryClient, { sessionId: "helm", status: "uploading" });
    projectVoiceSessionActivity(queryClient, { sessionId: "helm", status: "transcribing" });
    expect(projectVoiceSessionActivity(queryClient, { sessionId: "archived", status: "sending", createdSession: true })).toBe(false);
    projectVoiceSessionActivity(queryClient, { sessionId: "quick", status: "accepted", createdSession: true });
    projectVoiceSessionActivity(queryClient, { sessionId: "linked", taskId: "task", status: "accepted", createdSession: true });
    expect(active().map((row) => row.sessionId)).toEqual(["linked", "quick", "one", "two"]);
    expect(active()[0]).toMatchObject({ linkedTaskIds: ["task"], runState: "busy" });
    expect(queryClient.getQueryData<Session[]>(allKey)?.at(-1)).toMatchObject({ archived: true, runState: "busy" });
  });

  it("protects projected voice activity from an older list response", async () => {
    const { queryClient, activeKey } = fixture();
    let resolve!: (rows: Session[]) => void;
    const pending = queryClient.fetchQuery({
      queryKey: activeKey,
      queryFn: () => new Promise<Session[]>((done) => { resolve = done; }),
    });
    const original = queryClient.getQueryData<Session[]>(activeKey) ?? [];
    projectVoiceSessionActivity(queryClient, { sessionId: "one", status: "uploading" });
    resolve(original);
    await pending;
    expect(queryClient.getQueryData<Session[]>(activeKey)?.[0]).toMatchObject({
      runState: "busy", intentText: "Uploading voice input",
    });
  });

  it.each([
    [{ type: "session:busy", sessionId: "one" }, { runState: "busy" }, true],
    [{ type: "session:stalled", sessionId: "one" }, { runState: "stalled" }, true],
    [{ type: "session:idle", sessionId: "one" }, { runState: "idle", intentText: null }, true],
    [{ type: "session:hold", sessionId: "one", hold: "context-compact", intent: "Compacting context" },
      { runState: "busy", intentText: "Compacting context" }, true],
    [{ type: "session:hold", sessionId: "one", hold: null },
      { runState: "idle", intentText: null }, true],
    [{ type: "session:trigger-summary", sessionId: "one", triggerSummary: { count: 1, runningCount: 1, nextRunAt: null } },
      { triggerSummary: { count: 1, runningCount: 1, nextRunAt: null } }, true],
    [{ type: "session:mode", sessionId: "one", agentMode: "autopilot" }, { agentMode: "autopilot" }],
    [{ type: "session:mode", sessionId: "one", agentMode: "interactive" }, { agentMode: null }],
    [{ type: "session:intent", sessionId: "one", intent: "Working" }, { intentText: "Working" }],
    [{ type: "session:intent", sessionId: "one" }, { intentText: null }],
    [{ type: "session:title", sessionId: "one", title: "Renamed" }, { summary: "Renamed" }, true],
    [{ type: "session:user-input", sessionId: "one", pendingUserInputCount: 2 },
      { pendingUserInputCount: 2, needsUserInput: true }, true],
    [{ type: "session:user-input", sessionId: "one" },
      { pendingUserInputCount: 0, needsUserInput: false }, true],
    [{ type: "session:agents", sessionId: "one", backgroundAgents: emptyBackgroundAgentsSummary() },
      { backgroundAgents: emptyBackgroundAgentsSummary() }],
  ] satisfies [StatusEvent, Partial<Session>, boolean?][])("patches the same session in every cache: %j", (event, patch, refreshesHelm?: boolean) => {
    const { queryClient, project, effects, activeKey, allKey, pagesKey } = fixture();
    effects.isHelmSession.mockReturnValue(true);
    expect(project(event)).toBe(true);
    const invalidation = expect(effects.queries.invalidateQueries);
    (refreshesHelm ? invalidation : invalidation.not).toHaveBeenCalledWith({ queryKey: helmStateQueryKey });
    for (const key of [activeKey, allKey]) {
      expect(queryClient.getQueryData<Session[]>(key)?.[0]).toMatchObject(patch);
      expect(queryClient.getQueryData<Session[]>(key)?.[1]).toMatchObject({ sessionId: "two", runState: "idle" });
    }
    expect(queryClient.getQueryData<InfiniteData<TaskArchivedSessionsResponse>>(pagesKey)?.pages[0].sessions[0])
      .toMatchObject(patch);
  });

  it("puts a chat's new playbook in its model state, and removes it when cleared", () => {
    const { queryClient, project } = fixture();
    const key = queryKeys.sessionModel("one");
    queryClient.setQueryData(key, { model: "gpt-5.6", source: "live" });
    project({ type: "session:playbook", sessionId: "one", playbook: { playbook: "bug-fix", source: "agent", label: "Bug fix" } });
    expect(queryClient.getQueryData(key)).toEqual({
      model: "gpt-5.6", source: "live", playbook: { playbook: "bug-fix", source: "agent", label: "Bug fix" },
    });
    project({ type: "session:playbook", sessionId: "one", playbook: {} });
    expect(queryClient.getQueryData(key)).toEqual({ model: "gpt-5.6", source: "live" });
  });

  it("applies bulk archive changes once and refreshes all affected query families", () => {
    const { queryClient, project, effects, activeKey } = fixture();
    project({ type: "session:archived", sessionIds: ["one", "two"], archived: true });
    expect(queryClient.getQueryData<Session[]>(activeKey)?.every((session) => session.archived)).toBe(true);
    expect(effects.onArchived).toHaveBeenCalledExactlyOnceWith(["one", "two"], true);
    expect(effects.queries.invalidateQueries.mock.calls).toEqual([
      [{ queryKey: ["sessions"] }],
      [{ queryKey: queryKeys.taskArchivedSessionsRoot }],
      [{ queryKey: queryKeys.tasks }],
      [{ queryKey: queryKeys.dashboard }],
      [{ queryKey: queryKeys.triggersRoot }],
    ]);
  });

  it.each([undefined, "one"])("limits ordinary list invalidations to the appropriate scope: %s", (sessionId) => {
    const { project, effects, activeKey } = fixture();
    project({ type: "sessions:changed", sessionId });
    expect(effects.queries.invalidateQueries.mock.calls).toEqual([
      [{ queryKey: sessionId ? activeKey : ["sessions"] }],
      [{ queryKey: queryKeys.dashboard }],
    ]);
  });

  it("updates chat trigger and history hints without inventing transcript state", () => {
    const { project, effects } = fixture();
    project({
      type: "session:trigger-summary",
      sessionId: "one",
      triggerSummary: { count: 1, runningCount: 0, nextRunAt: null },
    });
    expect(effects.queries.invalidateQueries.mock.calls).toEqual([
      [{ queryKey: queryKeys.sessionTriggers("one") }],
      [{ queryKey: TASK_OVERVIEW_KEY }],
    ]);
    effects.queries.invalidateQueries.mockClear();
    project({ type: "session:history-truncated", sessionId: "one" });
    expect(effects.onHistoryTruncated).toHaveBeenCalledExactlyOnceWith("one");
    expect(effects.queries.invalidateQueries).not.toHaveBeenCalled();
  });

  it("announces a fired task trigger through the same busy hint and refresh path", () => {
    const { project, effects, activeKey } = fixture();
    project({ type: "trigger:fired", sessionId: "one", taskId: "task", triggerId: "trigger", triggerName: "Daily" });
    expect(effects.onBusy).toHaveBeenCalledExactlyOnceWith("one");
    expect(effects.queries.invalidateQueries.mock.calls).toEqual([
      [{ queryKey: activeKey }],
      [{ queryKey: queryKeys.tasks }],
      [{ queryKey: TASK_OVERVIEW_KEY }],
      [{ queryKey: queryKeys.task("task") }],
      [{ queryKey: queryKeys.taskTriggers("task") }],
      [{ queryKey: queryKeys.triggerChats("trigger") }],
    ]);
  });

  it("leaves other application events to their existing owners", () => {
    const { project, effects } = fixture();
    expect(project({ type: "status:connected" })).toBe(false);
    expect(project({ type: "task:changed", taskId: "task" })).toBe(false);
    expect(project({ type: "docs:changed", docPath: "note" })).toBe(false);
    expect(effects.queries.invalidateQueries).not.toHaveBeenCalled();
    expect(effects.onBusy).not.toHaveBeenCalled();
  });

  it("refreshes continuation evidence when helpers or attached commands change, without inventing unread", () => {
    const { project, effects, queryClient, activeKey } = fixture();
    for (const type of ["session:continuation", "session:agents"] as const) {
      effects.queries.invalidateQueries.mockClear();
      expect(project({ type, sessionId: "one" })).toBe(true);
      expect(effects.queries.invalidateQueries).toHaveBeenCalledExactlyOnceWith({ queryKey: TASK_OVERVIEW_KEY });
    }
    expect(queryClient.getQueryData<Session[]>(activeKey)?.[0].runState).toBe("idle");
    expect(effects.onBusy).not.toHaveBeenCalled();
  });

  it("keeps the busy event over an older poll and signals and refreshes the session back to idle", async () => {
    const { queryClient, project, effects, activeKey } = fixture();
    let resolve!: (sessions: Session[]) => void;
    const pending = queryClient.fetchQuery({
      queryKey: activeKey,
      queryFn: () => new Promise<Session[]>((innerResolve) => { resolve = innerResolve; }),
    });
    project({ type: "session:busy", sessionId: "one" });
    expect(effects.onBusy).toHaveBeenCalledExactlyOnceWith("one");
    expect(effects.queries.invalidateQueries).toHaveBeenCalledExactlyOnceWith({ queryKey: queryKeys.dashboard });
    resolve([{
      sessionId: "one", summary: "Fresh title", runState: "idle",
      modifiedTime: "2026-10-16T17:00:00.000Z",
      triggerSummary: { count: 0, runningCount: 0, nextRunAt: null },
    }]);
    await pending;
    expect(queryClient.getQueryData<Session[]>(activeKey)?.[0]).toMatchObject({
      summary: "Fresh title", runState: "busy",
    });

    effects.queries.invalidateQueries.mockClear();
    project({ type: "session:idle", sessionId: "one" });
    expect(effects.queries.invalidateQueries.mock.calls).toEqual([
      [{ queryKey: activeKey }], [{ queryKey: queryKeys.dashboard }],
    ]);
  });

  it("wakes open chats on compaction/reset holds only, not model switches or undo holds", () => {
    const { queryClient, project, effects, activeKey } = fixture();
    for (const hold of ["context-compact", "context-handoff", "image-compaction"] as const) {
      effects.onBusy.mockClear();
      project({ type: "session:hold", sessionId: "one", hold, intent: "Compacting" });
      expect(effects.onBusy).toHaveBeenCalledExactlyOnceWith("one");
    }
    for (const hold of ["model-switching", "history-undo", "fork-source"] as const) {
      effects.onBusy.mockClear();
      project({ type: "session:hold", sessionId: "one", hold, intent: "Busy" });
      expect(effects.onBusy).not.toHaveBeenCalled();
    }
    project({ type: "session:hold", sessionId: "one", hold: "context-compact", intent: "Compacting context" });
    project({ type: "session:hold", sessionId: "one", hold: null, runState: "busy" });
    expect(queryClient.getQueryData<Session[]>(activeKey)?.[0]).toMatchObject({
      runState: "busy",
      intentText: null,
    });
  });
});
