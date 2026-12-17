import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  isSessionResetJobTerminal,
  listSessionResets,
  startSessionReset,
  type SessionResetJobSummary,
  type SessionResetMode,
  type StartSessionResetResponse,
} from "../api";
import { queryKeys } from "../queryClient";
import { helmStateQueryKey } from "../helm/helm-api";
import { helmPinsQueryKey } from "../helm/helm-pins";
import { readPaneOrder, savePaneOrder } from "../helm/HelmReorder";
import { useToast } from "../useToast";

function statusRank(status: SessionResetJobSummary["status"]): number {
  if (status === "queued") return 0;
  if (status === "running") return 1;
  return 2;
}

export interface StartSessionResetOptions {
  mode: SessionResetMode;
  customInstructions?: string;
  carryForward?: boolean;
}

export interface SessionResetCompletionOutcome {
  /** True when the active view already moved the user to the new chat. */
  navigated?: boolean;
}

export type SessionResetCompletionListener = (
  job: SessionResetJobSummary,
) => SessionResetCompletionOutcome | void;

export interface SessionResetJobsContextValue {
  jobsById: Readonly<Record<string, SessionResetJobSummary>>;
  getSessionJob: (sessionId: string | null | undefined) => SessionResetJobSummary | null;
  getActiveSessionJob: (sessionId: string | null | undefined) => SessionResetJobSummary | null;
  startReset: (
    sessionId: string,
    opts: StartSessionResetOptions,
  ) => Promise<StartSessionResetResponse>;
  dismissJob: (jobId: string) => void;
  openSession: (sessionId: string, taskId?: string | null) => void;
  subscribeCompletion: (listener: SessionResetCompletionListener) => () => void;
}

export interface SessionResetJobsExternalBridge {
  onStatusResetEvent: (job: SessionResetJobSummary) => void;
  onStatusConnected: () => void;
}

interface SessionResetJobsProviderProps {
  children: ReactNode;
  activeSessionId?: string | null;
  onOpenSession: (sessionId: string, taskId?: string | null) => void;
  onCompactCompleted?: (sessionId: string) => void;
  bridgeRef?: { current: SessionResetJobsExternalBridge | null };
}

const NOOP_CONTEXT: SessionResetJobsContextValue = {
  jobsById: {},
  getSessionJob: () => null,
  getActiveSessionJob: () => null,
  startReset: (sessionId, opts) => startSessionReset(sessionId, opts),
  dismissJob: () => {},
  openSession: () => {},
  subscribeCompletion: () => () => {},
};

const SessionResetJobsContext = createContext<SessionResetJobsContextValue>(NOOP_CONTEXT);

