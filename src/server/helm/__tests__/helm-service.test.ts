import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AppContext } from "../../app-context.js";
import { createTestBus, makeTestDir, setupTestDb } from "../../__tests__/helpers.js";
import { HelmError, HelmService } from "../helm-service.js";
import { createHelmStore } from "../helm-store.js";
import { retentionFixture } from "./retention-fixture.js";
import { applyHelmSessionProfile } from "../helm-session-profile.js";
import { defineBridgeTool } from "../../agent-tools-mcp/adapter.js";
import type { HelmBridgeFacade } from "../helm-tools.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

function createHarness() {
  let now = Date.parse("2026-09-18T09:00:00.000Z");
  const dataDir = makeTestDir("helm-service");
  const copilotHome = join(dataDir, ".copilot");
  const busy = new Set<string>();
  const globalBus = createTestBus();
  const db = setupTestDb();
  const { persist, ...history } = retentionFixture(db, copilotHome);
  const sessionManager = {
    ...history.sessionManager,
    isSessionBusy: vi.fn((sessionId: string) => busy.has(sessionId)),
    hasRunInFlight: vi.fn(() => false),
    isSessionStalled: vi.fn(() => false),
    getPendingUserInputCount: vi.fn(() => 0),
    listModels: vi.fn(async () => [{ id: "claude-opus-5" }, { id: "gpt-6-luna" }]),
    validateModelSelection: vi.fn(async () => ({ ok: true })),
    createSession: vi.fn(async (options: { expectedSessionId?: string }) => ({ sessionId: options.expectedSessionId! })),
  };
  const ctx = {
    ...history,
    globalBus,
    sessionManager,
    settingsStore: { getSettings: () => ({ model: "claude-opus-5", modelRoles: { helm: { model: "gpt-6-luna" } } }) },
    taskStore: { getTask: () => undefined, listTasks: () => [], listTaskLinksBySession: () => new Map() },
    eventBusRegistry: { getBus: () => undefined },
    runtimePaths: { dataDir, docsDir: join(dataDir, "docs"), env: {} },
  } as unknown as AppContext;
  const facade: HelmBridgeFacade = {
    listSessions: async () => [],
    markRead: () => undefined,
    listArchiveCandidateIds: async () => new Set(),
  };
  const deleted: string[] = [];
  const store = createHelmStore(db);
  const helm = new HelmService({
    ctx,
    store,
    facade,
    deleteSession: async (sessionId) => {
      deleted.push(sessionId);
    },
    now: () => now,
  });
  return {
    helm,
    store,
    ctx,
    sessionManager,
    globalBus,
    deleted,
    busy,
    copilotHome,
    persist,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("HelmService conversations", () => {
  it("creates a profiled Helm conversation and returns to it after starting fresh", async () => {
    const { helm, store, sessionManager, deleted } = createHarness();
    sessionManager.createSession.mockImplementationOnce(async (options: { expectedSessionId?: string }) => {
      // The profile resolver must already recognize the id while the session is being built.
      expect(store.isHelmSession(options.expectedSessionId)).toBe(true);
      // A pane that appeared now would replace the composer whose first message is being sent.
      expect(helm.listPins()).toEqual([]);
      return { sessionId: options.expectedSessionId! };
    });
    const conversation = await helm.createConversation();
    // Leave the model, effort and context to the same defaults as an ordinary new chat.
    expect(sessionManager.createSession).toHaveBeenCalledWith({ expectedSessionId: conversation.sessionId });
    expect(conversation).toMatchObject({ turnCount: 0, busy: false, title: null });
    expect(helm.listPins()).toEqual([conversation.sessionId]);
    expect((await helm.getState()).current?.sessionId).toBe(conversation.sessionId);
    helm.recordTurn(conversation.sessionId);
    const fresh = await helm.startFresh();
    expect(fresh.current).toBeNull();
    expect(fresh.resumable?.sessionId).toBe(conversation.sessionId);
    expect(fresh.recent.map((entry) => entry.sessionId)).toEqual([conversation.sessionId]);
    expect(deleted).toEqual([]);
    expect((await helm.resumeConversation(conversation.sessionId)).sessionId).toBe(conversation.sessionId);
    expect((await helm.getState()).current?.sessionId).toBe(conversation.sessionId);
    await expect(helm.resumeConversation("missing")).rejects.toBeInstanceOf(HelmError);
  });

  it("honors a requested model and rolls back when creation fails", async () => {
    const { helm, store, sessionManager } = createHarness();
    const first = await helm.createConversation({ model: "gpt-6-luna" });
    expect(sessionManager.createSession).toHaveBeenLastCalledWith({
      expectedSessionId: first.sessionId,
      model: "gpt-6-luna",
    });
    helm.recordTurn(first.sessionId);

    sessionManager.createSession.mockRejectedValueOnce(new Error("Session capacity reached"));
    await expect(helm.createConversation()).rejects.toThrow("Session capacity reached");
    expect(store.list().map((record) => record.sessionId)).toEqual([first.sessionId]);
    expect(store.getCurrent()?.sessionId).toBe(first.sessionId);
  });

  it("opens more than eight conversations beside each other, and archiving deletes nothing", async () => {
    const { helm, deleted } = createHarness();
    const first = await helm.createConversation();
    const opened = [first.sessionId];
    for (let index = 1; index < 10; index++) opened.push((await helm.createConversation()).sessionId);
    const state = await helm.getState();
    expect(state.open.map((conversation) => conversation.sessionId)).toEqual(opened);
    expect(state.current?.sessionId).toBe(opened.at(-1));
    expect(state.recent).toEqual([]);

    const archived = await helm.archiveConversation(first.sessionId);
    expect(archived.open.map((conversation) => conversation.sessionId)).toEqual(opened.slice(1));
    expect(archived.recent.map((conversation) => conversation.sessionId)).toEqual([first.sessionId]);
    // Resuming reopens it in its old place even when more than eight others are open.
    const extra = await helm.createConversation();
    await helm.resumeConversation(first.sessionId);
    expect((await helm.getState()).open.map((conversation) => conversation.sessionId)).toEqual([
      ...opened,
      extra.sessionId,
    ]);
    helm.setPin(opened[1], false);
    await helm.resumeConversation(opened[1]);
    expect(helm.listPins()).toEqual([opened[1], first.sessionId, extra.sessionId, ...opened.slice(2).reverse()]);
    expect(deleted).toEqual([]);
  });

  it("the phone app's reset archives a conversation nobody spoke in and leaves the others open", async () => {
    const { helm, deleted, store, persist, ctx } = createHarness();
    const spoken = await helm.createConversation();
    helm.recordTurn(spoken.sessionId);
    const empty = await helm.createConversation();
    persist(empty.sessionId, "session.resume");
    const trigger = ctx.triggerStore!.create({
      sessionId: empty.sessionId, prompt: "Update", when: { kind: "every", seconds: 600 },
      action: { kind: "chat", via: "message" }, nextRunAt: empty.lastActiveAt,
    });
    const state = await helm.startFresh();
    expect(ctx.triggerStore!.get(trigger.id)?.status).toBe("cancelled");
    expect(ctx.triggerStore!.reactivate(trigger.id, empty.lastActiveAt)).toBe(false);
    expect(state.current).toBeNull();
    expect(state.open.map((conversation) => conversation.sessionId)).toEqual([spoken.sessionId]);
    expect(deleted).toEqual([]);
    expect(ctx.sessionMetaStore.isArchived(empty.sessionId)).toBe(true);
    expect(store.get(empty.sessionId)?.isOpen).toBe(false);
    expect(state.recent.map((entry) => entry.sessionId)).toEqual([empty.sessionId]);
  });

  it("keeps an idle pane and every archived Helm regardless of age or history length", async () => {
    const { helm, store, ctx, advance } = createHarness();
    const first = await helm.createConversation();
    helm.recordTurn(first.sessionId);
    helm.setPin(first.sessionId, true);
    await helm.archiveConversation(first.sessionId);
    expect(helm.listPins()).toEqual([]);
    for (let i = 0; i < 30; i++) {
      advance(DAY);
      const { sessionId } = await helm.createConversation();
      ctx.sessionMetaStore.setArchived(sessionId, true);
    }
    expect(helm.listPins()).toEqual([]);
    const active = await helm.createConversation();
    advance(365 * DAY);
    const state = await helm.getState();
    expect(state.current?.sessionId).toBe(active.sessionId);
    expect(state.recent).toHaveLength(31);
    expect(state.recent.at(-1)).toMatchObject({ sessionId: first.sessionId, turnCount: 1 });
    expect(store.isHelmSession(first.sessionId)).toBe(true);
    await helm.resumeConversation(first.sessionId);
    expect(ctx.sessionMetaStore.isArchived(first.sessionId)).toBe(false);
    expect(helm.listPins()).toEqual([first.sessionId, active.sessionId]);
    expect((await helm.getState()).open.map((entry) => entry.sessionId)).toEqual([first.sessionId, active.sessionId]);
  });

  it("shows a quiet Helm as watching through the last trigger run and its queued result", async () => {
    const { helm, advance, ctx } = createHarness();
    const { sessionId, lastActiveAt } = await helm.createConversation();
    const triggers = ctx.triggerStore!;
    const trigger = triggers.create({
      sessionId, prompt: "Report", when: { kind: "at", at: lastActiveAt },
      action: { kind: "chat", via: "message" }, nextRunAt: lastActiveAt,
    });
    const claim = triggers.claimDue(trigger.id, 60_000, lastActiveAt)!;
    advance(DAY);
    expect((await helm.getState()).current?.triggerActive).toBe(true);
    const delivery = { sessionId, id: "result", sourceId: `trigger:${trigger.id}`, prompt: "Ready" };
    triggers.settleOccurrence(trigger.id, claim.claimToken, { delivery });
    expect(triggers.get(trigger.id)?.status).toBe("completed");
    expect((await helm.getState()).current?.triggerActive).toBe(true);
    ctx.deferredPromptStore!.complete(delivery.id);
    expect((await helm.getState()).current).toMatchObject({ sessionId, triggerActive: false });
  });

  it("tracks activity and reply time separately when Helm’s turn ends", async () => {
    const { helm, globalBus, store, ctx, advance } = createHarness();
    const conversation = await helm.createConversation();
    const announced: unknown[] = [];
    globalBus.subscribe((event) => { if (event.type === "helm:changed") announced.push(event); });

    // A turn that ended without a reply (aborted, or only the user's own message) is not a reply.
    advance(HOUR);
    ctx.sessionMetaStore.setLastVisibleActivityAt(conversation.sessionId, "2026-09-18T09:05:00.000Z");
    globalBus.emit({ type: "session:idle", sessionId: conversation.sessionId });
    expect((await helm.getConversation(conversation.sessionId))?.lastReplyAt).toBeNull();
    expect(store.get(conversation.sessionId)?.lastActiveAt).toBe("2026-09-18T10:00:00.000Z");

    ctx.sessionMetaStore.setLastVisibleActivityAt(conversation.sessionId, "2026-09-18T09:10:00.000Z");
    globalBus.emit({ type: "session:idle", sessionId: conversation.sessionId, assistantPreview: "Done." });
    expect((await helm.getConversation(conversation.sessionId))?.lastReplyAt).toBe("2026-09-18T09:10:00.000Z");
    expect(announced).toEqual([{ type: "helm:changed", reason: "conversation" }]);

    // An older time never moves it back.
    store.recordReply(conversation.sessionId, "2026-09-18T09:00:00.000Z");
    expect(store.get(conversation.sessionId)?.lastReplyAt).toBe("2026-09-18T09:10:00.000Z");

    // Undoing the turn takes the reply with it.
    ctx.sessionMetaStore.replaceLastVisibleActivityAt(conversation.sessionId, "2026-09-18T09:05:00.000Z");
    globalBus.emit({ type: "session:history-truncated", sessionId: conversation.sessionId });
    expect(store.get(conversation.sessionId)?.lastReplyAt).toBe("2026-09-18T09:05:00.000Z");
    expect(announced).toHaveLength(2);

    const pin = "some-other-session";
    helm.setPin(pin, true);
    const finished = "2026-09-18T09:12:00.000Z";
    ctx.sessionMetaStore.setLastVisibleActivityAt(pin, finished);
    globalBus.emit({ type: "session:idle", sessionId: pin });
    globalBus.emit({ type: "session:idle", sessionId: pin, assistantPreview: "Quiet", quiet: true });
    expect((await helm.getState()).pinnedReplyAt).toEqual({});
    globalBus.emit({ type: "session:idle", sessionId: pin, assistantPreview: "Done." });
    expect(announced.at(-1)).toEqual({ type: "helm:changed", reason: "conversation" });
    expect((await helm.getState()).pinnedReplyAt).toEqual({ [pin]: finished });
    helm.setPin(pin, false);
    helm.setPin(pin, true);
    expect((await helm.getState()).pinnedReplyAt).toEqual({});
    helm.dispose();
    advance(HOUR);
    globalBus.emit({ type: "session:idle", sessionId: conversation.sessionId });
    expect(store.get(conversation.sessionId)?.lastActiveAt).toBe("2026-09-18T10:00:00.000Z");
  });

  it("reads the session's own name and follows renames", async () => {
    const { helm, copilotHome, globalBus } = createHarness();
    const conversation = await helm.createConversation();
    const sessionDir = join(copilotHome, "session-state", conversation.sessionId);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "workspace.yaml"), `id: ${conversation.sessionId}\nname: Morning triage\n`);
    expect((await helm.getState()).current?.title).toBe("Morning triage");
    globalBus.emit({ type: "session:title", sessionId: conversation.sessionId, title: "Tellus follow-ups" });
    expect((await helm.getState()).current?.title).toBe("Tellus follow-ups");
  });

  it("distinguishes a live reply from a hold, stall or pending question", async () => {
    const { helm, busy, sessionManager } = createHarness();
    const { sessionId } = await helm.createConversation();
    busy.add(sessionId);
    const current = async () => (await helm.getState()).current;
    expect(await current()).toMatchObject({ busy: true, replying: false });
    sessionManager.hasRunInFlight.mockReturnValue(true);
    expect(await current()).toMatchObject({ replying: true });
    sessionManager.isSessionStalled.mockReturnValue(true);
    expect(await current()).toMatchObject({ replying: false });
    sessionManager.isSessionStalled.mockReturnValue(false);
    sessionManager.getPendingUserInputCount.mockReturnValue(1);
    expect(await current()).toMatchObject({ replying: false });
  });

  it("refuses to delete a conversation that is in use", async () => {
    const { helm, busy, deleted } = createHarness();
    const conversation = await helm.createConversation();
    busy.add(conversation.sessionId);
    await expect(helm.deleteConversation(conversation.sessionId)).rejects.toMatchObject({ status: 409 });
    busy.clear();
    await helm.deleteConversation(conversation.sessionId);
    expect(deleted).toEqual([conversation.sessionId]);
    await expect(helm.deleteConversation(conversation.sessionId)).rejects.toMatchObject({ status: 404 });
  });
});

