// Helm: open conversations side by side (one current for the phone app), on Helm-profile sessions.
import { createListedSessionId } from "../unlisted-sessions.js";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AppContext } from "../app-context.js";
import type { BridgeToolDefinition } from "../agent-tools-mcp/server.js";
import type { SessionConfigProfile } from "../session-manager.js";
import { parseWorkspaceYamlSessionName } from "../session-workspace-yaml.js";
import { ensureNeutralWorkspaceDir } from "../neutral-workspace.js";
import { pathsEqual } from "../path-utils.js";
import { getSessionStatus } from "../session-view.js";
import { mapWithConcurrency } from "../map-with-concurrency.js";
import { extractLastReplyFromEvents } from "../event-transform.js";
import { readSessionEventsTail } from "../session-disk-reader.js";
import type { HelmCard } from "../../shared/helm-card.js";
import type { HelmPanePreview } from "../../shared/helm-preview.js";
import { buildHelmPanePreview, formatReplyPreview } from "./helm-preview.js";
import { buildHelmChatGuidance, HELM_CHAT_ROLE, renderHelmCard } from "./helm-prompt.js";
import { applyHelmChatProfile } from "./helm-session-profile.js";
import { resolveSessionCreationOptions } from "../session-creation-options.js";
import { createHelmOpenTaskChatTool } from "../tools/session-tools.js";
import type { HelmConversationRecord, HelmStore } from "./helm-store.js";
import { holdsNothing } from "../unused-chat.js";
import {
  createHelmToolDefinitions,
  HELM_TOOL_NAMES,
  type HelmBridgeFacade,
} from "./helm-tools.js";

export interface HelmConversationView {
  sessionId: string;
  card?: HelmCard;
  title: string | null;
  createdAt: string;
  lastActiveAt: string;
  turnCount: number;
  /** Nobody has written here and it holds nothing, so it can be deleted without asking. */
  unused?: true;
  busy: boolean;
  /** This chat owns a scheduled or running trigger, or its delivery is in progress. */
  triggerActive?: boolean;
  /** A turn is working, rather than waiting for input or holding the session open. */
  replying: boolean;
  /** Visible activity time of Helm's latest reply, for read state; null before any. */
  lastReplyAt: string | null;
  /** Not archived. */
  open: boolean;
  /** Stopped to ask the user something. */
  waiting: boolean;
  /** Compact Multi-view preview, computed from live state and persisted reply history. */
  preview?: HelmPanePreview;
  /** What a chat list row says about any chat, for one that is open or pinned. */
  chat?: HelmChatFacts;
}

export type HelmChatFacts = Pick<ReturnType<typeof getSessionStatus>, "runState" | "backgroundAgents"> & {
  hasPlan: boolean;
  eventLogSizeBytes: number;
  linkedTaskIds: string[];
};

export interface HelmStateView {
  /** The phone app's conversation; the web shows `open` instead. */
  current: HelmConversationView | null;
  /** Conversations that are not archived, oldest first. */
  open: HelmConversationView[];
  /** Completed replies from ordinary pinned chats since this server started. */
  pinnedReplyAt: Record<string, string>;
  /** Compact Multi-view previews for non-Helm pinned chats, keyed by session id. */
  pinnedPreviews: Record<string, HelmPanePreview>;
  /** When each hidden Multiview chat returns; a past time means back but not opened yet. */
  hidden: Record<string, string>;
  /** The user's Multiview arrangement; empty means the order of the pins. */
  order: string[];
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

const HIDE_MAX_MS = 366 * 24 * 60 * 60 * 1000;

export interface HelmServiceOptions {
  ctx: AppContext;
  store: HelmStore;
  facade: HelmBridgeFacade;
  /** Deletes a session and every Bridge-owned row that belongs to it. */
  deleteSession(sessionId: string): Promise<void>;
  now?: () => number;
}

export class HelmService {
  private readonly ctx: AppContext;
  private readonly store: HelmStore;
  private readonly facade: HelmBridgeFacade;
  private readonly deleteSession: (sessionId: string) => Promise<void>;
  private readonly now: () => number;
  private tools?: BridgeToolDefinition[];
  private profile?: SessionConfigProfile;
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

