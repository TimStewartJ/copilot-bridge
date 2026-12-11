import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { taskBasis } from "../attention.js";
import { describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { createSettingsStore, SettingsValidationError } from "../../settings-store.js";
import { HELM_SETTINGS_DEFAULTS } from "../../../shared/helm-settings.js";
import { createHelmRouter } from "../helm-router.js";
import type { AppContext } from "../../app-context.js";
import { createTestBus, makeTestDir, setupTestDb } from "../../__tests__/helpers.js";
import { HELM_POLICY, HelmError, HelmService } from "../helm-service.js";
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
    listModels: vi.fn(async () => [
      { id: "claude-opus-5", billing: { tokenPrices: { inputPrice: 500, outputPrice: 2500, cachePrice: 50, batchSize: 1_000_000 } }, supportedReasoningEfforts: ["low", "high"] },
      { id: "gpt-6-luna", billing: { tokenPrices: { inputPrice: 10, outputPrice: 50, cachePrice: 1, batchSize: 1_000_000 } }, supportedReasoningEfforts: ["none", "low"] },
      { id: "gpt-5.6-luna", billing: { tokenPrices: { inputPrice: 20, outputPrice: 120, cachePrice: 2, batchSize: 1_000_000 } }, supportedReasoningEfforts: ["none", "low"] },
    ]),
    createSession: vi.fn(async (options: { expectedSessionId?: string }) => ({ sessionId: options.expectedSessionId! })),
  };
  const ctx = {
    ...history,
    globalBus,
    sessionManager,
    settingsStore: { getSettings: () => ({ model: "claude-opus-5" }) },
    taskStore: { getTask: () => undefined, listTasks: () => [] },
    eventBusRegistry: { getBus: () => undefined },
    runtimePaths: { dataDir, docsDir: join(dataDir, "docs"), env: {} },
  } as unknown as AppContext;
  const facade: HelmBridgeFacade = {
    listSessions: async () => [],
    markRead: () => undefined,
    listArchiveCandidateIds: async () => new Set(),
    sendMessage: async () => "started",
    createSession: async () => ({ sessionId: "worker" }),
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
  it("keeps settings and static voices available when optional model metadata fails", async () => {
    const { helm, ctx, sessionManager } = createHarness();
    ctx.settingsStore = createSettingsStore(setupTestDb());
    await helm.patchSettings({ model: "claude-opus-5" });
    sessionManager.listModels.mockRejectedValue(new Error("SDK unavailable"));
    const app = express().use(express.json()).use("/api/helm", createHelmRouter(helm));
    const read = await request(app).get("/api/helm/settings").expect(200);
    expect(read.body.settings.model).toBe("claude-opus-5");
    expect(read.body.voices).toContainEqual(expect.objectContaining({ id: "af_heart", name: expect.any(String) }));
    expect(read.body).not.toHaveProperty("models");
    expect(read.body.modelsError).toContain("unavailable");
    const saved = await request(app).patch("/api/helm/settings").send({ ...read.body.settings, patience: 0.7 }).expect(200);
    expect(saved.body.settings.patience).toBe(0.7);
    // The retired model is kept as written, so it needs no model list to check against.
    await request(app).patch("/api/helm/settings").send({ model: "gpt-6-luna" }).expect(200);
    expect((await helm.getSettings()).settings.model).toBe("gpt-6-luna");
    helm.dispose();
  });

  it("round-trips the complete dedicated settings contract without touching unrelated settings", async () => {
    const { helm, ctx, sessionManager } = createHarness();
    const db = setupTestDb();
    ctx.settingsStore = createSettingsStore(db);
    ctx.settingsStore.updateSettings({ model: "claude-opus-5", theme: "dark", helm: { glossary: "existing names" } });
    const app = express().use(express.json()).use("/api/helm", createHelmRouter(helm));
    const state = await request(app).get("/api/helm").expect(200);
    expect(state.body.settingsSchemaVersion).toBe(1);
    expect(sessionManager.listModels).not.toHaveBeenCalled();
    const initial = await request(app).get("/api/helm/settings").expect(200);
    expect(initial.body).toMatchObject({ schemaVersion: 1, settings: { ...HELM_SETTINGS_DEFAULTS, glossary: "existing names" } });
    const desired = {
      model: "claude-opus-5", typedReasoningEffort: "high", spokenReasoningEffort: "low",
      glossary: "Exact names\nTether", voice: "bm_george", speed: 1.4, patience: 0.85,
      bargeIn: false, announce: "all", echoSafe: false, transport: "http",
    };
    const saved = await request(app).patch("/api/helm/settings").send(desired).expect(200);
    expect(saved.body).toMatchObject({ schemaVersion: 1, settings: desired });
    ctx.settingsStore = createSettingsStore(db);
    expect((await request(app).get("/api/helm/settings").expect(200)).body).toEqual(saved.body);
    await request(app).patch("/api/helm/settings").send({ patience: 0 }).expect(200);
    expect((await helm.getSettings()).settings).toEqual({ ...desired, patience: 0 });
    expect(ctx.settingsStore.getSettings()).toMatchObject({ model: "claude-opus-5", theme: "dark" });
    expect(() => ctx.settingsStore.updateSettings({ helm: { speed: 9 } })).toThrow(SettingsValidationError);
    await helm.createConversation();
    expect(sessionManager.createSession).toHaveBeenLastCalledWith(expect.objectContaining({ model: "claude-opus-5", reasoningEffort: "high" }));
    // The retired model and efforts are kept for Tether; nothing reads them.
    expect(ctx.settingsStore.getSettings().modelRoles?.helm).toBeUndefined();
    // The hub sends exactly these fields, empty model included, and reads them back unchanged.
    const hubFixture = {
      model: "", typedReasoningEffort: "high", spokenReasoningEffort: "low",
      glossary: "SELFTEST names", voice: "af_heart", speed: 1.15, patience: 0.7,
      bargeIn: false, announce: "off", echoSafe: true, transport: "http",
    };
    const hubSaved = await request(app).patch("/api/helm/settings").send(hubFixture).expect(200);
    expect(hubSaved.body).toMatchObject({ schemaVersion: 1 });
    expect(hubSaved.body.settings).toEqual(hubFixture);
    expect((await request(app).get("/api/helm/settings").expect(200)).body.settings).toEqual(hubFixture);
    helm.dispose();
  });

  it("rejects invalid flat patches atomically", async () => {
    const { helm, ctx } = createHarness();
    ctx.settingsStore = createSettingsStore(setupTestDb());
    const app = express().use(express.json()).use("/api/helm", createHelmRouter(helm));
    const invalid = [
      [], { settings: {} }, { unknown: true }, { schemaVersion: 1 }, { configured: true },
      { speed: 0.74 }, { speed: 1.41 }, { patience: -0.1 }, { patience: 1.01 },
      { echoSafe: "false" }, { bargeIn: 1 }, { announce: "none" }, { transport: "udp" },
      { voice: "missing_voice" }, { glossary: "x".repeat(2001) },
      { typedReasoningEffort: "" }, { spokenReasoningEffort: null }, { voice: "bm_george", speed: "1" },
    ];
    for (const patch of invalid) {
      const response = await request(app).patch("/api/helm/settings").send(patch).expect(400);
      expect(response.body.error).toBeTruthy();
      expect(ctx.settingsStore.getSettings().helm).toBeUndefined();
    }
    helm.dispose();
  });

  it("creates a profiled Helm conversation and returns to it after starting fresh", async () => {
    const { helm, store, sessionManager, deleted } = createHarness();
    sessionManager.createSession.mockImplementationOnce(async (options: { expectedSessionId?: string }) => {
      // The profile resolver must already recognize the id while the session is being built.
      expect(store.isHelmSession(options.expectedSessionId)).toBe(true);
      return { sessionId: options.expectedSessionId! };
    });
    const conversation = await helm.createConversation();
    // Automatic: the user's default model, at the typed effort clamped to what it supports.
    expect(sessionManager.createSession).toHaveBeenCalledWith({
      expectedSessionId: conversation.sessionId,
      model: "claude-opus-5",
      reasoningEffort: "high",
    });
    expect(conversation).toMatchObject({ turnCount: 0, kept: false, busy: false, handsFree: false, title: null });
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
    const first = await helm.createConversation({ model: "claude-opus-5" });
    expect(sessionManager.createSession).toHaveBeenLastCalledWith({
      expectedSessionId: first.sessionId,
      model: "claude-opus-5",
      reasoningEffort: "high",
    });
    helm.recordTurn(first.sessionId);

    sessionManager.createSession.mockRejectedValueOnce(new Error("Session capacity reached"));
    await expect(helm.createConversation()).rejects.toThrow("Session capacity reached");
    expect(store.list().map((record) => record.sessionId)).toEqual([first.sessionId]);
    expect(store.getCurrent()?.sessionId).toBe(first.sessionId);
  });

  it("opens new conversations beside the others, up to the limit, and closing deletes nothing", async () => {
    const { helm, deleted } = createHarness();
    const first = await helm.createConversation();
    const opened = [first.sessionId];
    for (let index = 1; index < HELM_POLICY.maxOpen; index++) opened.push((await helm.createConversation()).sessionId);
    const state = await helm.getState();
    expect(state.open.map((conversation) => conversation.sessionId)).toEqual(opened);
    expect(state.current?.sessionId).toBe(opened.at(-1));
    expect(state.recent).toEqual([]);
    await expect(helm.createConversation()).rejects.toMatchObject({ status: 409 });

    const closed = await helm.closeConversation(first.sessionId);
    expect(closed.open.map((conversation) => conversation.sessionId)).toEqual(opened.slice(1));
    expect(closed.recent.map((conversation) => conversation.sessionId)).toEqual([first.sessionId]);
    // Resuming reopens it in its old place, and an open one can be resumed at the limit.
    await helm.createConversation();
    await expect(helm.resumeConversation(first.sessionId)).rejects.toMatchObject({ status: 409 });
    await helm.resumeConversation(opened[1]);
    expect(deleted).toEqual([]);
  });

  it("the phone app's reset drops a conversation nobody spoke in and leaves the others open", async () => {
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
    expect(ctx.sessionMetaStore.isArchived(empty.sessionId)).toBe(false);
    expect(store.list().map((record) => record.sessionId)).toEqual([spoken.sessionId]);
  });

  it("opens fresh after a long idle but never while the conversation is in use", async () => {
    const { helm, advance, busy } = createHarness();
    const conversation = await helm.createConversation();
    helm.recordTurn(conversation.sessionId);

    advance(HELM_POLICY.freshAfterMs - HOUR);
    expect((await helm.getState()).current?.sessionId).toBe(conversation.sessionId);

    advance(2 * HOUR);
    busy.add(conversation.sessionId);
    expect((await helm.getState()).current?.sessionId).toBe(conversation.sessionId);
    busy.clear();

    const unbind = helm.bindHandsFree(conversation.sessionId);
    expect((await helm.getState()).current).toMatchObject({ sessionId: conversation.sessionId, handsFree: true });
    unbind();

    const state = await helm.getState();
    expect(state.current).toBeNull();
    expect(state.resumable?.sessionId).toBe(conversation.sessionId);
  });

  it("keeps a quiet Helm open through the last trigger run and its queued result", async () => {
    const { helm, advance, ctx } = createHarness();
    const { sessionId, lastActiveAt } = await helm.createConversation();
    const triggers = ctx.triggerStore!;
    const trigger = triggers.create({
      sessionId, prompt: "Report", when: { kind: "at", at: lastActiveAt },
      action: { kind: "chat", via: "message" }, nextRunAt: lastActiveAt,
    });
    const claim = triggers.claimDue(trigger.id, 60_000, lastActiveAt)!;
    advance(HELM_POLICY.freshAfterMs + HOUR);
    expect((await helm.getState()).current?.triggerActive).toBe(true);
    const delivery = { sessionId, id: "result", sourceId: `trigger:${trigger.id}`, prompt: "Ready" };
    triggers.settleOccurrence(trigger.id, claim.claimToken, { delivery });
    expect(triggers.get(trigger.id)?.status).toBe("completed");
    expect((await helm.getState()).current?.triggerActive).toBe(true);
    ctx.deferredPromptStore!.complete(delivery.id);
    expect((await helm.getState()).current).toBeNull();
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

    globalBus.emit({ type: "session:idle", sessionId: "some-other-session" });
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
    const unbind = helm.bindHandsFree(conversation.sessionId);
    await expect(helm.deleteConversation(conversation.sessionId)).rejects.toMatchObject({ status: 409 });
    unbind();
    busy.add(conversation.sessionId);
    await expect(helm.deleteConversation(conversation.sessionId)).rejects.toMatchObject({ status: 409 });
    busy.clear();
    await helm.deleteConversation(conversation.sessionId);
    expect(deleted).toEqual([conversation.sessionId]);
    await expect(helm.deleteConversation(conversation.sessionId)).rejects.toMatchObject({ status: 404 });
  });
});

