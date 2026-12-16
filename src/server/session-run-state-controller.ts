import type { SessionEventBus } from "./event-bus.js";
import type { GlobalBus } from "./global-bus.js";
import type { TerminalCompletion } from "../shared/terminal-completion.js";
import type { SyntheticTerminalOverlay } from "../shared/session-stream.js";
import { formatReplyPreview } from "./helm/helm-preview.js";

export type SessionRunState = "busy" | "stalled" | "idle";

/** Why a prompt never reached the runtime: user stop, Bridge shutdown, or a failed turn. */
export type PromptDeliveryFailure = "aborted" | "shutdown" | "error";

export type PromptDeliveryResult =
  | { status: "accepted" }
  | { status: "failed"; reason: PromptDeliveryFailure; message: string };

export interface SessionRunRecord {
  state: Exclude<SessionRunState, "idle">;
  startedAt: number;
  lastEventAt: number;
  stalledAt?: number;
  pendingPrompt?: string;
  promptAccepted?: boolean;
  /** "quiet" for automated defer turns; decides if backend recovery re-sends a continue prompt. */
  attentionMode?: "normal" | "quiet";
}

export interface SessionRunController {
  chatGeneration?: number | null;
  completion: Promise<void>;
  promptDelivery: Promise<PromptDeliveryResult>;
  isCompleted(): boolean;
  markPromptAccepted(): void;
  /** Runs once if the prompt was never accepted, before the stream-closing terminal event. */
  onPromptUndelivered(handler: (result: Extract<PromptDeliveryResult, { status: "failed" }>) => void): void;
  /** The run will send a prompt and has not yet: a Stop now has no runtime turn to stop. */
  markSendPending(): void;
  /** The prompt is being handed to the runtime; stopping now needs the runtime to stop the turn. */
  markSendStarted(): void;
  isBeforeSend(): boolean;
  completeDone(content: string, options?: SessionTerminalOptions): void;
  completeError(message: string, options?: SessionTerminalOptions): void;
  completeAborted(content: string, options?: SessionTerminalOptions): void;
  completeShutdown(content: string, options?: SessionTerminalOptions): void;
  awaitAbortConfirmation(
    delayMs: number,
    getContent: () => string,
    getAssistantSourceEventId?: () => string | undefined,
  ): Promise<boolean>;
  clearAbortWait(): void;
}

export interface SessionTerminalOptions {
  persistentInterrupted?: boolean;
  terminalCompletion?: TerminalCompletion;
  sourceEventId?: string;
  assistantSourceEventId?: string;
}

export interface SessionActivity {
  id: string;
  state: Exclude<SessionRunState, "idle">;
  startedAt: number;
  lastEventAt: number;
  stalledAt?: number;
  elapsedMs: number;
  staleMs: number;
}

export const ABORT_CONFIRMATION_TIMEOUT_MS = 2_000;
const ASSISTANT_PREVIEW_MAX_LENGTH = 160;

export interface SessionRunStateControllerDeps {
  globalBus: GlobalBus;
  cancelPendingInteractions(sessionId: string): void;
  onRunIdle?(sessionId: string, at: number): void;
  chatGeneration?(sessionId: string): number | null;
  promptDeliveryAbortedMessage: string;
  promptDeliveryShutdownMessage: string;
  persistTerminalOverlay(sessionId: string, overlay: SyntheticTerminalOverlay): void;
  clearTerminalOverlay(sessionId: string): void;
  /** Durably records the compact UI reply preview on a non-quiet completed turn. */
  persistLastReplyPreview?(sessionId: string, preview: string): void;
  /** Durably records an accepted run so a server kill or crash can be resumed on the next boot. */
  persistAcceptedRun?(sessionId: string, attentionMode: "normal" | "quiet"): void;
  clearAcceptedRun?(sessionId: string): void;
  logger?: Pick<Console, "warn">;
}

export class SessionRunStateController {
  private readonly sessionRuns = new Map<string, SessionRunRecord>();
  private readonly completedPreviews = new Map<string, { assistantPreview?: string; uiPreview?: string }>();
  private readonly logger: Pick<Console, "warn">;

  constructor(private readonly deps: SessionRunStateControllerDeps) {
    this.logger = deps.logger ?? console;
  }

  getRunRecords(): Map<string, SessionRunRecord> {
    return this.sessionRuns;
  }