  listArchivedPins(): string[] {
    return this.store.listArchivedPins();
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

  listHidden(): Record<string, string> {
    return this.store.listHidden();
  }

  /** Takes a chat out of Multiview until a time, on every device; null brings it back. */
  setHidden(sessionId: string, until: Date | null): Record<string, string> {
    const wait = until ? until.getTime() - this.now() : 0;
    if (until && !(wait > 0 && wait <= HIDE_MAX_MS)) throw new HelmError("Choose a time within the next year.", 400);
    if (!this.store.setHidden(sessionId, until?.toISOString() ?? null)) {
      throw new HelmError("This chat is no longer in Multiview.", 404);
    }
    this.announce();
    return this.listHidden();
  }

  clearReturned(sessionId: string, until: string): Record<string, string> {
    if (this.store.clearReturned(sessionId, until)) this.announce();
    return this.listHidden();
  }

  /** Trades two chats' places in Multiview on every device. */
  swapOrder(a: string, b: string): string[] {
    if (!this.store.swapOrder(a, b)) throw new HelmError("This chat is no longer in Multiview.", 404);
    this.announce();
    return this.store.listOrder();
  }

  clearOrder(): string[] {
    this.store.clearOrder();
    this.announce();
    return [];
  }

  isHelmSession(sessionId: string | undefined | null): boolean {
    return this.store.isHelmSession(sessionId);
  }

  /** Helm's own tools; the chat already has the Bridge's ordinary tools. */
  private getTools(): BridgeToolDefinition[] {
    const own = new Set<string>(HELM_TOOL_NAMES);
    this.tools ??= [
      ...createHelmToolDefinitions(this.ctx, this.facade).filter((tool) => own.has(tool.name)),
      createHelmOpenTaskChatTool(this.ctx),
    ];
    return this.tools;
  }

  getSessionProfile(): SessionConfigProfile {
    if (!this.profile) {
      const tools = this.getTools();
      this.profile = {
        usesPlaybooks: true,
        expectedToolNames: (bridgeToolNames) => [...new Set([...bridgeToolNames, ...tools.map((tool) => tool.name)])],
        configOptions: () => {
          const settings = this.ctx.settingsStore.getSettings();
          return {
            promptRole: HELM_CHAT_ROLE,
            includeHelmMcpServers: true,
            extraGuidance: buildHelmChatGuidance({
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              ...(settings.model ? { defaultWorkModel: settings.model } : {}),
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

  private async chatFacts(sessionId: string): Promise<HelmChatFacts> {
    const folder = join(this.ctx.copilotHome ?? join(homedir(), ".copilot"), "session-state", sessionId);
    const size = (name: string) => stat(join(folder, name)).then((file) => file.size, () => undefined);
    const [plan, log] = await Promise.all([size("plan.md"), size("events.jsonl")]);
    const { runState, backgroundAgents } = getSessionStatus(this.ctx, sessionId);
    const linkedTaskIds = (this.ctx.taskStore.listTaskLinksBySession([sessionId]).get(sessionId) ?? []).map((task) => task.id);
    return { runState, backgroundAgents, hasPlan: plan !== undefined, eventLogSizeBytes: log ?? 0, linkedTaskIds };
  }

  private isPreviewVisible(sessionId: string): boolean {
    return (this.store.isHelmSession(sessionId) && !this.ctx.sessionMetaStore.isArchived(sessionId))
      || this.listPins().includes(sessionId);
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
    const open = !this.ctx.sessionMetaStore.isArchived(record.sessionId);
    const triggerActive = open && !!this.ctx.triggerStore?.hasScheduledWork(record.sessionId);
    const title = await this.resolveTitle(record.sessionId, !open) ?? record.card?.title.slice(0, 160) ?? null;
    const visible = open || (pinnedIds?.has(record.sessionId) ?? false);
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
      ...(open && record.card ? { card: record.card } : {}),
      createdAt: record.createdAt,
      lastActiveAt: record.lastActiveAt,
      turnCount: record.turnCount,
      ...(visible && record.turnCount === 0 && !record.lastReplyAt && holdsNothing(this.ctx, record.sessionId) ? { unused: true as const } : {}),
      busy: this.ctx.sessionManager.isSessionBusy(record.sessionId),
      triggerActive,
      replying: this.ctx.sessionManager.hasRunInFlight(record.sessionId) && !this.ctx.sessionManager.isSessionStalled(record.sessionId)
        && this.ctx.sessionManager.getPendingUserInputCount(record.sessionId) === 0,
      lastReplyAt: record.lastReplyAt,
      open,
      waiting: this.ctx.sessionManager.getPendingUserInputCount(record.sessionId) > 0,
      ...(preview ? { preview } : {}),
      ...(visible ? { chat: await this.chatFacts(record.sessionId) } : {}),
    };
  }

  async getState(): Promise<HelmStateView> {
    const records = this.store.list();
    const pinnedIds = new Set(this.listPins());
    const current = records.find((record) => record.isCurrent);
    const others = records.filter((record) => record !== current);
    const resumable = current ? undefined : others.find((record) => record.turnCount > 0);
    const isOpen = (record: HelmConversationRecord) => !this.ctx.sessionMetaStore.isArchived(record.sessionId);
    const open = this.store.listByAge().filter(isOpen);
    const pinnedPreviews: Record<string, HelmPanePreview> = {};
    for (const id of pinnedIds) {
      if (this.store.isHelmSession(id)) continue;
      const preview = buildHelmPanePreview(this.ctx, id, { isHelm: false });
      if (preview) pinnedPreviews[id] = preview;
      else this.schedulePreviewBackfill(id);
    }
    return {
      current: current ? await this.view(current, pinnedIds) : null,
      open: await mapWithConcurrency(open, 8, (record) => this.view(record, pinnedIds)),
      pinnedReplyAt: Object.fromEntries(this.pinnedReplyAt),
      pinnedPreviews,
      hidden: this.listHidden(),
      order: this.store.listOrder(),
      resumable: resumable ? await this.view(resumable, pinnedIds) : null,
      recent: await mapWithConcurrency(others.filter((record) => !isOpen(record)), 8, (record) => this.view(record, pinnedIds)),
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

  /** Opens a new conversation in Multiview and makes it current. */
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
    // Pinned last: a pane that appeared during creation would replace the composer that is sending.
    this.store.setPin(sessionId, "pinned");
    this.announce();
    this.announce("pins");
    return this.view(this.store.get(sessionId)!);
  }

  /** Archive only the phone's current conversation; leave other panes alone. */
  async startFresh(): Promise<HelmStateView> {
    const current = this.store.getCurrent();
    return current ? this.archiveConversation(current.sessionId) : this.getState();
  }

  /** Brings a conversation back to Multiview, unarchived. */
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
    this.store.setPin(sessionId, "pinned");
    this.announce();
    this.announce("pins");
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
    this.titles.delete(sessionId);
    this.backfillAttempted.delete(sessionId);
    this.pinnedBusy.delete(sessionId);
  }
}
