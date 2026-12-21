// Helm: open conversations side by side (one current for the phone app), on Helm-profile sessions.
import { createListedSessionId } from "../unlisted-sessions.js";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AppContext } from "../app-context.js";
import {
  HELM_SETTINGS_DEFAULTS,
  isHelmLegacySettingKey,
  validateHelmSettingsPatch,
  type HelmLegacySettings,
  type HelmSettingsResponse,
  type UnifiedHelmSettings,
} from "../../shared/helm-settings.js";
import { KOKORO_VOICES } from "../voice/voice-catalog.js";
import type { BridgeToolDefinition } from "../agent-tools-mcp/server.js";
import type { SessionConfigProfile } from "../session-manager.js";
import { parseWorkspaceYamlSessionName } from "../session-workspace-yaml.js";
import { ensureNeutralWorkspaceDir } from "../neutral-workspace.js";
import { pathsEqual } from "../path-utils.js";
import { mapWithConcurrency } from "../map-with-concurrency.js";
import { extractLastReplyFromEvents } from "../event-transform.js";
import { readSessionEventsTail } from "../session-disk-reader.js";
import type { HelmCard } from "../../shared/helm-card.js";
import type { HelmPanePreview } from "../../shared/helm-preview.js";
import { buildHelmPanePreview, formatReplyPreview } from "./helm-preview.js";
import { buildHelmChatGuidance, HELM_CHAT_ROLE, renderHelmCard } from "./helm-prompt.js";
import { applyHelmChatProfile, HELM_CHAT_EXCLUDED_TOOLS } from "./helm-session-profile.js";
import { resolveSessionCreationOptions } from "../session-creation-options.js";
import { createHelmOpenTaskChatTool } from "../tools/session-tools.js";
import type { HelmConversationRecord, HelmStore } from "./helm-store.js";
import {
  createHelmToolDefinitions,
  HELM_TOOL_NAMES,
  type HelmBridgeFacade,
  type HelmToolRuntime,
} from "./helm-tools.js";

export interface HelmConversationView {
  sessionId: string;
  card?: HelmCard;
  title: string | null;
  createdAt: string;
  lastActiveAt: string;
  turnCount: number;
  busy: boolean;
  /** This chat owns a scheduled or running trigger, or its delivery is in progress. */
  triggerActive?: boolean;
  /** A turn is working, rather than waiting for input or holding the session open. */
  replying: boolean;
  handsFree: boolean;
  /** Visible activity time of Helm's latest reply, for read state; null before any. */
  lastReplyAt: string | null;
  /** Shown side by side in Helm on the web. */
  open: boolean;
  /** Stopped to ask the user something. */
  waiting: boolean;
  /** Compact Multi-view preview, computed from live state and persisted reply history. */
  preview?: HelmPanePreview;
}

export interface HelmStateView {
  /** The gateway uses persistent Helm voice settings when startup overrides are omitted. */
  settingsSchemaVersion: 1;
  /** The phone app's conversation; the web shows `open` instead. */
  current: HelmConversationView | null;
  /** Conversations open side by side, oldest first. */
  open: HelmConversationView[];
  /** Completed replies from ordinary pinned chats since this server started. */
  pinnedReplyAt: Record<string, string>;
  /** Compact Multi-view previews for non-Helm pinned chats, keyed by session id. */
  pinnedPreviews: Record<string, HelmPanePreview>;
  /** The conversation to offer when Helm opened fresh: the most recent one with history. */
  resumable: HelmConversationView | null;
  /** All archived Helm conversations, most recently active first. */
  recent: HelmConversationView[];
}

export class HelmError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export interface HelmServiceOptions {
  ctx: AppContext;
  store: HelmStore;
  facade: HelmBridgeFacade;
  /** Deletes a session and every Bridge-owned row that belongs to it. */
  deleteSession(sessionId: string): Promise<void>;
  now?: () => number;
}

export class HelmService implements HelmToolRuntime {
  private readonly ctx: AppContext;
  private readonly store: HelmStore;
  private readonly facade: HelmBridgeFacade;
  private readonly deleteSession: (sessionId: string) => Promise<void>;
  private readonly now: () => number;
  private tools?: BridgeToolDefinition[];
  private profile?: SessionConfigProfile;
  /** Conversations hands-free is speaking for, with how many connections. */
  private readonly handsFree = new Map<string, number>();
  private readonly watched = new Map<string, Set<string>>();
  /** Session names, fed by title events; null means the session is known to be unnamed. */
  private readonly titles = new Map<string, string | null>();
  private readonly pinnedReplyAt = new Map<string, string>();
  private readonly pinnedBusy = new Set<string>();
  private readonly backfillQueued = new Set<string>();
  private readonly backfillAttempted = new Set<string>();
  private readonly truncationGen = new Map<string, number>();
  private readonly backfillQueue: string[] = [];
  private activeBackfills = 0;
  private disposed = false;
  private readonly unsubscribeBus: () => void;

