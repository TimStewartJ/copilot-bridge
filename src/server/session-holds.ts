/** Work outside any agent run that keeps a session busy with no run to stream or steer. */
export type SessionHoldReason =
  | "model-switching"
  | "history-undo"
  | "image-compaction"
  | "fork-source"
  | "context-compact"
  | "context-handoff";

/** What a session's live view shows while it is held. */
export const SESSION_HOLD_INTENT: Record<SessionHoldReason, string> = {
  "image-compaction": "Summarizing the images in this chat",
  "model-switching": "Switching model",
  "history-undo": "Undoing chat history",
  "fork-source": "Forking chat history",
  "context-compact": "Compacting context",
  "context-handoff": "Summarizing for new chat",
};

/** Tracks which sessions are held and who is watching for a hold to start or end. */
export class SessionHolds {
  private readonly entries = new Map<string, { reason: SessionHoldReason; startedAt: string }>();
  private readonly listeners = new Map<string, Set<() => void>>();

  has(sessionId: string): boolean {
    return this.entries.has(sessionId);
  }

  get(sessionId: string): SessionHoldReason | undefined {
    return this.entries.get(sessionId)?.reason;
  }

  getStartedAt(sessionId: string): string | undefined {
    return this.entries.get(sessionId)?.startedAt;
  }

  sessionIds(): IterableIterator<string> {
    return this.entries.keys();
  }

  start(sessionId: string, reason: SessionHoldReason): void {
    const existing = this.entries.get(sessionId);
    const startedAt = existing?.reason === reason ? existing.startedAt : new Date().toISOString();
    this.entries.set(sessionId, { reason, startedAt });
    this.notify(sessionId);
  }

  /** Ends the hold; false if it was not held. Callers notify once follow-up work has started. */
  end(sessionId: string): boolean {
    return this.entries.delete(sessionId);
  }

  subscribe(sessionId: string, listener: () => void): () => void {
    let set = this.listeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(sessionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(sessionId);
    };
  }

  notify(sessionId: string): void {
    const set = this.listeners.get(sessionId);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener();
      } catch (error) {
        console.warn(`[sdk] [${sessionId.slice(0, 8)}] Session hold listener failed:`, error instanceof Error ? error.message : error);
      }
    }
  }
}
