import { useState, useCallback, useEffect } from "react";
import type { Session } from "./api";
import { fetchReadState, markSessionRead, markSessionUnread } from "./api";
import { getUnreadActivityTime } from "../shared/session-activity.js";

type ReadState = Record<string, string>; // sessionId → ISO lastReadAt

function isNewerTimestamp(candidate: string, current?: string): boolean {
  const candidateTime = Date.parse(candidate);
  if (!Number.isFinite(candidateTime)) return false;
  if (!current) return true;
  const currentTime = Date.parse(current);
  return !Number.isFinite(currentTime) || candidateTime > currentTime;
}

export function useReadState() {
  const [state, setState] = useState<ReadState>({});
  // Until the server's state arrives every chat looks unread, so a list of unread chats must wait.
  const [hydrated, setHydrated] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Apply server state as the single source of truth
  const applyServerState = useCallback((server: ReadState) => {
    setState(server);
    setHydrated(true);
    setError(null);
  }, []);

  // Hydrate from server on mount
  useEffect(() => {
    let cancelled = false;
    fetchReadState()
      .then((server) => { if (!cancelled) applyServerState(server); })
      .catch((error: unknown) => {
        if (cancelled) return;
        console.warn("[read-state] Could not load conversation read status:", error);
        setError((error instanceof Error ? error.message : String(error)) || "Conversation read status is unavailable.");
      });
    return () => { cancelled = true; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Re-fetch from server when tab becomes visible (handles cross-device sync)
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        fetchReadState().then(applyServerState).catch((error: unknown) => {
          console.warn("[read-state] Could not refresh conversation read status:", error);
          setError((error instanceof Error ? error.message : String(error)) || "Conversation read status is unavailable.");
        });
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [applyServerState]);

  const markRead = useCallback((sessionId: string, readThroughActivityAt?: string) => {
    // Optimistic update — server confirms via SSE
    const optimisticReadAt = readThroughActivityAt ?? new Date().toISOString();
    setState((prev) => (
      isNewerTimestamp(optimisticReadAt, prev[sessionId])
        ? { ...prev, [sessionId]: optimisticReadAt }
        : prev
    ));
    markSessionRead(sessionId, readThroughActivityAt ? { readThroughActivityAt } : {}).catch(() => {});
  }, []);

  const markUnread = useCallback((sessionId: string) => {
    setState((prev) => {
      const next = { ...prev };
      delete next[sessionId];
      return next;
    });
    markSessionUnread(sessionId).catch(() => {});
  }, []);

  const isUnread = useCallback(
    (sessionId: string, activityTime?: string): boolean => {
      if (!activityTime) return false;
      const lastRead = state[sessionId];
      if (!lastRead) return true;
      return new Date(activityTime).getTime() > new Date(lastRead).getTime();
    },
    [state],
  );

  const unreadCount = useCallback(
    (sessionList: Session[], activeSessionId?: string | null): number => {
      return sessionList.filter(
        (s) =>
          s.sessionId !== activeSessionId &&
          isUnread(s.sessionId, getUnreadActivityTime(s)),
      ).length;
    },
    [isUnread],
  );

  return { isUnread, markRead, markUnread, unreadCount, applyServerState, hydrated, error };
}