  createRunController(
    sessionId: string,
    bus: SessionEventBus,
  ): SessionRunController {
    let completed = false;
    let abortFallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let abortFallbackPromise: Promise<boolean> | null = null;
    let resolveCompletion!: () => void;
    let resolvePromptDelivery!: (result: PromptDeliveryResult) => void;
    let resolveAbortFallback: ((fired: boolean) => void) | undefined;

    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    const promptDelivery = new Promise<PromptDeliveryResult>((resolve) => {
      resolvePromptDelivery = resolve;
    });
    let promptDeliverySettled = false;
    let sendPhase: "none" | "pending" | "started" = "none";
    const undeliveredHandlers: Array<(result: Extract<PromptDeliveryResult, { status: "failed" }>) => void> = [];

    const settleAbortFallback = (fired: boolean) => {
      const resolver = resolveAbortFallback;
      resolveAbortFallback = undefined;
      abortFallbackPromise = null;
      resolver?.(fired);
    };

    const clearAbortWait = () => {
      if (abortFallbackTimer) {
        clearTimeout(abortFallbackTimer);
        abortFallbackTimer = undefined;
      }
      settleAbortFallback(false);
    };
    const settlePromptDelivery = (result: PromptDeliveryResult) => {
      if (promptDeliverySettled) return;
      promptDeliverySettled = true;
      if (result.status === "failed") {
        for (const handler of undeliveredHandlers.splice(0)) {
          try {
            handler(result);
          } catch (error) {
            this.logger.warn(`[sdk] [${sessionId.slice(0, 8)}] Undelivered prompt handler failed:`, error);
          }
        }
      }
      undeliveredHandlers.length = 0;
      resolvePromptDelivery(result);
    };
    const persistTerminalSnapshot = (sourceEventId?: string) => {
      const terminal = bus.getTerminalState();
      // Persist only bridge-native outcomes; events.jsonl is the authority for the rest.
      if (!terminal.terminalType || !terminal.runNotice) {
        this.deps.clearTerminalOverlay(sessionId);
        return;
      }
      this.deps.persistTerminalOverlay(sessionId, {
        type: terminal.terminalType,
        runId: terminal.runId,
        ...(terminal.turnId ? { turnId: terminal.turnId } : {}),
        ...(terminal.turnInstanceId ? { turnInstanceId: terminal.turnInstanceId } : {}),
        ...(sourceEventId ? { terminalSourceEventId: sourceEventId } : {}),
        ...(terminal.terminalTimestamp ? { timestamp: terminal.terminalTimestamp } : {}),
        notice: terminal.runNotice,
      });
    };

    const finish = (emitTerminal?: (timestamp: string) => void): boolean => {
      if (completed) return false;
      completed = true;
      clearAbortWait();
      this.deps.cancelPendingInteractions(sessionId);
      emitTerminal?.(new Date().toISOString());
      resolveCompletion();
      return true;
    };

    return {
      completion,
      promptDelivery,
      chatGeneration: this.deps.chatGeneration?.(sessionId),
      isCompleted: () => completed,
      onPromptUndelivered: (handler) => {
        if (!promptDeliverySettled) undeliveredHandlers.push(handler);
      },
      markSendPending: () => {
        if (sendPhase === "none") sendPhase = "pending";
      },
      markSendStarted: () => {
        sendPhase = "started";
      },
      isBeforeSend: () => sendPhase === "pending",
      markPromptAccepted: () => {
        const current = this.sessionRuns.get(sessionId);
        if (current) {
          this.sessionRuns.set(sessionId, { ...current, promptAccepted: true });
          // Only with a live record: its idle transition is what clears the marker again.
          this.runMarkerHook(sessionId, "persist", () =>
            this.deps.persistAcceptedRun?.(sessionId, current.attentionMode === "quiet" ? "quiet" : "normal"));
        }
        settlePromptDelivery({ status: "accepted" });
      },
      completeDone: (content, options) => {
        const assistantPreview = normalizeAssistantPreview(content);
        const uiPreview = formatReplyPreview(content);
        if (assistantPreview || uiPreview) {
          this.completedPreviews.set(sessionId, {
            ...(assistantPreview ? { assistantPreview } : {}),
            ...(uiPreview ? { uiPreview } : {}),
          });
        }
        settlePromptDelivery({ status: "accepted" });
        finish((timestamp) => {
          bus.emit({
            type: "done",
            content,
            timestamp,
            ...(options?.terminalCompletion ? { terminalCompletion: options.terminalCompletion } : {}),
            ...(options?.sourceEventId ? { sourceEventId: options.sourceEventId } : {}),
            ...(options?.assistantSourceEventId
              ? { assistantSourceEventId: options.assistantSourceEventId }
              : {}),
          });
          persistTerminalSnapshot(options?.sourceEventId);
        });
      },
      completeError: (message, options) => {
        this.completedPreviews.delete(sessionId);
        const mode = bus.getRunMode();
        const run = this.sessionRuns.get(sessionId);
        // A rejected fresh user prompt belongs in Not sent. A failed Resume is still resumable.
        const resumable = typeof mode === "object" && mode.kind === "persistent"
          && (run?.promptAccepted || run?.pendingPrompt === undefined);
        settlePromptDelivery({ status: "failed", reason: "error", message });
        finish((timestamp) => {
          bus.emit({
            type: "error",
            message,
            timestamp,
            ...(options?.persistentInterrupted || resumable ? { persistentInterrupted: true } : {}),
            ...(options?.sourceEventId ? { sourceEventId: options.sourceEventId } : {}),
          });
          persistTerminalSnapshot(options?.sourceEventId);
        });
      },
      completeAborted: (content, options) => {
        this.completedPreviews.delete(sessionId);
        settlePromptDelivery({ status: "failed", reason: "aborted", message: this.deps.promptDeliveryAbortedMessage });
        finish((timestamp) => {
          bus.emit({
            type: "aborted",
            content,
            timestamp,
            ...(options?.sourceEventId ? { sourceEventId: options.sourceEventId } : {}),
            ...(options?.assistantSourceEventId
              ? { assistantSourceEventId: options.assistantSourceEventId }
              : {}),
          });
          persistTerminalSnapshot(options?.sourceEventId);
        });
      },
      completeShutdown: (content, options) => {
        this.completedPreviews.delete(sessionId);
        settlePromptDelivery({ status: "failed", reason: "shutdown", message: this.deps.promptDeliveryShutdownMessage });
        finish((timestamp) => {
          bus.emit({
            type: "shutdown",
            content,
            timestamp,
            ...(options?.sourceEventId ? { sourceEventId: options.sourceEventId } : {}),
            ...(options?.assistantSourceEventId
              ? { assistantSourceEventId: options.assistantSourceEventId }
              : {}),
          });
          persistTerminalSnapshot(options?.sourceEventId);
        });
      },
      awaitAbortConfirmation: (delayMs, getContent, getAssistantSourceEventId) => {
        if (completed) return Promise.resolve(false);
        if (abortFallbackPromise) return abortFallbackPromise;
        abortFallbackPromise = new Promise<boolean>((resolve) => {
          resolveAbortFallback = resolve;
          abortFallbackTimer = setTimeout(() => {
            abortFallbackTimer = undefined;
            abortFallbackPromise = null;
            resolveAbortFallback = undefined;
            if (completed) {
              resolve(false);
              return;
            }
            this.logger.warn(`[sdk] [${sessionId.slice(0, 8)}] 🛑 Abort not confirmed after ${delayMs}ms — resolving locally`);
            settlePromptDelivery({ status: "failed", reason: "aborted", message: this.deps.promptDeliveryAbortedMessage });
            resolve(finish((timestamp) => {
              const assistantSourceEventId = getAssistantSourceEventId?.();
              bus.emit({
                type: "aborted",
                content: getContent(),
                timestamp,
                ...(assistantSourceEventId ? { assistantSourceEventId } : {}),
              });
              persistTerminalSnapshot();
            }));
          }, delayMs);
        });
        return abortFallbackPromise;
      },
      clearAbortWait,
    };
  }