describe("Helm session profiles", () => {
  it("makes Helm's chat an ordinary chat with Helm's own role, tools and guidance added", async () => {
    const { helm } = createHarness();
    const profile = helm.getSessionProfile();
    expect(profile.usesPlaybooks).toBe(true);
    expect(profile.configOptions?.()).toMatchObject({
      promptRole: expect.stringContaining("you are Helm"),
      extraGuidance: expect.stringContaining("(claude-opus-5)"),
    });
    const expected = profile.expectedToolNames([
      "task_list", "session_set_context", "session_fork_to_task",
      "session_reset_context", "playbook_select", "verify_complete", "ask_user",
    ]);
    expect(expected).toEqual(expect.arrayContaining([
      "task_list", "session_set_context", "session_fork_to_task", "session_open_task_chat",
      "session_reset_context", "playbook_select", "verify_complete", "ask_user", "bridge_overview", "read_bridge",
    ]));
    const applied = profile.apply({
      sessionId: "abc",
      tools: [
        { name: "task_list" }, { name: "bridge_overview" },
        { name: "session_set_context" },
      ],
      excludedTools: ["report_intent"],
      mcpServers: { github: {} },
      skillDirectories: ["/skills"],
      systemMessage: { mode: "customize", content: "ordinary guidance" },
    }) as Record<string, any>;
    const names = applied.tools.map((tool: { name: string }) => tool.name);
    // Helm's own bridge_overview replaces a same-named one, and the chat keeps every other tool.
    expect(names.filter((name: string) => name === "bridge_overview")).toHaveLength(1);
    expect(names).toEqual(expect.arrayContaining([
      "task_list", "session_set_context", "session_open_task_chat", "helm_brief", "read_bridge",
    ]));
    expect(names).not.toContain("start_session");
    // The size-capped wrappers of Bridge tools are for looks; the chat has the originals.
    expect(names.filter((name: string) => name === "task_list")).toHaveLength(1);
    expect(new Set(names).size).toBe(names.length);
    expect(applied.excludedTools).toEqual(["report_intent"]);
    expect(applied.mcpServers).toEqual({ github: {} });
    expect(applied.skillDirectories).toEqual(["/skills"]);
    expect(applied.availableTools).toBeUndefined();
    expect(applied.systemMessage).toEqual({ mode: "customize", content: "ordinary guidance" });

    // A Thinker look must not inherit session mutations, even from a Helm chat.
    const look = applyHelmSessionProfile({
      tools: [
        { name: "task_list" },
        { name: "session_set_context" },
        { name: "session_fork_to_task" },
        { name: "session_open_task_chat" },
        { name: "session_reset_context" },
        { name: "helm_pins" },
      ],
      excludedTools: [],
    }, { tools: [], workingDirectory: "/work", systemPrompt: "look" }) as Record<string, any>;
    expect(look.tools.map((tool: { name: string }) => tool.name)).toEqual(["task_list"]);
    expect(look.excludedTools).toEqual(expect.arrayContaining([
      "session_set_context", "session_fork_to_task", "session_open_task_chat", "session_reset_context",
    ]));
  });

  it("delivers only a Helm card in conversationContext and omits any static task index", async () => {
    const { helm, store } = createHarness();
    const plain = await helm.createConversation();
    const card = { section: "On you", title: "Lantern permits", details: ["Sign by Friday"], sources: ["bridge://task/festival"] };
    const withCard = await helm.createConversation({ card });
    const profile = helm.getSessionProfile();

    expect(profile.conversationContext?.(plain.sessionId, { afterLoss: false })).toBeUndefined();
    expect(profile.conversationContext?.(plain.sessionId, { afterLoss: true })).toBeUndefined();

    const rendered = profile.conversationContext?.(withCard.sessionId, { afterLoss: false });
    expect(rendered).toContain("<helm_card>");
    expect(rendered).toContain("Lantern permits");
    expect(rendered).not.toContain("<helm_task_index>");

    // A conversation that replied before this process started already got its card unless lost.
    store.recordReply(withCard.sessionId, "2026-09-18T09:01:00.000Z");
    expect(profile.conversationContext?.(withCard.sessionId, { afterLoss: false })).toBeUndefined();
    expect(profile.conversationContext?.(withCard.sessionId, { afterLoss: true })).toBe(rendered);
    helm.dispose();
  });

  it("announces conversation and pin updates when notifyPresentationChanged runs", async () => {
    const { helm, store, globalBus } = createHarness();
    const conversation = await helm.createConversation();
    const events: unknown[] = [];
    globalBus.subscribe((event) => { if (event.type === "helm:changed") events.push(event); });

    store.release(conversation.sessionId);
    helm.notifyPresentationChanged(conversation.sessionId);

    expect(events).toEqual([
      { type: "helm:changed", reason: "conversation" },
      { type: "helm:changed", reason: "pins" },
    ]);
    helm.dispose();
  });

  it("moves conversations pinned to the old Helm folder to the Bridge workspace", async () => {
    const { helm, ctx } = createHarness();
    const legacy = await helm.createConversation();
    helm.recordTurn(legacy.sessionId);
    const elsewhere = await helm.createConversation();
    const workspaceDir = makeTestDir("helm-workspace");
    const pins = new Map<string, string>([
      [legacy.sessionId, join(ctx.runtimePaths!.dataDir, "helm")],
      [elsewhere.sessionId, "/projects/site"],
    ]);
    Object.assign(ctx.runtimePaths!, { workspaceDir });
    Object.assign(ctx, {
      sessionWorkspaceStore: {
        getWorkspace: (sessionId: string) => (pins.has(sessionId) ? { cwd: pins.get(sessionId)!, updatedAt: "" } : undefined),
        setWorkspace: (sessionId: string, cwd: string) => pins.set(sessionId, cwd),
      },
    });
    expect(helm.moveLegacyWorkspaces()).toBe(1);
    expect(pins.get(legacy.sessionId)).toBe(workspaceDir);
    expect(pins.get(elsewhere.sessionId)).toBe("/projects/site");
  });

  it("calls a new chat unused until someone writes in it, but never one that carries a summary over", async () => {
    const { helm, ctx } = createHarness();
    const { sessionId } = await helm.createConversation();
    const unused = async () => (await helm.getState()).open.find((entry) => entry.sessionId === sessionId)?.unused;
    expect(await unused()).toBe(true);
    ctx.sessionManager.getPendingHandoffSummary = () => "What the earlier chat decided";
    expect(await unused()).toBeUndefined();
    ctx.sessionManager.getPendingHandoffSummary = () => undefined;
    helm.recordTurn(sessionId);
    expect(await unused()).toBeUndefined();
    helm.dispose();
  });

  it("serves durable previews for open/pinned Helms and pinned chats and lazily backfills NULL rows", async () => {
    const { helm, ctx, copilotHome, globalBus } = createHarness();
    const openHelm = await helm.createConversation();
    helm.recordTurn(openHelm.sessionId);
    const archivedPinnedHelm = await helm.createConversation();
    helm.recordTurn(archivedPinnedHelm.sessionId);
    await helm.archiveConversation(archivedPinnedHelm.sessionId);
    helm.setPin(archivedPinnedHelm.sessionId, true);

    ctx.taskStore.listTaskLinksBySession = () => new Map([[archivedPinnedHelm.sessionId, [{ id: "garden", status: "active" }]]]);

    const pinnedChat = "pinned-task-chat";
    helm.setPin(pinnedChat, true);
    ctx.sessionMetaStore.setLastReplyPreview(openHelm.sessionId, "Persisted Helm reply");

    for (const [id, reply] of [[archivedPinnedHelm.sessionId, "Archived Helm reply"], [pinnedChat, "## Status\n\nPinned chat reply"]] as const) {
      const dir = join(copilotHome, "session-state", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "events.jsonl"), [
        JSON.stringify({ id: "u1", type: "user.message", data: { content: "Hi" } }),
        JSON.stringify({ id: "a1", type: "assistant.message", data: { content: reply } }),
        JSON.stringify({ id: "t1", type: "assistant.turn_end", data: {} }),
      ].join("\n"));
    }

    const announced: unknown[] = [];
    globalBus.subscribe((event) => { if (event.type === "helm:changed") announced.push(event); });

    const first = await helm.getState();
    expect(first.open.find((entry) => entry.sessionId === openHelm.sessionId)?.preview).toEqual({
      text: "Persisted Helm reply",
      tone: "normal",
    });
    expect(first.pinnedPreviews[pinnedChat]).toBeUndefined();
    expect(first.recent.find((entry) => entry.sessionId === archivedPinnedHelm.sessionId)?.chat?.linkedTaskIds).toEqual(["garden"]);

    await vi.waitFor(async () => {
      const refreshed = await helm.getState();
      expect(refreshed.pinnedPreviews[pinnedChat]).toEqual({ text: "Pinned chat reply", tone: "normal" });
      expect(refreshed.recent.find((entry) => entry.sessionId === archivedPinnedHelm.sessionId)?.preview).toEqual({
        text: "Archived Helm reply",
        tone: "normal",
      });
    });
    expect(announced.length).toBeGreaterThanOrEqual(1);
    helm.dispose();
  });

  it("makes a look an ordinary session with Helm's prompt and tools, no questions and no signed-in browser", () => {
    const onPermissionRequest = () => undefined;
    const tools = [defineBridgeTool("read_session", { description: "Helm's read_session", handler: async () => "ok" })];
    const applied = applyHelmSessionProfile({
      sessionId: "abc",
      model: "gpt-5.6-luna",
      onPermissionRequest,
      onShellAuthenticationRequest: () => undefined,
      pendingInteractionEvents: true,
      tools: [{ name: "read_session" }, { name: "docs_read" }, { name: "task_update" }, { name: "browser_exec" }],
      excludedTools: ["report_intent"],
      mcpServers: { custom: {} },
      skillDirectories: ["/skills"],
      systemMessage: { mode: "customize", content: "coding agent" },
    }, { tools, workingDirectory: "/data/helm/thinker", systemPrompt: "You are Helm's look.", disabledSkills: ["bug-fix"], customAgents: [{ name: "researcher", description: "d", prompt: "p" }] }) as Record<string, any>;
    expect(applied).toMatchObject({ sessionId: "abc", model: "gpt-5.6-luna", mcpServers: { custom: {} }, skillDirectories: ["/skills"] });
    expect(applied.onPermissionRequest).toBe(onPermissionRequest);
    expect(applied.availableTools).toBeUndefined();
    // Helm's read_session replaces the ordinary one; unscoped writes and browser_exec stay out.
    expect(applied.tools.map((tool: { name: string }) => tool.name)).toEqual(["docs_read", "read_session"]);
    expect(applied.tools.at(-1).description).toBe("Helm's read_session");
    expect(applied.excludedTools).toEqual(expect.arrayContaining(["report_intent", "ask_user", "task_update", "browser_exec", "browser_sign_in"]));
    // Nobody is there to answer a question or a password prompt.
    expect(applied.pendingInteractionEvents).toBe(false);
    expect(applied.onShellAuthenticationRequest).toBeUndefined();
    // Looks don't follow playbooks, so those skills stay hidden.
    expect(applied.disabledSkills).toEqual(["bug-fix"]);
    expect(applied.customAgents).toEqual([{ name: "researcher", description: "d", prompt: "p", tools: null }]);
    expect(applied.systemMessage).toEqual({ mode: "replace", content: "You are Helm's look." });
    expect(applied.workingDirectory).toBe("/data/helm/thinker");
    // Without look-specific customAgents, ordinary chat custom agents are stripped from looks.
    const stripped = applyHelmSessionProfile({
      customAgents: [{ name: "coder", description: "d", prompt: "p", tools: ["edit"] }],
      tools: [],
      excludedTools: [],
    }, { tools, workingDirectory: "/data/helm/thinker", systemPrompt: "You are Helm's look." }) as Record<string, any>;
    expect(stripped.customAgents).toBeUndefined();
  });
});