  constructor(options: HelmServiceOptions) {
    this.ctx = options.ctx;
    this.store = options.store;
    this.facade = options.facade;
    this.deleteSession = options.deleteSession;
    this.now = options.now ?? Date.now;
    this.unsubscribeBus = this.ctx.globalBus.subscribe((event) => {
      if ((this.pinnedReplyAt.size || this.pinnedBusy.size)
        && (event.type === "session:archived" || (event.type === "helm:changed" && event.reason === "pins"))) {
        const pins = new Set(this.listPins());
        for (const id of this.pinnedReplyAt.keys()) if (!pins.has(id)) this.pinnedReplyAt.delete(id);
        for (const id of this.pinnedBusy) if (!pins.has(id)) this.pinnedBusy.delete(id);
      }
      if (!event.sessionId) return;
      const isHelm = this.store.isHelmSession(event.sessionId);
      const isPinned = !isHelm && this.listPins().includes(event.sessionId);
      if (event.type === "session:idle") {
        if (isHelm) this.store.touch(event.sessionId, new Date(this.now()).toISOString());
        if (!isHelm && !isPinned) return;
        const wasPinnedBusy = isPinned && this.pinnedBusy.delete(event.sessionId);
        if (event.quiet) {
          if (wasPinnedBusy) this.announce();
          return;
        }
        const hasNotice = !!this.ctx.sessionMetaStore.getTerminalOverlay(event.sessionId)?.notice;
        if (!event.assistantPreview && !event.hasReply) {
          if (wasPinnedBusy || hasNotice) this.announce();
          return;
        }
        // Only a reply counts, timed like the chat's read state so viewing the chat clears it.
        const repliedAt = this.ctx.sessionMetaStore.getMeta(event.sessionId)?.lastVisibleActivityAt;
        if (isHelm) {
          if (repliedAt) this.store.recordReply(event.sessionId, repliedAt);
          this.announce();
        } else {
          if (repliedAt && repliedAt > (this.pinnedReplyAt.get(event.sessionId) ?? "")) {
            this.pinnedReplyAt.set(event.sessionId, repliedAt);
          }
          this.announce();
        }
      } else if (event.type === "session:busy" || event.type === "session:stalled") {
        if (isPinned) {
          this.pinnedBusy.add(event.sessionId);
          this.announce();
        }
      } else if (event.type === "session:user-input") {
        if (isHelm || isPinned) this.announce();
      } else if (event.type === "session:history-truncated") {
        this.truncationGen.set(event.sessionId, (this.truncationGen.get(event.sessionId) ?? 0) + 1);
        this.backfillAttempted.delete(event.sessionId);
        if (isHelm) {
          const latest = this.ctx.sessionMetaStore.getMeta(event.sessionId)?.lastVisibleActivityAt;
          this.store.clampReply(event.sessionId, latest);
          this.announce();
        } else if (isPinned) {
          this.pinnedReplyAt.delete(event.sessionId);
          this.announce();
        }
      } else if (isHelm && event.type === "session:title" && typeof event.title === "string") {
        this.titles.set(event.sessionId, event.title.trim() || null);
      }
    });
  }

  /** Legacy Helm history and the ordinary archive used independent flags. */
  reconcileArchives(): void {
    for (const sessionId of this.store.legacyArchiveIds()) {
      this.ctx.sessionMetaStore.setArchived(sessionId, true);
    }
  }

  /** Old chats pinned to data/helm may sit in the checkout and load its repo rules; move them. */
  moveLegacyWorkspaces(): number {
    const dataDir = this.ctx.runtimePaths?.dataDir;
    const workspace = this.ctx.runtimePaths ? ensureNeutralWorkspaceDir(this.ctx.runtimePaths) : undefined;
    if (!dataDir || !workspace) return 0;
    const legacy = join(dataDir, "helm");
    let moved = 0;
    for (const record of this.store.list()) {
      const pinned = this.ctx.sessionWorkspaceStore.getWorkspace(record.sessionId)?.cwd;
      if (pinned && pathsEqual(pinned, legacy)) {
        this.ctx.sessionWorkspaceStore.setWorkspace(record.sessionId, workspace);
        moved++;
      }
    }
    if (moved > 0) console.log(`[helm] Moved ${moved} conversation${moved === 1 ? "" : "s"} to the Bridge workspace`);
    return moved;
  }