  setSessionRunState(
    sessionId: string,
    state: SessionRunState,
    opts: { now?: number; lastEventAt?: number; emitIdle?: boolean } = {},
  ): void {
    const current = this.sessionRuns.get(sessionId);
    const now = opts.now ?? Date.now();

    if (state === "idle") {
      if (!current) return;
      this.sessionRuns.delete(sessionId);
      this.runMarkerHook(sessionId, "clear", () => this.deps.clearAcceptedRun?.(sessionId));
      this.deps.onRunIdle?.(sessionId, now);
      const completed = this.completedPreviews.get(sessionId);
      this.completedPreviews.delete(sessionId);
      if (current.attentionMode !== "quiet" && completed?.uiPreview) {
        try {
          this.deps.persistLastReplyPreview?.(sessionId, completed.uiPreview);
        } catch (error) {
          this.logger.warn(
            `[sdk] [${sessionId.slice(0, 8)}] Failed to persist reply preview:`,
            error instanceof Error ? error.message : error,
          );
        }
      }
      if (opts.emitIdle !== false) {
        this.deps.globalBus.emit({
          type: "session:idle",
          sessionId,
          ...(completed?.assistantPreview ? { assistantPreview: completed.assistantPreview } : {}),
          ...(current.attentionMode !== "quiet" && completed?.uiPreview ? { hasReply: true } : {}),
          ...(current.attentionMode === "quiet" ? { quiet: true } : {}),
        });
      }
      return;
    }

    if (state === "busy" && !current) {
      this.completedPreviews.delete(sessionId);
    }

    const next: SessionRunRecord = {
      state,
      startedAt: current?.startedAt ?? now,
      lastEventAt: opts.lastEventAt ?? current?.lastEventAt ?? now,
      stalledAt: state === "stalled" ? current?.stalledAt ?? now : undefined,
      pendingPrompt: current?.pendingPrompt,
      promptAccepted: current?.promptAccepted,
      attentionMode: current?.attentionMode,
    };
    this.sessionRuns.set(sessionId, next);

    if (current?.state === state) return;

    this.deps.globalBus.emit({ type: state === "stalled" ? "session:stalled" : "session:busy", sessionId });
  }