export function formatCompactOutcomeDetail(
  messagesRemoved?: number,
  tokensRemoved?: number,
): string | undefined {
  const parts: string[] = [];
  if (typeof messagesRemoved === "number" && messagesRemoved > 0) {
    parts.push(`${messagesRemoved.toLocaleString()} message${messagesRemoved === 1 ? "" : "s"}`);
  }
  if (typeof tokensRemoved === "number" && tokensRemoved > 0) {
    const tokens = tokensRemoved >= 1_000
      ? `${Math.round(tokensRemoved / 1_000).toLocaleString()}k`
      : tokensRemoved.toLocaleString();
    parts.push(`${tokens} tokens freed`);
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function selectSessionJob(
  jobsById: Readonly<Record<string, SessionResetJobSummary>>,
  sessionId: string | null | undefined,
  dismissedIds: ReadonlySet<string>,
  activeOnly: boolean,
): SessionResetJobSummary | null {
  if (!sessionId) return null;
  let bestActive: SessionResetJobSummary | null = null;
  let bestTerminal: SessionResetJobSummary | null = null;
  for (const job of Object.values(jobsById)) {
    if (job.sourceSessionId !== sessionId) continue;
    if (!isSessionResetJobTerminal(job.status)) {
      if (!bestActive || job.updatedAt > bestActive.updatedAt) bestActive = job;
    } else if (!activeOnly && !dismissedIds.has(job.id)) {
      if (!bestTerminal || job.updatedAt > bestTerminal.updatedAt) bestTerminal = job;
    }
  }
  return bestActive ?? (activeOnly ? null : bestTerminal);
}

/** Shared client store for async context compaction and summary-handoff jobs. */
export function SessionResetJobsProvider({
  children,
  activeSessionId = null,
  onOpenSession,
  onCompactCompleted,
  bridgeRef,
}: SessionResetJobsProviderProps) {
  const queryClient = useQueryClient();
  const { showToast, dismissToast } = useToast();
  const [jobsById, setJobsById] = useState<Record<string, SessionResetJobSummary>>({});
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set());
  const jobsRef = useRef<Record<string, SessionResetJobSummary>>({});
  // Only jobs observed live while queued/running trigger toasts or auto-navigation on completion.
  const liveObservedIdsRef = useRef<Set<string>>(new Set());
  const notifiedTerminalIdsRef = useRef<Set<string>>(new Set());
  const completionListenersRef = useRef<Set<SessionResetCompletionListener>>(new Set());
  const activeSessionIdRef = useRef<string | null>(activeSessionId);
  const openSessionRef = useRef(onOpenSession);
  const compactCompletedRef = useRef(onCompactCompleted);
  activeSessionIdRef.current = activeSessionId;
  openSessionRef.current = onOpenSession;
  compactCompletedRef.current = onCompactCompleted;

  const invalidateAfterReset = useCallback((job: SessionResetJobSummary) => {
    const keys: readonly (readonly unknown[])[] = [
      queryKeys.tasks,
      ["sessions"],
      helmStateQueryKey,
      helmPinsQueryKey,
      ["dashboard"],
      queryKeys.workMapRoot,
      queryKeys.sessionModel(job.sourceSessionId),
      queryKeys.sessionUsageMetrics(job.sourceSessionId),
      ["session-context", job.sourceSessionId],
      ...(job.sessionId && job.sessionId !== job.sourceSessionId
        ? [queryKeys.sessionModel(job.sessionId)]
        : []),
    ];
    for (const queryKey of keys) {
      void queryClient.invalidateQueries({ queryKey });
    }
  }, [queryClient]);

  const handleLiveTerminalTransition = useCallback((job: SessionResetJobSummary) => {
    if (notifiedTerminalIdsRef.current.has(job.id)) return;
    notifiedTerminalIdsRef.current.add(job.id);
    invalidateAfterReset(job);

    let navigated = false;
    for (const listener of [...completionListenersRef.current]) {
      try {
        const outcome = listener(job);
        if (outcome?.navigated) navigated = true;
      } catch { /* isolate subscriber failures */ }
    }

    const toastId = `session-reset-${job.id}`;
    if (job.status === "failed") {
      showToast({
        id: toastId,
        tone: "error",
        title: job.mode === "compact" ? "Compaction failed" : "Summary handoff failed",
        description: job.error ?? "Try again.",
        footnote: "The original chat was not changed.",
        durationMs: 12_000,
      });
      return;
    }

    if (job.mode === "compact") {
      compactCompletedRef.current?.(job.sourceSessionId);
      const viewingSource = activeSessionIdRef.current === job.sourceSessionId;
      showToast({
        id: toastId,
        tone: "success",
        title: "Context compacted",
        description: formatCompactOutcomeDetail(job.messagesRemoved, job.tokensRemoved),
        durationMs: viewingSource ? 6_000 : 12_000,
        ...(!viewingSource ? {
          action: {
            label: "Open chat",
            icon: "open",
            onAction: () => {
              openSessionRef.current(job.sourceSessionId, job.taskId);
              dismissToast(toastId);
            },
          },
        } : {}),
      });
      return;
    }

    const targetSessionId = job.sessionId;
    if (targetSessionId) {
      // Keep saved Helm Multiview order aligned even if HelmView was unmounted during handoff.
      const savedOrder = readPaneOrder();
      if (savedOrder.includes(job.sourceSessionId)) {
        savePaneOrder(savedOrder.map((id) => (id === job.sourceSessionId ? targetSessionId : id)));
      }
    }
    if (navigated || !targetSessionId) {
      showToast({
        id: toastId,
        tone: "success",
        title: "Moved to new chat",
        description: job.triggersRemainOnPrevious
          ? "Triggers stayed on the previous chat."
          : (job.hasHandoffSummary ? "Summary ready for your first message." : undefined),
        durationMs: job.triggersRemainOnPrevious ? 10_000 : 6_000,
      });
      return;
    }

    showToast({
      id: toastId,
      tone: "success",
      title: "New chat ready",
      description: job.triggersRemainOnPrevious
        ? "Summary ready. Triggers stayed on previous chat."
        : (job.hasHandoffSummary ? "Summary ready for your first message." : "Fresh chat is ready."),
      durationMs: 15_000,
      action: {
        label: "Open chat",
        icon: "open",
        onAction: () => {
          openSessionRef.current(targetSessionId, job.taskId);
          dismissToast(toastId);
        },
      },
    });
  }, [dismissToast, invalidateAfterReset, showToast]);

  const applyJob = useCallback((job: SessionResetJobSummary, source: "live" | "hydrate") => {
    const previous = jobsRef.current[job.id];
    // Never regress a terminal or further-along job from a stale 202 response or out-of-order read.
    if (previous) {
      if (isSessionResetJobTerminal(previous.status)) return;
      if (statusRank(job.status) < statusRank(previous.status)) return;
      if (
        previous.status === job.status
        && previous.updatedAt >= job.updatedAt
        && previous.sessionId === job.sessionId
        && previous.error === job.error
      ) {
        return;
      }
    }

    const isTerminal = isSessionResetJobTerminal(job.status);
    if (!isTerminal) {
      liveObservedIdsRef.current.add(job.id);
    }
    const transitionedToTerminal = isTerminal && (
      liveObservedIdsRef.current.has(job.id)
      || (source === "live" && previous !== undefined && !isSessionResetJobTerminal(previous.status))
    );

    const next = { ...jobsRef.current, [job.id]: job };
    jobsRef.current = next;
    setJobsById(next);

    if (transitionedToTerminal) {
      handleLiveTerminalTransition(job);
    }
  }, [handleLiveTerminalTransition]);

  const hydrate = useCallback(async () => {
    try {
      const response = await listSessionResets();
      const serverIds = new Set(response.jobs.map((job) => job.id));
      for (const job of response.jobs) {
        applyJob(job, "hydrate");
      }
      // Drop any local non-terminal job the server no longer tracks (e.g. after crash/restart).
      const staleIds = Object.values(jobsRef.current)
        .filter((job) => !isSessionResetJobTerminal(job.status) && !serverIds.has(job.id))
        .map((job) => job.id);
      if (staleIds.length > 0) {
        const next = { ...jobsRef.current };
        for (const id of staleIds) {
          delete next[id];
          dismissToast(`session-reset-${id}`);
        }
        jobsRef.current = next;
        setJobsById(next);
      }
    } catch { /* retry on next status-stream reconnect */ }
  }, [applyJob, dismissToast]);

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  useEffect(() => {
    if (!bridgeRef) return;
    bridgeRef.current = {
      onStatusResetEvent: (job) => applyJob(job, "live"),
      onStatusConnected: () => { void hydrate(); },
    };
    return () => {
      bridgeRef.current = null;
    };
  }, [applyJob, bridgeRef, hydrate]);

  const startReset = useCallback(async (
    sessionId: string,
    opts: StartSessionResetOptions,
  ): Promise<StartSessionResetResponse> => {
    const accepted = await startSessionReset(sessionId, opts);
    liveObservedIdsRef.current.add(accepted.job.id);
    setDismissedIds((current) => {
      if (!current.has(accepted.job.id)) return current;
      const next = new Set(current);
      next.delete(accepted.job.id);
      return next;
    });
    applyJob(accepted.job, "live");

    const latest = jobsRef.current[accepted.job.id] ?? accepted.job;
    if (!isSessionResetJobTerminal(latest.status)) {
      const toastId = `session-reset-${accepted.job.id}`;
      showToast({
        id: toastId,
        tone: "info",
        title: accepted.job.mode === "compact"
          ? (accepted.reused ? "Compaction already running" : "Compacting in background")
          : (accepted.reused ? "Summary already running" : "Summarizing for new chat"),
        description: "You can keep working in other chats.",
        loading: true,
        durationMs: 4_000,
      });
    }
    return accepted;
  }, [applyJob, showToast]);

  const dismissJob = useCallback((jobId: string) => {
    setDismissedIds((current) => {
      if (current.has(jobId)) return current;
      const next = new Set(current);
      next.add(jobId);
      return next;
    });
  }, []);

  const openSession = useCallback((sessionId: string, taskId?: string | null) => {
    openSessionRef.current(sessionId, taskId);
  }, []);

  const subscribeCompletion = useCallback((listener: SessionResetCompletionListener) => {
    completionListenersRef.current.add(listener);
    return () => {
      completionListenersRef.current.delete(listener);
    };
  }, []);

  const getSessionJob = useCallback(
    (sessionId: string | null | undefined) => selectSessionJob(jobsById, sessionId, dismissedIds, false),
    [dismissedIds, jobsById],
  );

  const getActiveSessionJob = useCallback(
    (sessionId: string | null | undefined) => selectSessionJob(jobsById, sessionId, dismissedIds, true),
    [dismissedIds, jobsById],
  );

  const value = useMemo<SessionResetJobsContextValue>(() => ({
    jobsById,
    getSessionJob,
    getActiveSessionJob,
    startReset,
    dismissJob,
    openSession,
    subscribeCompletion,
  }), [dismissJob, getActiveSessionJob, getSessionJob, jobsById, openSession, startReset, subscribeCompletion]);

  return (
    <SessionResetJobsContext.Provider value={value}>
      {children}
    </SessionResetJobsContext.Provider>
  );
}

export function useSessionResetJobs(): SessionResetJobsContextValue {
  return useContext(SessionResetJobsContext);
}

export function useSessionResetJob(sessionId: string | null | undefined): SessionResetJobSummary | null {
  const { getSessionJob } = useSessionResetJobs();
  return getSessionJob(sessionId);
}