  dispose(): void {
    this.disposed = true;
    this.backfillQueue.length = 0;
    this.backfillQueued.clear();
    this.unsubscribeBus();
  }

  private announce(reason: "conversation" | "pins" = "conversation"): void {
    this.ctx.globalBus.emit({ type: "helm:changed", reason });
  }

  /** Refreshes Helm panes and pins after a session promotes out of Helm or replaces a slot. */
  notifyPresentationChanged(sessionId?: string): void {
    if (sessionId && !this.store.isHelmSession(sessionId)) {
      this.forgetConversation(sessionId);
      if (this.listPins().includes(sessionId) && this.ctx.sessionManager.getSessionRunState(sessionId) !== "idle") {
        this.pinnedBusy.add(sessionId);
      }
    }
    this.announce("conversation");
    this.announce("pins");
  }

  listPins(): string[] {
    return this.store.listPins();
  }

  setPin(sessionId: string, pinned: boolean): void {
    const result = this.store.setPin(sessionId, pinned ? "pinned" : "unpinned");
    if (pinned && result === "deleted") throw new HelmError("Chat was deleted. Refresh the list.", 404);
    if (pinned && !this.store.isHelmSession(sessionId) && this.ctx.sessionManager.getSessionRunState(sessionId) !== "idle") {
      this.pinnedBusy.add(sessionId);
    }
    if (result === "changed") this.announce("pins");
  }

  markPinDeleted(sessionId: string): void {
    if (this.store.setPin(sessionId, "deleted") === "changed") this.announce("pins");
  }

  importPins(sessionIds: readonly string[]): void {
    if (this.store.importPins(sessionIds)) this.announce("pins");
  }

  isHelmSession(sessionId: string | undefined | null): boolean {
    return this.store.isHelmSession(sessionId);
  }

  async getSettings(): Promise<HelmSettingsResponse> {
    const [models, modelsError] = await this.listHelmModels();
    const { legacy, ...stored } = this.ctx.settingsStore.getSettings().helm ?? {};
    return {
      schemaVersion: 1,
      settings: { ...HELM_SETTINGS_DEFAULTS, ...stored, ...legacy },
      voices: KOKORO_VOICES.map(({ id, name }) => ({ id, name })),
      ...(models ? { models } : { modelsError }),
    };
  }