  setSessionRunMetadata(
    sessionId: string,
    metadata: Partial<Pick<SessionRunRecord,
      "pendingPrompt" | "promptAccepted" | "attentionMode"
    >>,
  ): void {
    const current = this.sessionRuns.get(sessionId);
    if (!current) return;
    this.sessionRuns.set(sessionId, {
      ...current,
      ...metadata,
    });
  }

  /** Best-effort: a marker storage failure must never fail or wedge the run itself. */
  private runMarkerHook(sessionId: string, action: "persist" | "clear", hook: () => void): void {
    try {
      hook();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`[sdk] [${sessionId.slice(0, 8)}] Failed to ${action} interrupted-run marker: ${message}`);
    }
  }

  touchSessionRun(sessionId: string, at = Date.now()): void {
    const current = this.sessionRuns.get(sessionId);
    if (!current) return;
    if (current.state === "stalled") {
      this.setSessionRunState(sessionId, "busy", { now: at, lastEventAt: at });
      return;
    }
    current.lastEventAt = at;
  }

  touchSessionRunIfNewer(sessionId: string, at: number): void {
    const current = this.sessionRuns.get(sessionId);
    if (current && current.lastEventAt < at) {
      current.lastEventAt = at;
    }
  }

  hasSessionRun(sessionId: string): boolean {
    return this.sessionRuns.has(sessionId);
  }

  getSessionRunAttentionMode(sessionId: string): "normal" | "quiet" | undefined {
    return this.sessionRuns.get(sessionId)?.attentionMode;
  }

  isSessionBusy(sessionId: string): boolean {
    return this.getSessionRunState(sessionId) !== "idle";
  }

  getSessionRunState(sessionId: string): SessionRunState {
    const active = this.sessionRuns.get(sessionId);
    if (active) return active.state;
    return "idle";
  }

  isSessionStalled(sessionId: string): boolean {
    return this.getSessionRunState(sessionId) === "stalled";
  }

  hasActiveTurns(): boolean {
    return this.sessionRuns.size > 0;
  }

  getActiveSessions(): string[] {
    return Array.from(this.sessionRuns.keys());
  }

  getSessionActivity(): SessionActivity[] {
    const now = Date.now();
    return Array.from(this.sessionRuns.entries()).map(([id, a]) => ({
      id,
      state: a.state,
      startedAt: a.startedAt,
      lastEventAt: a.lastEventAt,
      stalledAt: a.stalledAt,
      elapsedMs: now - a.startedAt,
      staleMs: now - a.lastEventAt,
    }));
  }
}

function normalizeAssistantPreview(content: string): string | undefined {
  const paragraph = stripPreviewMarkdown(content)
    .split(/\r?\n\s*\r?\n/)
    .map((part) => part.replace(/\s+/g, " ").trim())
    .find((part) => part.length > 0);
  const normalized = paragraph?.trim() ?? "";
  if (!normalized) return undefined;
  const chars = Array.from(normalized);
  if (chars.length <= ASSISTANT_PREVIEW_MAX_LENGTH) return normalized;
  return `${chars.slice(0, ASSISTANT_PREVIEW_MAX_LENGTH - 3).join("").trimEnd()}...`;
}

function stripPreviewMarkdown(content: string): string {
  return content
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/[*_~]{1,3}/g, "");
}