describe("HelmService retention", () => {
  it("expires idle conversations but spares kept, open, in-use and waiting ones", async () => {
    const { helm, advance, deleted, busy, store, ctx, persist } = createHarness();
    const old = await helm.createConversation();
    helm.recordTurn(old.sessionId);
    const keeper = await helm.createConversation();
    helm.recordTurn(keeper.sessionId);
    await helm.setKept(keeper.sessionId, true);
    const working = await helm.createConversation();
    helm.recordTurn(working.sessionId);
    busy.add(working.sessionId);
    const trigger = ctx.triggerStore!.create({
      sessionId: old.sessionId, prompt: "Update", when: { kind: "every", seconds: 600 },
      action: { kind: "chat", via: "worker" }, nextRunAt: old.lastActiveAt,
    });
    const awaitingResult = await helm.createConversation();
    helm.recordTurn(awaitingResult.sessionId);
    ctx.deferredPromptStore!.enqueueDelivery({
      sessionId: awaitingResult.sessionId, id: "chat-message:1", sourceId: "chat-message:1", prompt: "Hello",
    });
    for (const entry of [keeper, working, awaitingResult]) await helm.closeConversation(entry.sessionId);
    const stillOpen = await helm.createConversation();
    helm.recordTurn(stillOpen.sessionId);
    const current = await helm.createConversation();
    helm.recordTurn(current.sessionId);

    for (const record of store.list()) persist(record.sessionId);
    advance(HELM_POLICY.retainMs + DAY);
    helm.recordTurn(stillOpen.sessionId);
    helm.recordTurn(current.sessionId);
    expect(await helm.prune()).toBe(0);
    const protectedChat = (await helm.getState()).open.find(row => row.sessionId === old.sessionId);
    expect(protectedChat).toMatchObject({ triggerActive: true, busy: false, replying: false, lastActiveAt: old.lastActiveAt });
    expect(protectedChat?.expiresAt).toBeUndefined();
    expect(ctx.triggerStore!.pause(trigger.id)).toBe(true);
    expect(await helm.prune()).toBe(1);
    expect(deleted).toEqual([]);
    expect(ctx.sessionMetaStore.listArchivedSessionIds()).toEqual([old.sessionId]);
    expect(store.list().map((record) => record.sessionId).sort())
      .toEqual([keeper.sessionId, working.sessionId, awaitingResult.sessionId, stillOpen.sessionId, current.sessionId].sort());
    expect(ctx.triggerStore!.reactivate(trigger.id, old.lastActiveAt)).toBe(false);
    ctx.sessionMetaStore.setArchived(old.sessionId, false);
    expect(ctx.triggerStore!.get(trigger.id)?.status).toBe("cancelled");
    expect(ctx.triggerStore!.reactivate(trigger.id, old.lastActiveAt)).toBe(true);
    expect((await helm.getConversation(keeper.sessionId))?.expiresAt).toBeUndefined();
    expect((await helm.getConversation(working.sessionId))?.expiresAt).toEqual(expect.any(String));
  });

  it("protects uncounted history on reset and retries a blocked or failed archive without losing ownership", async () => {
    const { helm, advance, store, ctx, persist, deleted, copilotHome } = createHarness();
    const { sessionId } = await helm.createConversation();
    // Don't forget a session whose folder exists but whose log isn't available yet.
    mkdirSync(join(copilotHome, "session-state", sessionId), { recursive: true });
    await helm.startFresh();
    await helm.resumeConversation(sessionId);
    persist(sessionId);
    await helm.startFresh();
    advance(HOUR);
    expect(await helm.prune()).toBe(0);
    expect(store.isHelmSession(sessionId)).toBe(true);
    advance(HELM_POLICY.retainMs);
    const events: unknown[] = [];
    ctx.globalBus.subscribe((event) => {
      if (event.type === "session:archived") events.push([event.sessionId, event.archived, store.isHelmSession(sessionId)]);
    });
    const held = vi.spyOn(ctx.voiceJobManager, "hasOpenJobForSession").mockReturnValue(true);
    expect(await helm.prune()).toBe(0);
    held.mockRestore();
    const pruning = helm.prune();
    await helm.setKept(sessionId, true);
    expect(await pruning).toBe(0);
    await helm.setKept(sessionId, false);
    vi.spyOn(ctx.sessionMetaStore, "setArchived").mockImplementationOnce(() => { throw new Error("Write failed"); });
    expect(await helm.prune()).toBe(0);
    expect(store.get(sessionId)).toBeDefined();
    expect(store.isHelmSession(sessionId)).toBe(true);
    expect(ctx.sessionMetaStore.getMeta(sessionId)).toBeUndefined();
    expect(events).toEqual([]);
    expect(await helm.prune()).toBe(1);
    expect(events).toEqual([[sessionId, true, false]]);
    ctx.sessionMetaStore.setArchived(sessionId, false);
    expect(await helm.prune()).toBe(0);
    expect(ctx.sessionMetaStore.getMeta(sessionId)?.lastVisibleActivityAt).toBeTruthy();
    expect(deleted).toEqual([]);
  });

  it("caps how many conversations are retained, oldest first", async () => {
    const { helm, advance, ctx, persist } = createHarness();
    const created: string[] = [];
    for (let index = 0; index < HELM_POLICY.maxConversations + 3; index++) {
      const conversation = await helm.createConversation();
      helm.recordTurn(conversation.sessionId);
      // The newest stays open, and open conversations are never pruned.
      if (index < HELM_POLICY.maxConversations + 2) await helm.closeConversation(conversation.sessionId);
      persist(conversation.sessionId);
      created.push(conversation.sessionId);
      advance(60_000);
    }
    expect(await helm.prune()).toBe(2);
    expect(ctx.sessionMetaStore.listArchivedSessionIds().sort()).toEqual(created.slice(0, 2).sort());
  });

  it("tracks what a conversation dispatched so hands-free can announce it", async () => {
    const { helm } = createHarness();
    const conversation = await helm.createConversation();
    helm.watchSession(conversation.sessionId, "worker-1");
    helm.watchSession(undefined, "worker-2");
    helm.watchSession(conversation.sessionId, conversation.sessionId);
    expect(helm.isWatched(conversation.sessionId, "worker-1")).toBe(true);
    expect(helm.isWatched(conversation.sessionId, "worker-2")).toBe(false);
    expect(helm.isWatched(conversation.sessionId, conversation.sessionId)).toBe(false);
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
    const expected = profile.expectedToolNames(["task_list", "session_start", "playbook_select", "verify_complete", "ask_user"]);
    expect(expected).toEqual(expect.arrayContaining(["task_list", "session_start", "playbook_select", "verify_complete", "bridge_overview", "read_bridge"]));
    expect(expected).not.toContain("ask_user");
    const applied = profile.apply({
      sessionId: "abc",
      tools: [{ name: "task_list" }, { name: "bridge_overview" }],
      excludedTools: ["report_intent"],
      mcpServers: { github: {} },
      skillDirectories: ["/skills"],
      systemMessage: { mode: "customize", content: "ordinary guidance" },
    }) as Record<string, any>;
    const names = applied.tools.map((tool: { name: string }) => tool.name);
    // Helm's own bridge_overview replaces a same-named one, and the chat keeps every other tool.
    expect(names.filter((name: string) => name === "bridge_overview")).toHaveLength(1);
    expect(names).toEqual(expect.arrayContaining(["task_list", "send_to_session", "helm_brief", "read_bridge"]));
    // The size-capped wrappers of Bridge tools are for looks; the chat has the originals.
    expect(names.filter((name: string) => name === "task_list")).toHaveLength(1);
    expect(new Set(names).size).toBe(names.length);
    expect(applied.excludedTools).toEqual(["report_intent", "ask_user"]);
    expect(applied.mcpServers).toEqual({ github: {} });
    expect(applied.skillDirectories).toEqual(["/skills"]);
    expect(applied.availableTools).toBeUndefined();
    expect(applied.systemMessage).toEqual({ mode: "customize", content: "ordinary guidance" });
  });

  it("starts a conversation with the task index built from this Bridge's tasks and Helm's thread lines", async () => {
    const { helm, ctx, store } = createHarness();
    Object.assign(ctx, {
      taskStore: {
        listTasks: () => [
          { id: "t-bridge", title: "Copilot Bridge", status: "active", deferred: false, priority: 0, updatedAt: "2026-09-01T00:00:00.000Z", sessionIds: ["s-bridge"] },
          // Revisit passed and nothing moves it: it needs the user, whatever its thread line says.
          { id: "t-gift", title: "Gift list", status: "active", deferred: false, priority: 0, updatedAt: "2026-08-01T00:00:00.000Z", sessionIds: [], nextAction: "Order the gift", waitingOn: "Sam" },
          { id: "t-trip", title: "Trip plans", status: "active", deferred: false, priority: 0, updatedAt: "2026-09-10T00:00:00.000Z", sessionIds: [], nextAction: "Book the hotel", nextTouchAt: "2026-09-01T12:00:00.000Z" },
        ],
        getTask: () => undefined,
        listMomentumSignals: () => new Map(),
      },
      sessionManager: Object.assign(ctx.sessionManager, { getSessionRunState: () => "idle" }),
      taskGroupStore: { listGroups: () => [] },
      sessionMetaStore: { listMeta: () => ({ "s-bridge": { lastVisibleActivityAt: "2026-09-17T00:00:00.000Z" } }), listArchivedSessionIds: () => [] },
      helmThinker: {
        listMemory: () => [
          // Written from the task as it is now, with whose move it is.
          { kind: "thread", key: "local:t-bridge", text: "Calendar import in review.", status: "active", fromSources: ["mail-server"], owner: "agent", basis: taskBasis({}) },
          // Written before the task's next step was set: the task's live fields stand in for it.
          { kind: "thread", key: "local:t-trip", text: "Agent books it; stay out.", status: "active", fromSources: [], owner: "agent", author: "helm" },
          // The user corrected this one: it stays as they wrote it.
          { kind: "thread", key: "local:t-gift", text: "Waiting on Sam's sizes.", status: "active", fromSources: [], author: "user" },
          { kind: "thread", key: "laptop:t-bridge", text: "A peer Bridge's line.", status: "active", fromSources: [] },
          { kind: "rule", key: null, text: "Not a thread.", status: "active", fromSources: [] },
        ],
        sourceNames: (ids: Iterable<string>) => Object.fromEntries([...ids].map((id) => [id, "Mail"])),
      },
    });
    const conversation = await helm.createConversation();
    const profile = helm.getSessionProfile();
    const index = profile.conversationContext?.(conversation.sessionId, { afterLoss: false });
    expect(index?.split("\n").slice(5, 8)).toEqual([
      "- [Trip plans](bridge://task/t-trip) NEEDS YOU (its revisit date (Tue, Sep 1) has passed) [next step set at an unknown time, unverified]: [Helm's line is out of date] next step: Book the hotel",
      "- [Copilot Bridge](bridge://task/t-bridge): [an agent's] Calendar import in review. [from Mail]",
      "- [Gift list](bridge://task/t-gift): Waiting on Sam's sizes.",
    ]);
    // A conversation that replied before this process started has it, unless lost since.
    store.recordReply(conversation.sessionId, "2026-09-18T09:01:00.000Z");
    expect(profile.conversationContext?.(conversation.sessionId, { afterLoss: false })).toBeUndefined();
    expect(profile.conversationContext?.(conversation.sessionId, { afterLoss: true })).toBe(index);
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

  it("makes a look an ordinary session with Helm's prompt and tools, no questions and no signed-in browser", () => {
    const onPermissionRequest = () => undefined;
    const tools = [defineBridgeTool("read_session", { description: "Helm's read_session", handler: async () => "ok" })];
    const applied = applyHelmSessionProfile({
      sessionId: "abc",
      model: "gpt-5.6-luna",
      onPermissionRequest,
      onShellAuthenticationRequest: () => undefined,
      pendingInteractionEvents: true,
      tools: [{ name: "read_session" }, { name: "task_update" }, { name: "browser_exec" }],
      excludedTools: ["report_intent"],
      mcpServers: { custom: {} },
      skillDirectories: ["/skills"],
      systemMessage: { mode: "customize", content: "coding agent" },
    }, { tools, workingDirectory: "/data/helm/thinker", systemPrompt: "You are Helm's look.", disabledSkills: ["bug-fix"], customAgents: [{ name: "researcher", description: "d", prompt: "p" }] }) as Record<string, any>;
    expect(applied).toMatchObject({ sessionId: "abc", model: "gpt-5.6-luna", mcpServers: { custom: {} }, skillDirectories: ["/skills"] });
    expect(applied.onPermissionRequest).toBe(onPermissionRequest);
    expect(applied.availableTools).toBeUndefined();
    // Helm's own read_session replaces the ordinary one; the signed-in browser is left out.
    expect(applied.tools.map((tool: { name: string }) => tool.name)).toEqual(["task_update", "read_session"]);
    expect(applied.tools.at(-1).description).toBe("Helm's read_session");
    expect(applied.excludedTools).toEqual(expect.arrayContaining(["report_intent", "ask_user", "browser_exec", "browser_sign_in"]));
    // Nobody is there to answer a question or a password prompt.
    expect(applied.pendingInteractionEvents).toBe(false);
    expect(applied.onShellAuthenticationRequest).toBeUndefined();
    // Looks don't follow playbooks, so those skills stay hidden.
    expect(applied.disabledSkills).toEqual(["bug-fix"]);
    expect(applied.customAgents).toEqual([{ name: "researcher", description: "d", prompt: "p", tools: null }]);
    expect(applied.systemMessage).toEqual({ mode: "replace", content: "You are Helm's look." });
    expect(applied.workingDirectory).toBe("/data/helm/thinker");
  });
});