  /** Retired model/effort keys are kept and echoed only so the phone app's write check passes. */
  async patchSettings(input: unknown): Promise<HelmSettingsResponse> {
    let patch: Partial<UnifiedHelmSettings>;
    try {
      patch = validateHelmSettingsPatch(input);
    } catch (error) {
      throw new HelmError(error instanceof Error ? error.message : String(error), 400);
    }
    if (patch.voice !== undefined && !KOKORO_VOICES.some(({ id }) => id === patch.voice)) throw new HelmError("Unknown Helm voice", 400);
    const stored = this.ctx.settingsStore.getSettings().helm;
    const legacy: HelmLegacySettings = { ...stored?.legacy };
    const current: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(patch)) {
      if (isHelmLegacySettingKey(key)) Object.assign(legacy, { [key]: value });
      else current[key] = value;
    }
    this.ctx.settingsStore.updateSettings({
      helm: { ...stored, ...current, ...(Object.keys(legacy).length ? { legacy } : {}) },
    });
    return this.getSettings();
  }

  private async listHelmModels(): Promise<[{ id: string; name: string }[] | undefined, string | undefined]> {
    try {
      const models = await this.ctx.sessionManager.listModels();
      return [models.filter((model) => !model.policy || model.policy.state === "enabled").map(({ id, name }) => ({ id, name: name || id })), undefined];
    } catch {
      return [undefined, "Model choices are temporarily unavailable. Try again later."];
    }
  }

  /** Helm's own tools; the chat already has the Bridge's ordinary tools. */
  private getTools(): BridgeToolDefinition[] {
    const own = new Set<string>(HELM_TOOL_NAMES);
    this.tools ??= [
      ...createHelmToolDefinitions(this.ctx, this.facade, this).filter((tool) => own.has(tool.name)),
      createHelmOpenTaskChatTool(this.ctx),
    ];
    return this.tools;
  }

  getSessionProfile(): SessionConfigProfile {
    if (!this.profile) {
      const tools = this.getTools();
      const excluded = new Set<string>(HELM_CHAT_EXCLUDED_TOOLS);
      this.profile = {
        usesPlaybooks: true,
        expectedToolNames: (bridgeToolNames) => [...new Set([...bridgeToolNames, ...tools.map((tool) => tool.name)])].filter((name) => !excluded.has(name)),
        configOptions: () => {
          const settings = this.ctx.settingsStore.getSettings();
          return {
            promptRole: HELM_CHAT_ROLE,
            includeHelmMcpServers: true,
            extraGuidance: buildHelmChatGuidance({
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              ...(settings.model ? { defaultWorkModel: settings.model } : {}),
              ...(settings.helm?.glossary ? { glossary: settings.helm.glossary } : {}),
            }),
          };
        },
        apply: (config) => applyHelmChatProfile(config, { tools }),
        conversationContext: (sessionId, { afterLoss }) => {
          // A conversation that replied before this process started already got its card.
          const record = this.store.get(sessionId);
          if (!afterLoss && record?.lastReplyAt) return undefined;
          return record?.card ? renderHelmCard(record.card) : undefined;
        },
      };
    }
    return this.profile;
  }

  /** Keeps a hands-free conversation from being deleted; returns an unbind function. */
  bindHandsFree(helmSessionId: string): () => void {
    this.handsFree.set(helmSessionId, (this.handsFree.get(helmSessionId) ?? 0) + 1);
    this.announce();
    let bound = true;
    return () => {
      if (!bound) return;
      bound = false;
      const count = (this.handsFree.get(helmSessionId) ?? 1) - 1;
      if (count > 0) this.handsFree.set(helmSessionId, count);
      else this.handsFree.delete(helmSessionId);
      this.announce();
    };
  }

  watchSession(helmSessionId: string | undefined, sessionId: string): void {
    if (!helmSessionId || helmSessionId === sessionId) return;
    let sessions = this.watched.get(helmSessionId);
    if (!sessions) {
      sessions = new Set();
      this.watched.set(helmSessionId, sessions);
    }
    sessions.add(sessionId);
  }

  isWatched(helmSessionId: string, sessionId: string): boolean {
    return this.watched.get(helmSessionId)?.has(sessionId) === true;
  }

  /** Helm conversations that pass `include`, newest first, with the title Helm shows. */
  async listConversationTitles(
    include: (sessionId: string) => boolean = () => true,
  ): Promise<Array<{ sessionId: string; title: string | null; lastActiveAt: string }>> {
    const records = this.store.list().filter((record) => include(record.sessionId));
    return mapWithConcurrency(records, 8, async (record) => ({
      sessionId: record.sessionId,
      title: await this.resolveTitle(record.sessionId, !record.isOpen) ?? record.card?.title.slice(0, 160) ?? null,
      lastActiveAt: record.lastActiveAt,
    }));
  }

  /** The session's own name, read once and then kept current by title events. */
  private async resolveTitle(sessionId: string, archived: boolean): Promise<string | null> {
    const cached = this.titles.get(sessionId);
    if (cached !== undefined) return cached;
    let title: string | null = null;
    try {
      const copilotHome = this.ctx.copilotHome ?? join(homedir(), ".copilot");
      const content = await readFile(join(copilotHome, "session-state", sessionId, "workspace.yaml"), "utf8");
      title = parseWorkspaceYamlSessionName(content)?.trim() || null;
    } catch {
      title = null;
    }
    // A title event may have landed while the file was being read; it is newer.
    if (!this.titles.has(sessionId) && (title || archived)) this.titles.set(sessionId, title);
    return this.titles.get(sessionId) ?? title;
  }

  private isPreviewVisible(sessionId: string): boolean {
    return this.store.get(sessionId)?.isOpen === true || this.listPins().includes(sessionId);
  }

  private schedulePreviewBackfill(sessionId: string): void {
    if (this.disposed || this.backfillQueued.has(sessionId) || this.backfillAttempted.has(sessionId)) return;
    if (this.ctx.sessionManager.getSessionRunState(sessionId) !== "idle") return;
    if (this.ctx.sessionManager.getPendingUserInputCount(sessionId) > 0) return;
    if (this.ctx.sessionMetaStore.getMeta(sessionId)?.lastReplyPreview !== undefined) return;
    this.backfillQueued.add(sessionId);
    this.backfillQueue.push(sessionId);
    setImmediate(() => this.drainPreviewBackfill());
  }

  private drainPreviewBackfill(): void {
    while (!this.disposed && this.activeBackfills < 2 && this.backfillQueue.length > 0) {
      const sessionId = this.backfillQueue.shift()!;
      this.activeBackfills += 1;
      void this.backfillSessionPreview(sessionId).finally(() => {
        this.activeBackfills -= 1;
        this.backfillQueued.delete(sessionId);
        if (!this.disposed) this.drainPreviewBackfill();
      });
    }
  }

  private async backfillSessionPreview(sessionId: string): Promise<void> {
    const gen = this.truncationGen.get(sessionId) ?? 0;
    const eventsPath = join(
      this.ctx.copilotHome ?? join(homedir(), ".copilot"),
      "session-state",
      sessionId,
      "events.jsonl",
    );
    let reply: string | undefined;
    let conclusive = false;
    try {
      const tail = await readSessionEventsTail(eventsPath, {
        hasEnough: (events) => extractLastReplyFromEvents(events, { complete: false }) !== undefined,
      });
      reply = extractLastReplyFromEvents(tail.events, { complete: tail.complete });
      conclusive = tail.complete || reply !== undefined;
    } catch {
      // Missing or unreadable transcript does not prove empty history (e.g. preview snapshots).
      this.backfillAttempted.add(sessionId);
      return;
    }
    if (this.disposed || !this.isPreviewVisible(sessionId)) return;
    if ((this.truncationGen.get(sessionId) ?? 0) !== gen) return;
    if (this.ctx.sessionManager.getSessionRunState(sessionId) !== "idle") return;
    this.backfillAttempted.add(sessionId);
    if (!conclusive) return;
    const formatted = reply ? formatReplyPreview(reply) : "";
    if (this.ctx.sessionMetaStore.setLastReplyPreviewIfNull(sessionId, formatted)) {
      this.announce();
    }
  }

  private async view(record: HelmConversationRecord, pinnedIds?: ReadonlySet<string>): Promise<HelmConversationView> {
    const triggerActive = record.isOpen && !!this.ctx.triggerStore?.hasScheduledWork(record.sessionId);
    const title = await this.resolveTitle(record.sessionId, !record.isOpen) ?? record.card?.title.slice(0, 160) ?? null;
    const visible = record.isOpen || (pinnedIds?.has(record.sessionId) ?? false);
    const preview = visible
      ? buildHelmPanePreview(this.ctx, record.sessionId, {
        isHelm: true,
        turnCount: record.turnCount,
        cardSection: record.card?.section,
        title,
      })
      : undefined;
    if (visible && preview === undefined && record.turnCount > 0) {
      this.schedulePreviewBackfill(record.sessionId);
    }
    return {
      sessionId: record.sessionId,
      title,
      ...(record.isOpen && record.card ? { card: record.card } : {}),
      createdAt: record.createdAt,
      lastActiveAt: record.lastActiveAt,
      turnCount: record.turnCount,
      busy: this.ctx.sessionManager.isSessionBusy(record.sessionId),
      triggerActive,
      replying: this.ctx.sessionManager.hasRunInFlight(record.sessionId) && !this.ctx.sessionManager.isSessionStalled(record.sessionId)
        && this.ctx.sessionManager.getPendingUserInputCount(record.sessionId) === 0,
      handsFree: this.handsFree.has(record.sessionId),
      lastReplyAt: record.lastReplyAt,
      open: record.isOpen,
      waiting: this.ctx.sessionManager.getPendingUserInputCount(record.sessionId) > 0,
      ...(preview ? { preview } : {}),
    };
  }

  async getState(): Promise<HelmStateView> {
    const records = this.store.list();
    const pinnedIds = new Set(this.listPins());
    const current = records.find((record) => record.isCurrent);
    const others = records.filter((record) => record !== current);
    const resumable = current ? undefined : others.find((record) => record.turnCount > 0);
    const open = this.store.listOpen();
    const pinnedPreviews: Record<string, HelmPanePreview> = {};
    for (const id of pinnedIds) {
      if (this.store.isHelmSession(id)) continue;
      const preview = buildHelmPanePreview(this.ctx, id, { isHelm: false });
      if (preview) pinnedPreviews[id] = preview;
      else this.schedulePreviewBackfill(id);
    }
    return {
      settingsSchemaVersion: 1,
      current: current ? await this.view(current, pinnedIds) : null,
      open: await mapWithConcurrency(open, 8, (record) => this.view(record, pinnedIds)),
      pinnedReplyAt: Object.fromEntries(this.pinnedReplyAt),
      pinnedPreviews,
      resumable: resumable ? await this.view(resumable, pinnedIds) : null,
      recent: await mapWithConcurrency(others.filter((record) => !record.isOpen), 8, (record) => this.view(record, pinnedIds)),
    };
  }

  async getConversation(sessionId: string): Promise<HelmConversationView | undefined> {
    const record = this.store.get(sessionId);
    return record ? this.view(record) : undefined;
  }

  /** Turns the user has taken in a conversation; zero means it is still fresh. */
  getTurnCount(sessionId: string): number {
    return this.store.get(sessionId)?.turnCount ?? 0;
  }

  /** Opens a new conversation beside the others and makes it current. */
  async createConversation(options: { model?: string; card?: HelmCard } = {}): Promise<HelmConversationView> {
    const creation = await resolveSessionCreationOptions(this.ctx, { model: options.model });
    if (creation.error) throw new HelmError(creation.error, creation.status ?? 400);
    const previous = this.store.getCurrent();
    const sessionId = createListedSessionId();
    // Registered first so the session gets the Helm profile from its first config.
    this.store.create(sessionId, new Date(this.now()).toISOString(), options.card);
    try {
      await this.ctx.sessionManager.createSession({ ...creation.options, expectedSessionId: sessionId });
    } catch (error) {
      const failed = this.store.get(sessionId);
      this.store.remove(sessionId);
      // Only undo this create's own claim; a newer create or reset may have moved it on since.
      if (failed?.isCurrent && previous && this.store.get(previous.sessionId)?.isOpen) this.store.setCurrent(previous.sessionId);
      throw error;
    }
    this.announce();
    return this.view(this.store.get(sessionId)!);
  }

  /** Archive only the phone's current conversation; leave other panes alone. */
  async startFresh(): Promise<HelmStateView> {
    const current = this.store.getCurrent();
    return current ? this.archiveConversation(current.sessionId) : this.getState();
  }

  async resumeConversation(sessionId: string): Promise<HelmConversationView> {
    const record = this.store.get(sessionId);
    if (!record) throw new HelmError("Helm conversation not found", 404);
    if (!record.isOpen || this.ctx.sessionMetaStore.isArchived(sessionId)) {
      this.ctx.sessionMetaStore.setArchived(sessionId, false);
      this.ctx.globalBus.emit({ type: "session:archived", sessionId, archived: false });
    } else {
      this.store.setCurrent(sessionId);
    }
    this.store.touch(sessionId, new Date(this.now()).toISOString());
    this.announce();
    return this.view(this.store.get(sessionId)!);
  }

  private archive(sessionId: string): void {
    this.ctx.sessionMetaStore.setArchived(sessionId, true);
    this.ctx.globalBus.emit({ type: "session:archived", sessionId, archived: true });
    this.ctx.triggerService?.emitChatSummary(sessionId);
  }

  async archiveConversation(sessionId: string): Promise<HelmStateView> {
    if (!this.store.get(sessionId)) throw new HelmError("Helm conversation not found", 404);
    this.archive(sessionId);
    return this.getState();
  }

  recordTurn(sessionId: string): void {
    if (this.store.isHelmSession(sessionId)) this.store.recordTurn(sessionId, new Date(this.now()).toISOString());
  }

  async deleteConversation(sessionId: string): Promise<void> {
    if (!this.store.get(sessionId)) throw new HelmError("Helm conversation not found", 404);
    if (this.handsFree.has(sessionId)) throw new HelmError("Leave hands-free before deleting this conversation", 409);
    if (this.ctx.sessionManager.isSessionBusy(sessionId)) throw new HelmError("Helm is still replying in this conversation", 409);
    this.archive(sessionId);
    try {
      await this.deleteSession(sessionId);
    } finally {
      // Removed even if the backend delete failed; a dangling row would revive a dead conversation.
      this.store.remove(sessionId);
      this.forgetConversation(sessionId);
      this.announce();
    }
  }

  private forgetConversation(sessionId: string): void {
    this.watched.delete(sessionId);
    this.titles.delete(sessionId);
    this.backfillAttempted.delete(sessionId);
    this.pinnedBusy.delete(sessionId);
  }
}
