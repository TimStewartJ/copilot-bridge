import { useState, useEffect, useMemo, useCallback, useRef, lazy, Suspense } from "react";
import { Navigate, Routes, Route, useLocation, useNavigate, useParams } from "react-router-dom";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { queryKeys } from "./queryClient";
import {
  createSession,
  patchSession,
  createTask,
  patchTask,
  deleteTask,
  deleteSession,
  startSessionFork,
  waitForSessionFork,
  reloadSession,
  createTaskSession,
  setSessionContext,
  reorderTasks,
  reorderTaskGroups,
  fetchTaskGroups,
  createTaskGroup,
  patchTaskGroup,
  deleteTaskGroup,
  batchSessionAction,
  setTaskTags,
  setGroupTags,
  getSessionActivityTime,
  getSessionReadThroughActivityTime,
  isSessionActive,
  markSessionReadOnPageHide,
  fetchReadState,
  getTaskDeletionPreview,
  ApiError,
  AttachmentUploadError,
  API_BASE,
  type ChecklistItem,
  type EnrichedTaskData,
  type Session,
  type SessionDisposition,
  type Task,
  type TaskDeletionErrorBody,
  type TaskDeletionPreview,
  type TaskGroup,
  type EnrichedWorkItem,
  type CreateSessionOptions,
  type ForkSessionOptions,
} from "./api";
import { useReadState } from "./useReadState";
import { TASK_OVERVIEW_KEY } from "./hooks/queries/useTaskOverview";
import { usePageAttention } from "./usePageAttention";
import { useBackgroundVoiceJobs, type UseBackgroundVoiceJobsResult, type VoiceBackgroundJob, type VoiceSessionActivity, type VoiceSessionSettled } from "./hooks/useBackgroundVoiceJobs";
import {
  useDrafts,
  type Draft,
  type DraftLaunchOptions,
} from "./useDrafts";
import { useStatusStream } from "./useStatusStream";
import { getComposerKeyFromPathname, getDraftComposerKey, HELM_DRAFT_COMPOSER_KEY } from "./lib/composer-key";
import type { TaskStarter } from "../shared/task-starters.js";
import { TaskStarterChips } from "./components/task-sections/TaskStarterChips";
import { looksUntouched } from "./lib/untouched-task";
import { getRememberedDashboardPath, isDashboardRoutePath } from "./lib/dashboard-routes";
import { haptic } from "./lib/haptics";
import { getMobileRouteMeta, resolveMobileWorkTabTarget, type MobileNavTab, type MobileWorkSegment } from "./lib/mobile-route-meta";
import { createBridgeMobileScrollRestoreState, getMobileScrollRestorationPolicy } from "./lib/mobile-scroll-restoration";
import { getSessionPath, getTaskChatPath, getTaskDraftSessionPath } from "./lib/session-path";
import { getQuickChatSessions } from "./lib/quick-chat-sessions";
import { addActiveSessionToTask, findTaskForSession, isSessionLinkedToTask } from "./lib/task-session-links";
import { buildOptimisticSessionModelState } from "./lib/session-model";
import { isModelHidden, useModelComparisonQuery } from "./hooks/queries/useModelComparison";
import { createCoalescedInvalidator } from "./lib/coalesced-invalidation";
import { createDeferredTaskChangeInvalidator } from "./lib/task-change-invalidation";

import { setTaskInQueryCaches, updateTaskInQueryCaches } from "./lib/task-query-cache";
import { schedulePageReloadWhenSafe } from "./lib/voice-capture-guard";
import { isHeldNoticeClosed, rememberHeldNoticeClosed } from "./lib/voice-review";
import { createBackendStatusBannerState, reduceBackendStatusBannerState } from "./lib/backend-status-banner-state";
import { cleanupFailedFirstSendSession, sendMaterializedFirstPrompt } from "./first-send-session-cleanup";
import { describeRestartNotice, useRestartStatusQuery } from "./hooks/queries/useRestartStatus";
import { useRestartBridgeMutation } from "./hooks/queries/useBridgeRuntimeStatus";
import { useSettingsQuery } from "./hooks/queries/useSettings";
import { useModelsQuery } from "./hooks/queries/useModels";
import { useSessionModelQuery } from "./hooks/queries/useSessionModel";
import { useModelPresets } from "./hooks/useModelPresets";
import {
  buildNewSessionCreateOptions,
  resolveNewSessionLaunchState,
} from "./lib/new-session-launch";
import type { ModelPresetSelection } from "./lib/model-presets";
import { getModelPresetSlotLabel, type ModelPresetSlot } from "../shared/model-presets.js";
import type { ModelAbTestArmChoice } from "../shared/model-ab-test.js";
import { modelUsesDynamicSelection, type CopilotContextTier } from "../shared/copilot-context.js";
import { useTasksQuery } from "./hooks/queries/useTasks";
import { usePlaybooksQuery } from "./hooks/queries/usePlaybooks";
import { useActiveTask } from "./hooks/queries/useActiveTask";
import { useTaskGroupsQuery } from "./hooks/queries/useTaskGroups";
import { addOptimisticSessionToCache, mergeActiveAndArchivedSessions, patchSessionQueryData, useSessionsQuery } from "./hooks/queries/useSessions";
import { projectSessionEvent, projectVoiceSessionActivity, settleVoiceSessionActivity } from "./hooks/queries/session-events";
import { useCachedTaskArchivedSessions } from "./hooks/queries/useTaskArchivedSessions";
import PaneResizeHandle, { usePaneWidth, useViewportWidth } from "./components/shared/PaneResizeHandle";
import { useExternalSessionUseQuery } from "./hooks/queries/useExternalSessionUse";
import useTaskIndicators, {
  summarizeChatTabAttention,
  summarizeTaskTabAttention,
  type TabAttentionSummary,
} from "./hooks/useTaskIndicators";
import { homeMarkFor, isHelmReplyUnread, type HelmReplyState } from "./lib/home-mark";
import TaskRail from "./components/TaskRail";
import TaskPanel, { TaskPanelRouteSkeleton } from "./components/TaskPanel";
import TaskDashboard, { TaskDashboardRouteSkeleton } from "./components/TaskDashboard";
import TaskList from "./components/TaskList";
import ConfirmTaskDeleteDialog, { useTaskDeletionProgress } from "./components/ConfirmTaskDeleteDialog";
import ChatView from "./components/ChatView";
import ContextLensControl from "./components/ContextLensControl";
import {
  SessionResetJobsProvider,
  useSessionResetJobs,
  type SessionResetJobsExternalBridge,
} from "./hooks/useSessionResetJobs";
import NewSessionLaunchPanel from "./components/NewSessionLaunchPanel";
import SessionModelSummary from "./components/SessionModelSummary";
import { AnnexLocation } from "./components/settings/Annex";
import { isAnnexSession } from "../shared/annex";
import SessionModelDialog from "./components/SessionModelDialog";
import Dashboard from "./components/Dashboard";
import FocusDashboardRedirect from "./components/FocusDashboardRedirect";
import SettingsView from "./components/SettingsView";
import DocsView from "./components/docs/DocsView";
import SearchView from "./components/SearchView";
import { FileViewerHost } from "./components/FilePreview";

const HelmView = lazy(() => import("./helm/HelmView"));
const HelmMemory = lazy(() => import("./helm/HelmMemory"));
const UsageView = lazy(() => import("./components/UsageView"));
import CalendarScreen from "./calendar/CalendarScreen";
import { useCalendarPresentation } from "./calendar/calendar-entry";
import { helmStateQueryKey, refreshHelmState, useHelmStateQuery, type HelmConversation } from "./helm/helm-api";
import { helmTitle } from "./helm/helm-panes";
import { AttachedHelmCard } from "./helm/AskHelm";
import { helmPaneIds, refreshHelmPins, useHelmPins } from "./helm/helm-pins";
import { calendarRootKey } from "./calendar/calendar-api";
import { helmBriefKey, helmBriefStatusKey, markHelmBriefSeen, useHelmBriefStatusQuery, useLoadedHelmBriefRunId } from "./helm/thinker-api";
import { HandsFreeProvider, useHandsFree } from "./voice/HandsFreeProvider";
import { HandsFreePill } from "./voice/HandsFreeDock";
import { useChatHandsFree } from "./voice/useChatHandsFree";
import { BridgeReferenceContext } from "./components/BridgeReference";
import { useSearchBackground } from "./hooks/useSearchBackground";
import SessionList from "./components/SessionList";
import RestartNotice from "./components/RestartNotice";
import BackendStatusBanner from "./components/BackendStatusBanner";
import PullToRefresh, { type PullToRefreshScrollRestoration } from "./components/PullToRefresh";
import { MobileBottomNav } from "./components/MobileBottomNav";
import { MobileWorkSegments } from "./components/MobileWorkSegments";
import { MobileDetailHeader } from "./components/MobileDetailHeader";
import { useIsMobile, useMediaQuery } from "./useIsMobile";
import { HELM_PAGE_WIDE_QUERY } from "./helm/HelmPage";
import { composerLeaveWarning, useHelmScreen } from "./helm/helm-screen";
import { isHelmBriefVisible } from "./helm/helm-layout";
import { useFavicon } from "./useFavicon";
import { useDocumentTitle } from "./useDocumentTitle";
import { resolveDocumentTitle } from "./lib/document-title";
import { getLastViewedSession, setLastViewedSession, clearLastViewedSession, getLastViewedDoc, getLastActiveTask, setLastActiveTask, clearLastActiveTask, getLastActiveQuickChat, setLastActiveQuickChat, clearLastActiveQuickChat, getLastMobileWorkSegment, setLastMobileWorkSegment } from "./last-viewed";
import { consumeTaskCompletionClaim, createTaskCompletionFeedback, createTaskCompletionToast, type TaskCompletionFeedback } from "./lib/task-completion-feedback";
import { DS, cx } from "./design/tokens";
import { useToast } from "./useToast";
import { DEFAULT_SEND_MODE, type SendMode } from "../shared/send-mode.js";


interface StartPromptSessionOptions {
  navigateOnError?: boolean;
}

function isTaskCompleted(task: Pick<Task, "completedAt">): boolean {
  return Boolean(task.completedAt);
}

function getSuccessfulBatchSessionIds(sessionIds: string[], errors: Record<string, string>): string[] {
  const failedIds = new Set(Object.keys(errors));
  return sessionIds.filter((sessionId) => !failedIds.has(sessionId));
}

export default function App() {
  return (
    <HandsFreeProvider>
      <AppShell />
    </HandsFreeProvider>
  );
}

function AppShell() {
  const navigate = useNavigate();
  const { location, navigationType, open: searchOpen, close: closeSearch } = useSearchBackground();
  const isHelmRoute = location.pathname === "/helm";
  const handsFree = useHandsFree();
  const isMobile = useIsMobile();
  const helmPageWide = useMediaQuery(HELM_PAGE_WIDE_QUERY);
  const homeSearch = new URLSearchParams(location.search);
  const isHelmBriefRoute = (location.pathname === "/" || location.pathname === "/dashboard/home")
    && homeSearch.get("view") !== "classic" && !homeSearch.has("section");
  // Wide Home shows the Helm conversation beside the brief, so no hands-free dock there either.
  const helmTalkVisible = isHelmRoute || (isHelmBriefRoute && helmPageWide);
  const helmScreen = useHelmScreen();
  const helmStateQuery = useHelmStateQuery();
  const { ids: helmPins, ready: pinsLoaded } = useHelmPins();
  const { data: settings, isLoading: settingsLoading } = useSettingsQuery();
  const helmIds = helmPaneIds(helmStateQuery.data?.open, helmPins);
  const helmBriefVisible = isHelmBriefVisible({
    pane: isHelmRoute ? "talk" : isHelmBriefRoute ? "brief" : null,
    wide: helmPageWide, openCount: helmIds.size, mode: settings?.helmBriefMode,
  });
  const { hasAttention, hasAttentionRef } = usePageAttention();
  const pageHasAttention = hasAttention && !searchOpen;
  const searchOpenRef = useRef(searchOpen);
  searchOpenRef.current = searchOpen;
  const queryClient = useQueryClient();
  const { showToast, dismissToast, updateToast } = useToast();
  const monitoredForkJobIdsRef = useRef(new Set<string>());

  // ── React Query data ────────────────────────────────────────
  const [archivedLoaded, setArchivedLoaded] = useState(false);
  const [restoringArchivedSessionIds, setRestoringArchivedSessionIds] = useState<Set<string>>(new Set());
  const {
    data: activeSessions = [],
    isPending: activeSessionsPending,
    isLoadingError: activeSessionsUnavailable,
    error: activeSessionsError,
  } = useSessionsQuery(false);
  const taskSessionSource = useMemo(() => ({
    loading: activeSessionsPending, ...(activeSessionsError ? { error: activeSessionsError.message || "Conversation status is unavailable." } : {}),
  }), [activeSessionsPending, activeSessionsError]);
  const {
    data: archivedQuerySessions = [],
    isFetched: archivedSessionsFetched,
    isSuccess: hasArchive,
  } = useSessionsQuery(true, {
    enabled: archivedLoaded,
    refetchInterval: false,
    refetchOnWindowFocus: false,
  });
  const activeSessionIds = useMemo(
    () => activeSessions
      .filter((session) => !session.isOptimistic)
      .map((session) => session.sessionId)
      .sort(),
    [activeSessions],
  );
  const externalUseIds = useMemo(() => helmPins.size ? [...new Set([...activeSessionIds, ...helmPins])].sort() : activeSessionIds, [activeSessionIds, helmPins]);
  const externalSessionUseQuery = useExternalSessionUseQuery(externalUseIds);
  const externalSessionUseStatus = externalSessionUseQuery.data?.status;
  const externalSessionUseIds = externalSessionUseQuery.data?.inUse;
  const externallyInUseSessionIds = useMemo(
    () => new Set(
      externalSessionUseStatus === "available"
        ? externalSessionUseIds
        : [],
    ),
    [externalSessionUseIds, externalSessionUseStatus],
  );
  const taskArchivedSessions = useCachedTaskArchivedSessions();
  const archivedSources = useMemo(() => {
    if (!archivedLoaded) return taskArchivedSessions;
    if (taskArchivedSessions.length === 0) return archivedQuerySessions;
    const globalIds = new Set(archivedQuerySessions.map((session) => session.sessionId));
    return [...archivedQuerySessions, ...taskArchivedSessions.filter((session) => !globalIds.has(session.sessionId))];
  }, [archivedLoaded, archivedQuerySessions, taskArchivedSessions]);
  const sessions = useMemo(
    () => mergeActiveAndArchivedSessions(
      activeSessions,
      archivedSources,
      archivedLoaded || taskArchivedSessions.length > 0,
      restoringArchivedSessionIds,
    ).map((session) => ({
      ...session,
      externallyInUse: externallyInUseSessionIds.has(session.sessionId),
    })),
    [activeSessions, archivedSources, archivedLoaded, externallyInUseSessionIds, restoringArchivedSessionIds, taskArchivedSessions.length],
  );
  const archivedLoading = archivedLoaded && !archivedSessionsFetched;
  const tasksQuery = useTasksQuery();
  const tasks = tasksQuery.data ?? [];
  const sessionLinksRef = useRef({ tasks, sessions });
  sessionLinksRef.current = { tasks, sessions };
  const { data: taskGroups = [] } = useTaskGroupsQuery();

  const [railExpanded, setRailExpanded] = useState(true);
  const taskPanelPane = usePaneWidth({
    storageKey: "bridge-task-panel-width",
    defaultWidth: 288,
    minWidth: 240,
    maxWidth: 480,
  });
  const viewportWidth = useViewportWidth();
  // The chat keeps a usable width even if a wide panel was saved on a bigger screen.
  const taskPanelMaxWidth = Math.max(
    taskPanelPane.minWidth,
    Math.min(taskPanelPane.maxWidth, viewportWidth - (railExpanded ? 224 : 56) - 420),
  );
  const taskPanelWidth = Math.min(taskPanelPane.width, taskPanelMaxWidth);
  const [quickChatsExpanded, setQuickChatsExpanded] = useState(() => {
    try { return localStorage.getItem("bridge-quick-chats-expanded") === "true"; } catch { return false; }
  });
  const persistQuickChatsExpanded = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setQuickChatsExpanded((prev) => {
      const next = typeof v === "function" ? v(prev) : v;
      try { localStorage.setItem("bridge-quick-chats-expanded", String(next)); } catch {}
      return next;
    });
  }, []);
  const [backendStatusBanner, setBackendStatusBanner] = useState(createBackendStatusBannerState);
  const [sessionReloadSignals, setSessionReloadSignals] = useState<Record<string, number>>({});
  const [taskCompletionFeedback, setTaskCompletionFeedback] = useState<TaskCompletionFeedback | null>(null);
  // Incremented per-session when an external source (e.g. a trigger) starts work
  const [sessionBusySignals, setSessionBusySignals] = useState<Record<string, number>>({});
  const [sessionHistorySignals, setSessionHistorySignals] = useState<Record<string, number>>({});
  const resetJobsBridgeRef = useRef<SessionResetJobsExternalBridge | null>(null);

  const { data: restartStatus, isError: restartStatusUnreachable, refetch: refetchRestartStatus } = useRestartStatusQuery();
  const restartNow = useRestartBridgeMutation();
  // The server this page was loaded from. A different one answering means a restart has happened.
  const pageServerInstanceIdRef = useRef<string | undefined>(undefined);
  pageServerInstanceIdRef.current ??= restartStatus?.serverInstanceId;
  const restartNotice = describeRestartNotice(restartStatus, pageServerInstanceIdRef.current, restartStatusUnreachable);
  const [restartReloadHeld, setRestartReloadHeld] = useState(false);
  useFavicon(settings?.favicon);

  // A burst of server events costs two refetches per query, not one per event.
  const eventQueries = useMemo(() => createCoalescedInvalidator(queryClient), [queryClient]);
  // Buffers task:changed during optimistic task edits so server checklist changes are not dropped.
  const taskChangeInvalidator = useMemo(
    () => createDeferredTaskChangeInvalidator(eventQueries),
    [eventQueries],
  );

  // Derive active IDs and mode from URL
  const mobileRouteMeta = getMobileRouteMeta(location.pathname, location.search);
  const showBottomNav = isMobile && mobileRouteMeta.showBottomNav
    && !(isHelmRoute && helmIds.size > 1 && helmIds.has(homeSearch.get("c") ?? ""));
  const { entry: calendarEntry, homeBehind } = useCalendarPresentation(location, isMobile);
  const activeSessionId = mobileRouteMeta.sessionId;
  const activeTaskId = mobileRouteMeta.taskId;
  const { task: selectedTask, taskNotFound } = useActiveTask(
    activeTaskId,
    tasks,
    !tasksQuery.isPending,
  );
  const activeComposerKey = getComposerKeyFromPathname(location.pathname);
  const quickChatsRoute = mobileRouteMeta.route === "chat-list";
  const quickChatsMode = quickChatsRoute || mobileRouteMeta.route === "quick-chat";
  const mobileScrollRestorationPolicy = isMobile
    ? getMobileScrollRestorationPolicy(homeBehind ? getMobileRouteMeta(homeBehind.pathname, homeBehind.search) : mobileRouteMeta, {
        navigationType,
        locationState: location.state,
      })
    : null;
  const mobileDashboardScrollRestoration = mobileScrollRestorationPolicy?.key === "mobile:dashboard"
    ? mobileScrollRestorationPolicy
    : undefined;
  const mobileTaskListScrollRestoration = mobileScrollRestorationPolicy?.key === "mobile:tasks:list"
    || mobileScrollRestorationPolicy?.key === "mobile:chats:list"
    ? mobileScrollRestorationPolicy
    : undefined;
  const mobileTaskCockpitScrollRestoration = activeTaskId
    && mobileScrollRestorationPolicy?.key === `mobile:task-cockpit:${activeTaskId}`
    ? mobileScrollRestorationPolicy
    : undefined;
  const mobileTaskDashboardScrollRestoration = activeTaskId
    && mobileScrollRestorationPolicy?.key === `mobile:task-dashboard:${activeTaskId}`
    ? mobileScrollRestorationPolicy
    : undefined;

  // Auto-expand quick chats section when entering quick-chats mode on desktop
  useEffect(() => {
    if (!isMobile && quickChatsMode) {
      persistQuickChatsExpanded(true);
    }
  }, [quickChatsMode, isMobile]);

  useEffect(() => {
    const openSearch = (event: KeyboardEvent) => {
      if (event.key.toLocaleLowerCase() !== "k" || (!event.metaKey && !event.ctrlKey)) return;
      event.preventDefault();
      if (searchOpen) {
        document.getElementById("bridge-global-search-input")?.focus();
        return;
      }
      const from = `${location.pathname}${location.search}${location.hash}`;
      navigate(`/search?from=${encodeURIComponent(from)}`);
    };
    window.addEventListener("keydown", openSearch);
    return () => window.removeEventListener("keydown", openSearch);
  }, [location.pathname, location.search, location.hash, searchOpen, navigate]);

  const { isUnread, markRead, markUnread, unreadCount, applyServerState, hydrated: readStateHydrated, error: readStateError } = useReadState();
  // Until read state and lists load, every chat or none would look unread, so search waits.
  const unreadChatsKnown = readStateHydrated && !activeSessionsPending && !activeSessionsUnavailable && tasksQuery.data !== undefined;
  const bridgeReferenceContext = useMemo(() => ({ isUnread }), [isUnread]);
  // Helm chats are not in the session lists; keep their drafts, and prune none until Helm loads.
  const helmDraftKeys = useMemo(() => {
    const helmState = helmStateQuery.data;
    if (!helmState) return helmStateQuery.isError ? [] : null;
    return [...new Set([helmState.current, ...helmState.open, ...helmState.recent]
      .flatMap((conversation) => (conversation ? [conversation.sessionId] : [])))];
  }, [helmStateQuery.data, helmStateQuery.isError]);
  // A promoted chat can leave Helm before its pin or session appears in the other inventories.
  const [pendingTaskPin, setPendingTaskPin] = useState<string | null>(null);
  useEffect(() => {
    if (pendingTaskPin && (helmPins.has(pendingTaskPin) || sessions.some(s => s.sessionId === pendingTaskPin))) {
      setPendingTaskPin(null);
    }
  }, [pendingTaskPin, helmPins, sessions]);
  // An unpinned archive chat is still a draft owner. Only a full inventory can disprove that.
  const preservedDraftKeys = useMemo(() => archivedLoaded && hasArchive && helmDraftKeys && pinsLoaded
    ? [...helmDraftKeys, ...helmPins, ...(pendingTaskPin ? [pendingTaskPin] : [])] : null,
    [archivedLoaded, hasArchive, helmDraftKeys, pinsLoaded, helmPins, pendingTaskPin]);
  const helmSessionIdsRef = useRef<ReadonlySet<string>>(new Set());
  helmSessionIdsRef.current = new Set(helmDraftKeys ?? []);

  const renderedReadThroughRef = useRef<Record<string, string>>({});
  const [renderedReadThroughState, setRenderedReadThroughState] = useState<Record<string, string>>({});
  const rememberRenderedReadThrough = useCallback((sessionId: string, readThroughActivityAt: string) => {
    const readThroughTime = Date.parse(readThroughActivityAt);
    if (!Number.isFinite(readThroughTime)) return;
    const normalizedReadThrough = new Date(readThroughTime).toISOString();
    const current = renderedReadThroughRef.current[sessionId];
    const currentTime = current ? Date.parse(current) : Number.NaN;
    if (Number.isFinite(currentTime) && currentTime >= readThroughTime) return;

    renderedReadThroughRef.current = {
      ...renderedReadThroughRef.current,
      [sessionId]: normalizedReadThrough,
    };
    setRenderedReadThroughState((prev) => {
      const prevTime = prev[sessionId] ? Date.parse(prev[sessionId]) : Number.NaN;
      if (Number.isFinite(prevTime) && prevTime >= readThroughTime) return prev;
      return { ...prev, [sessionId]: normalizedReadThrough };
    });
  }, []);
  // A chat marked unread while open stays unread until the reader leaves it or sends in it.
  const heldUnreadSessionIdRef = useRef<string | null>(null);
  const markReadThroughRendered = useCallback((sessionId: string) => {
    if (heldUnreadSessionIdRef.current === sessionId) return;
    const session = sessions.find((candidate) => candidate.sessionId === sessionId);
    const readThroughActivityAt = getSessionReadThroughActivityTime(
      session,
      renderedReadThroughRef.current[sessionId],
    );
    if (!readThroughActivityAt || !isUnread(sessionId, readThroughActivityAt)) return;
    markRead(sessionId, readThroughActivityAt);
  }, [isUnread, markRead, sessions]);
  // Ref for read-state SSE handler (avoids stale closure in useCallback)
  const applyServerStateRef = useRef(applyServerState);
  applyServerStateRef.current = applyServerState;
  const {
    getDraft,
    setDraft,
    setDraftImmediate,
    setDraftLaunchOptions,
    clearDraft,
    readDraft,
    releaseDraft,
    restoreDraft,
    hasDraft,
  } = useDrafts(sessions, activeComposerKey, preservedDraftKeys);
  const [draftSessionMap, setDraftSessionMap] = useState<Record<string, string>>({});

  const getDraftSession = useCallback((composerKey: string) => {
    return draftSessionMap[composerKey] ?? null;
  }, [draftSessionMap]);

  const rememberDraftSession = useCallback((composerKey: string, sessionId: string) => {
    setDraftSessionMap((prev) => (
      prev[composerKey] === sessionId
        ? prev
        : { ...prev, [composerKey]: sessionId }
    ));
  }, []);

  const clearDraftSession = useCallback((composerKey: string) => {
    setDraftSessionMap((prev) => {
      if (!(composerKey in prev)) return prev;
      const next = { ...prev };
      delete next[composerKey];
      return next;
    });
  }, []);

  const clearDraftSessionBySessionId = useCallback((sessionId: string) => {
    setDraftSessionMap((prev) => {
      let changed = false;
      const next: Record<string, string> = {};

      for (const [composerKey, mappedSessionId] of Object.entries(prev)) {
        if (mappedSessionId === sessionId) {
          changed = true;
          continue;
        }
        next[composerKey] = mappedSessionId;
      }

      return changed ? next : prev;
    });
  }, []);

  // Nobody awaits the active list, so it shares the event refetches.
  const invalidateSessions = useCallback(() =>
    eventQueries.invalidateQueries({ queryKey: queryKeys.sessions({ includeArchived: false }), exact: true }), [eventQueries]);
  // Sending in a chat means the reader is back in it, so a held unread mark is released.
  const handleMessageSent = useCallback(() => {
    heldUnreadSessionIdRef.current = null;
    void invalidateSessions();
  }, [invalidateSessions]);
  const invalidateAllSessionQueries = useCallback(() => Promise.all([
    queryClient.invalidateQueries({ queryKey: ["sessions"] }),
    queryClient.invalidateQueries({ queryKey: queryKeys.taskArchivedSessionsRoot }),
  ]).then(() => undefined), [queryClient]);
  const invalidateTasks = useCallback(() =>
    queryClient.invalidateQueries({ queryKey: queryKeys.tasks }), [queryClient]);
  const invalidateTaskGroups = useCallback(() =>
    queryClient.invalidateQueries({ queryKey: queryKeys.taskGroups }), [queryClient]);

  const requestArchivedSessions = useCallback(() => {
    if (archivedLoaded) return;
    setArchivedLoaded(true);
  }, [archivedLoaded]);

  const trackArchiveTransitions = useCallback((sessionIds: readonly string[], archived: boolean) => {
    if (sessionIds.length === 0) return;
    setRestoringArchivedSessionIds((prev) => {
      const next = new Set(prev);
      for (const sessionId of sessionIds) {
        if (archived) next.delete(sessionId);
        else next.add(sessionId);
      }
      return next.size === prev.size && [...next].every((id) => prev.has(id)) ? prev : next;
    });
  }, []);
  const trackArchiveTransition = useCallback((sessionId: string, archived: boolean) => {
    trackArchiveTransitions([sessionId], archived);
  }, [trackArchiveTransitions]);

  useEffect(() => {
    if (restoringArchivedSessionIds.size === 0) return;
    const activeSessionIds = new Set(activeSessions.map((session) => session.sessionId));
    setRestoringArchivedSessionIds((prev) => {
      const next = new Set([...prev].filter((sessionId) => !activeSessionIds.has(sessionId)));
      return next.size === prev.size ? prev : next;
    });
  }, [activeSessions, restoringArchivedSessionIds]);

  // Real-time status updates via SSE
  const patchSessionsInCache = useCallback((sessionIds: string[], patch: Partial<Session>) => {
    patchSessionQueryData(queryClient, sessionIds, patch);
  }, [queryClient]);
  const patchSessionInCache = useCallback((sessionId: string, patch: Partial<Session>) => {
    patchSessionsInCache([sessionId], patch);
  }, [patchSessionsInCache]);
  const buildTaskCompletionFeedback = useCallback((
    task: Task,
    previousStatus: Task["status"],
  ) => {
    const checklistItems = queryClient.getQueryData<ChecklistItem[]>(queryKeys.taskChecklistItems(task.id)) ?? [];
    const enriched = queryClient.getQueryData<EnrichedTaskData>(queryKeys.taskEnriched(task.id));

    return createTaskCompletionFeedback({
      task,
      previousStatus,
      checklistItems,
      linkedSessions: sessions.filter((session) => isSessionLinkedToTask(task, session)),
      pullRequests: enriched?.pullRequests,
    });
  }, [queryClient, sessions]);
  const bumpSessionBusySignal = useCallback((sessionId?: string) => {
    if (!sessionId) return;
    setSessionBusySignals((prev) => ({
      ...prev,
      [sessionId]: (prev[sessionId] ?? 0) + 1,
    }));
  }, []);
  const bumpSessionHistorySignal = useCallback((sessionId?: string) => {
    if (!sessionId) return;
    setSessionHistorySignals((prev) => ({
      ...prev,
      [sessionId]: (prev[sessionId] ?? 0) + 1,
    }));
  }, []);

  useStatusStream(useCallback((event) => {
    if (projectSessionEvent(queryClient, event, {
      queries: eventQueries,
      isHelmSession: (sessionId) => helmSessionIdsRef.current.has(sessionId),
      onBusy: bumpSessionBusySignal,
      onArchived: (sessionIds, archived) => {
        trackArchiveTransitions(sessionIds, archived);
        if (archived) void refreshHelmPins();
      },
      onHistoryTruncated: bumpSessionHistorySignal,
    })) return;
    const activeSessionsKey = queryKeys.sessions({ includeArchived: false });
    const refetch = (...keys: QueryKey[]) => { for (const queryKey of keys) void eventQueries.invalidateQueries({ queryKey }); };
    switch (event.type) {
      case "server:restart-changed":
        void refetchRestartStatus();
        break;
      case "backend:status":
        refetch(queryKeys.bridgeRuntimeStatus);
        setBackendStatusBanner((prev) => reduceBackendStatusBannerState(prev, {
          type: "backend:status",
          agentBackend: event.agentBackend,
        }));
        break;
      case "trigger:changed":
        // Active triggers keep a task out of Gone quiet, and their runs are calendar items.
        refetch(queryKeys.triggersRoot, ["task"], TASK_OVERVIEW_KEY, calendarRootKey);
        break;
      case "task:changed":
        if (event.reason === "starters") {
          if (event.taskId) refetch(queryKeys.taskStarters(event.taskId));
          break;
        }
        taskChangeInvalidator.handleTaskChange(event.taskId);
        // Revisits and checklist deadlines are calendar dates.
        refetch(calendarRootKey);
        break;
      case "calendar:changed":
        refetch(calendarRootKey);
        break;
      case "management-job:changed":
        refetch(queryKeys.managementJobsRoot, TASK_OVERVIEW_KEY);
        break;
      case "docs:changed":
        // A bulk write sends one event per page; the shared refetches turn that into two.
        refetch(queryKeys.docsRoot, ["related-docs"]);
        break;
      case "skills:changed":
        refetch(queryKeys.playbooks, queryKeys.skills);
        break;
      case "readstate:changed":
        if (event.readState) applyServerStateRef.current(event.readState);
        break;
      case "helm:changed":
        if (event.reason === "brief") refetch(helmBriefStatusKey, helmBriefKey, calendarRootKey);
        else if (event.reason === "pins") void refreshHelmPins();
        else if (event.reason === "layout") refetch(queryKeys.settings);
        else void refreshHelmState(queryClient);
        break;
      case "session:reset":
        if (event.resetJob) resetJobsBridgeRef.current?.onStatusResetEvent(event.resetJob);
        break;
      case "status:connected":
        void refetchRestartStatus();
        void refreshHelmPins();
        resetJobsBridgeRef.current?.onStatusConnected();
        // Events missed while disconnected: sessions, Home, Helm and what has been read.
        refetch(activeSessionsKey, queryKeys.dashboard, queryKeys.settings, helmStateQueryKey, helmBriefStatusKey, queryKeys.triggersRoot, calendarRootKey);
        fetchReadState().then((state) => applyServerStateRef.current(state)).catch(() => undefined);
        break;
    }
  }, [queryClient, bumpSessionBusySignal, bumpSessionHistorySignal, trackArchiveTransitions, eventQueries, refetchRestartStatus, taskChangeInvalidator]));
  const restarted = restartNotice?.kind === "restarted";
  useEffect(() => {
    if (!restarted) return;
    return schedulePageReloadWhenSafe(
      () => { setRestartReloadHeld(false); window.location.reload(); },
      () => setRestartReloadHeld(true),
    );
  }, [restarted]);

  useEffect(() => {
    if (backendStatusBanner.recoveryExpiresAt === null) return;
    const delayMs = Math.max(0, backendStatusBanner.recoveryExpiresAt - Date.now());
    const timer = window.setTimeout(() => {
      setBackendStatusBanner((prev) => reduceBackendStatusBannerState(prev, { type: "tick" }));
    }, delayMs);
    return () => clearTimeout(timer);
  }, [backendStatusBanner.recoveryExpiresAt]);

  const previousTasksRef = useRef<Map<string, Task>>(new Map());

  useEffect(() => {
    const previousTasks = previousTasksRef.current;
    const reopenedTaskIds = new Set<string>();
    const completedTasks: Array<{ feedback: TaskCompletionFeedback; sortTime: number }> = [];
    for (const task of tasks) {
      const previousTask = previousTasks.get(task.id);
      if (!previousTask) continue;
      if (!isTaskCompleted(previousTask) && isTaskCompleted(task)) {
        if (consumeTaskCompletionClaim(task.id)) continue;
        completedTasks.push({
          feedback: buildTaskCompletionFeedback(task, previousTask.status),
          sortTime: new Date(task.completedAt ?? task.updatedAt).getTime(),
        });
        continue;
      }

      if (isTaskCompleted(previousTask) && !isTaskCompleted(task)) {
        reopenedTaskIds.add(task.id);
      }
    }

    if (reopenedTaskIds.size > 0) {
      setTaskCompletionFeedback((current) => (current && reopenedTaskIds.has(current.taskId) ? null : current));
      for (const taskId of reopenedTaskIds) dismissToast(`task-completion-${taskId}`);
    }

    if (completedTasks.length > 0) {
      completedTasks.sort((left, right) => right.sortTime - left.sortTime);
      setTaskCompletionFeedback(completedTasks[0].feedback);
    }

    previousTasksRef.current = new Map(tasks.map((task) => [task.id, task]));
  }, [tasks, buildTaskCompletionFeedback, dismissToast]);

  const previousReadingSessionIdRef = useRef<string | null>(null);
  const dwelledSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeSessionId || !activeTaskId) return;
    setLastViewedSession(activeTaskId, activeSessionId);
  }, [activeSessionId, activeTaskId]);

  // The open chat, or Helm's conversation while on screen (it has no chat route of its own).
  const readingSessionId = activeSessionId ?? (helmTalkVisible ? helmScreen.focusedId : null);
  const readingSessionIdRef = useRef(readingSessionId);
  readingSessionIdRef.current = readingSessionId;
  const markUnreadAndHold = useCallback((sessionId: string) => {
    if (sessionId === readingSessionIdRef.current) heldUnreadSessionIdRef.current = sessionId;
    markUnread(sessionId);
  }, [markUnread]);

  // Background tabs must not clear unread state just because the session is still selected.
  useEffect(() => {
    const previousSessionId = previousReadingSessionIdRef.current;
    if (
      pageHasAttention &&
      previousSessionId &&
      previousSessionId !== readingSessionId &&
      dwelledSessionIdRef.current === previousSessionId
    ) {
      markReadThroughRendered(previousSessionId);
    }
    if (previousSessionId !== readingSessionId) heldUnreadSessionIdRef.current = null;
    previousReadingSessionIdRef.current = readingSessionId;
  }, [readingSessionId, pageHasAttention, markReadThroughRendered]);

  useEffect(() => {
    if (!readingSessionId || !pageHasAttention) {
      dwelledSessionIdRef.current = null;
      return;
    }

    dwelledSessionIdRef.current = null;
    const timer = window.setTimeout(() => {
      if (!hasAttentionRef.current || searchOpenRef.current) return;
      dwelledSessionIdRef.current = readingSessionId;
      markReadThroughRendered(readingSessionId);
    }, 2000);

    return () => {
      window.clearTimeout(timer);
    };
  }, [readingSessionId, pageHasAttention, markReadThroughRendered]);

  useEffect(() => {
    if (!readingSessionId) return;

    const onPageHide = () => {
      if (!hasAttentionRef.current || searchOpenRef.current) return;
      if (dwelledSessionIdRef.current !== readingSessionId) return;
      if (heldUnreadSessionIdRef.current === readingSessionId) return;
      const session = sessions.find((candidate) => candidate.sessionId === readingSessionId);
      const readThroughActivityAt = getSessionReadThroughActivityTime(
        session,
        renderedReadThroughRef.current[readingSessionId],
      );
      if (!readThroughActivityAt) return;
      markSessionReadOnPageHide(readingSessionId, { readThroughActivityAt });
    };

    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [readingSessionId, sessions]);

  // Track last-active task and quick chat for tab restore
  useEffect(() => {
    if (activeTaskId) setLastActiveTask(activeTaskId);
  }, [activeTaskId]);
  useEffect(() => {
    if (activeSessionId && !activeTaskId && quickChatsMode) {
      setLastActiveQuickChat(activeSessionId);
    }
  }, [activeSessionId, activeTaskId, quickChatsMode]);
  // The mobile Work tab reopens whichever of its two lists was showing last.
  const mobileWorkListSegment = mobileRouteMeta.isRoot ? mobileRouteMeta.workSegment : null;
  useEffect(() => {
    if (isMobile && mobileWorkListSegment) setLastMobileWorkSegment(mobileWorkListSegment);
  }, [isMobile, mobileWorkListSegment]);

  const readingRenderedReadThrough = readingSessionId ? renderedReadThroughState[readingSessionId] : undefined;
  const readingReadThroughActivityAt = readingSessionId
    ? getSessionReadThroughActivityTime(
      sessions.find((candidate) => candidate.sessionId === readingSessionId),
      readingRenderedReadThrough,
    )
    : undefined;

  useEffect(() => {
    if (
      !pageHasAttention ||
      !readingSessionId ||
      !readingReadThroughActivityAt ||
      dwelledSessionIdRef.current !== readingSessionId
    ) {
      return;
    }
    markReadThroughRendered(readingSessionId);
  }, [readingSessionId, readingReadThroughActivityAt, markReadThroughRendered, pageHasAttention]);

  // A new brief counts as seen once it has been on screen for a moment, as a chat counts as read.
  const helmBriefStatus = useHelmBriefStatusQuery().data;
  const loadedBriefRunId = useLoadedHelmBriefRunId();
  const unseenBriefRunId = helmBriefStatus?.runId && !helmBriefStatus.seen ? helmBriefStatus.runId : null;
  useEffect(() => {
    if (!unseenBriefRunId || unseenBriefRunId !== loadedBriefRunId || !helmBriefVisible || !pageHasAttention) return;
    let cancelled = false;
    let timer: number | undefined;
    // Refetch the status: the reply may be older than a newer brief.
    const attempt = (delayMs: number) => {
      timer = window.setTimeout(() => {
        if (!hasAttentionRef.current || searchOpenRef.current) return;
        markHelmBriefSeen(unseenBriefRunId)
          .then(() => queryClient.invalidateQueries({ queryKey: helmBriefStatusKey }))
          .catch(() => { if (!cancelled) attempt(30_000); });
      }, delayMs);
    };
    attempt(2000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [unseenBriefRunId, loadedBriefRunId, helmBriefVisible, pageHasAttention, queryClient]);

  // Optimistic insert
  const addOptimisticSession = useCallback((sessionId: string, overrides: Partial<Session> = {}) => {
    addOptimisticSessionToCache(queryClient, sessionId, overrides);
  }, [queryClient]);

  const linkOptimisticTaskSession = useCallback((taskId: string, sessionId: string) => {
    const addSessionToTask = (task: Task): Task =>
      task.id === taskId ? addActiveSessionToTask(task, sessionId) : task;

    updateTaskInQueryCaches(queryClient, taskId, addSessionToTask);
  }, [queryClient]);

  const handleVoiceSessionActivity = useCallback((activity: VoiceSessionActivity) => {
    const created = projectVoiceSessionActivity(queryClient, activity);
    if (activity.statusChanged !== false) {
      bumpSessionBusySignal(activity.sessionId);
    }
    if (created && activity.taskId) {
      linkOptimisticTaskSession(activity.taskId, activity.sessionId);
    }
  }, [bumpSessionBusySignal, linkOptimisticTaskSession, queryClient]);

  const handleVoiceSessionSettled = useCallback((settled: VoiceSessionSettled) => {
    if (settled.status !== "done") settleVoiceSessionActivity(queryClient, settled.sessionId);
    void invalidateSessions();
    if (settled.taskId) {
      void invalidateTasks();
    }
  }, [invalidateSessions, invalidateTasks, queryClient]);

  // Sessions not linked to any task
  const globalSessions = useMemo(() => {
    return getQuickChatSessions(sessions, tasks);
  }, [sessions, tasks]);
  const navTaskIndicators = useTaskIndicators(tasks, sessions, isUnread, activeSessionId, readStateHydrated, readStateError ?? undefined, taskSessionSource);
  const mobileTaskAttention = useMemo(() => {
    return summarizeTaskTabAttention(tasks, navTaskIndicators);
  }, [tasks, navTaskIndicators]);
  const mobileChatAttention = useMemo(() => {
    return summarizeChatTabAttention(globalSessions, isUnread, activeSessionId);
  }, [globalSessions, isUnread, activeSessionId]);
  const helmOpen = helmStateQuery.data?.open ?? [];
  const isHelmConversationUnread = useCallback(
    (conversation: HelmReplyState) => isHelmReplyUnread(conversation, readStateHydrated, isUnread),
    [isUnread, readStateHydrated],
  );
  const helmReplied = helmOpen.some((conversation) => isHelmReplyUnread(conversation, readStateHydrated, isUnread));
  const newHelmBrief = !!helmBriefStatus?.runId && !helmBriefStatus.seen;
  const briefSignals = { newBrief: newHelmBrief, updating: helmBriefStatus?.running };
  const chatSignals = { helmReplied, replying: helmOpen.some((conversation) => conversation.replying) };
  const homeMark = homeMarkFor({ ...briefSignals, ...chatSignals });
  const mobileHomeMark = homeMarkFor(briefSignals);
  const mobileHelmMark = homeMarkFor(chatSignals);

  // ── Browser tab title: DocsView reports its page title; the rest comes from the route ──
  const [docTitle, setDocTitle] = useState<string | null>(null);
  const activeSessionForTitle = activeSessionId
    ? sessions.find((s) => s.sessionId === activeSessionId)
    : undefined;
  // Helm sessions use the same chat route but are absent from the Quick Chats inventory.
  const activeHelm = helmStateQuery.data?.open.find(c => c.sessionId === activeSessionId)
    ?? helmStateQuery.data?.recent.find(c => c.sessionId === activeSessionId);
  const sessionLabel = activeHelm ? helmTitle(activeHelm) : activeSessionForTitle?.summary || activeSessionForTitle?.intentText;
  const documentTitle = resolveDocumentTitle({
    route: mobileRouteMeta.route,
    pathname: location.pathname,
    isDraft: mobileRouteMeta.isDraft,
    taskTitle: selectedTask?.id === activeTaskId ? selectedTask?.title : null,
    sessionLabel,
    docTitle,
    docPath: mobileRouteMeta.docPath,
    // What Home's mark stands for counts too: Helm's reply and its brief are in no chat list.
    unreadCount: mobileTaskAttention.count + mobileChatAttention.count + Number(helmReplied) + Number(newHelmBrief),
  });
  useDocumentTitle(documentTitle);

  const [archivingIds, setArchivingIds] = useState<Set<string>>(new Set());
  const [exitingIds, setExitingIds] = useState<Set<string>>(new Set());
  const EXIT_ANIM_MS = 300;

  // Given a list of sessions, return the next active sibling when one is removed
  const getNextSessionId = useCallback((removedId: string): string | null => {
    // Determine the right scope: task-linked sessions or orphan sessions
    const activeTask = location.pathname.match(/^\/tasks\/([^/]+)/)?.[1] ?? null;
    const scopedTask = activeTask ? tasks.find((t) => t.id === activeTask) : undefined;
    const scopedSessions = activeTask
      ? sessions.filter((s) => !!scopedTask && isSessionLinkedToTask(scopedTask, s))
      : globalSessions;
    const visible = scopedSessions.filter((s) => !s.archived && !archivingIds.has(s.sessionId) && s.sessionId !== removedId);
    if (visible.length === 0) return null;
    // Prefer the session below the removed one, else the one above.
    const allVisible = scopedSessions.filter((s) => !s.archived && !archivingIds.has(s.sessionId));
    const idx = allVisible.findIndex((s) => s.sessionId === removedId);
    if (idx >= 0 && idx < allVisible.length - 1) return allVisible[idx + 1].sessionId;
    if (idx > 0) return allVisible[idx - 1].sessionId;
    return visible[0].sessionId;
  }, [sessions, tasks, globalSessions, archivingIds, location.pathname]);

  // ── Navigation handlers ───────────────────────────────────────

  const handleSelectTask = (id: string, opts?: { checklistItemId?: string; triggerId?: string }) => {
    if (opts?.triggerId) {
      navigate(`/tasks/${id}?triggerDetail=${encodeURIComponent(opts.triggerId)}`);
      return;
    }
    const checklistItemParam = opts?.checklistItemId ? `?checklistItem=${opts.checklistItemId}` : "";
    if (!isMobile) {
      const task = tasks.find((t) => t.id === id);
      if (task) {
        navigate(`${getTaskChatPath({
          task,
          sessions,
          lastViewedSessionId: getLastViewedSession(id),
        })}${checklistItemParam}`);
        return;
      }
    }
    navigate(`/tasks/${id}${checklistItemParam}`);
  };

  const handleSelectQuickChats = () => {
    const lastChatId = getLastActiveQuickChat();
    // Validate the remembered chat still exists as an orphan (not linked to a task)
    const isValidQuickChat = lastChatId &&
      globalSessions.some((s) => s.sessionId === lastChatId && !s.archived) &&
      !findTaskForSession(tasks, lastChatId, sessions.find((s) => s.sessionId === lastChatId));

    if (isValidQuickChat) {
      navigate(`/sessions/${lastChatId}`);
    } else {
      navigate("/chats");
    }
    if (!railExpanded) setRailExpanded(true);
  };

  const handleOpenTaskList = useCallback(() => {
    navigate("/");
  }, [navigate]);

  const handleOpenDashboard = useCallback(() => {
    navigate(getRememberedDashboardPath());
  }, [navigate]);

  const handleOpenSettings = () => {
    navigate("/settings");
  };

  // The chat hands-free is on shows its dock; everywhere else gets the pill.
  const handsFreeSessionId = handsFree.sessionId;
  // Helm shows some of its open conversations, which may not include the one hands-free is on.
  const handsFreeChatVisible = handsFreeSessionId === null
    ? helmTalkVisible
    : (helmTalkVisible && helmScreen.visibleIds.includes(handsFreeSessionId)) || activeSessionId === handsFreeSessionId;
  const handleOpenHandsFreeChat = useCallback(() => {
    // A Helm conversation's own address resumes it in Helm.
    navigate(handsFreeSessionId ? `/sessions/${handsFreeSessionId}` : "/helm");
  }, [handsFreeSessionId, navigate]);

  const handleOpenHelm = useCallback(() => {
    navigate("/helm");
  }, [navigate]);

  const handleOpenCalendar = useCallback(() => {
    navigate("/calendar");
  }, [navigate]);

  const handleOpenDocsRoot = useCallback(() => {
    navigate("/docs");
  }, [navigate]);

  const handleOpenDocs = useCallback(() => {
    const lastDoc = getLastViewedDoc();
    if (lastDoc) {
      // Stored as "path" or "path?db" for DB folders
      const isDb = lastDoc.endsWith("?db");
      const docPath = isDb ? lastDoc.slice(0, -3) : lastDoc;
      navigate(isDb ? `/docs/${docPath}?db` : `/docs/${docPath}`);
    } else {
      handleOpenDocsRoot();
    }
  }, [handleOpenDocsRoot, navigate]);

  const isDocsActive = mobileRouteMeta.activeTab === "docs";
  const isDashboardActive = location.pathname === "/" || isDashboardRoutePath(location.pathname);

  // ── Mobile bottom nav state ──────────────────────────────────
  const mobileActiveTab = mobileRouteMeta.activeTab;

  const handleRailTabChange = (tab: "tasks" | "chats") => {
    if (tab === "tasks") {
      const lastTaskId = getLastActiveTask();
      if (lastTaskId) {
        const task = tasks.find((t) => t.id === lastTaskId);
        if (task) {
          handleSelectTask(lastTaskId);
          return;
        }
      }
      handleOpenTaskList();
    } else {
      handleSelectQuickChats();
    }
  };

  // Work tab list switches replace history, so Back leaves the tab instead of replaying toggles.
  const handleSelectMobileWorkSegment = useCallback((segment: MobileWorkSegment, replace = true) => {
    navigate(segment === "chats" ? "/chats" : "/", { replace });
  }, [navigate]);

  const handleMobileTab = useCallback((tab: MobileNavTab) => {
    switch (tab) {
      case "helm": handleOpenHelm(); break;
      case "home": handleOpenDashboard(); break;
      case "work": {
        const target = resolveMobileWorkTabTarget(
          { isRoot: mobileRouteMeta.isRoot, workSegment: mobileRouteMeta.workSegment },
          getLastMobileWorkSegment(),
        );
        if (target.replace) haptic("selection");
        handleSelectMobileWorkSegment(target.segment, target.replace);
        break;
      }
      case "docs": handleOpenDocsRoot(); break;
      case "settings": handleOpenSettings(); break;
    }
  }, [handleOpenDashboard, handleOpenHelm, handleOpenDocsRoot, handleOpenSettings, handleSelectMobileWorkSegment, mobileRouteMeta.isRoot, mobileRouteMeta.workSegment]);

  const handleMobileUp = useCallback(() => {
    const upTarget = mobileRouteMeta.upTarget;
    if (!upTarget) return;
    navigate(upTarget.to, { state: createBridgeMobileScrollRestoreState() });
  }, [mobileRouteMeta.upTarget, navigate]);

  const handleSelectSession = (sessionId: string) => {
    navigate(getSessionPath({ sessionId, taskId: activeTaskId }));
  };

  const handleNewSession = (taskId: string) => {
    navigate(getTaskDraftSessionPath(taskId));
  };

  /** Opens a new chat on the task with a suggested prompt in the composer. False when it didn't. */
  const handleStartSuggestedChat = (taskId: string, starter: TaskStarter): boolean => {
    const draftKey = getDraftComposerKey(taskId);
    if (getDraftSession(draftKey)) {
      window.alert("A voice message is starting this chat. Try again shortly.");
      return false;
    }
    const unsent = readDraft(draftKey);
    const hasUnsent = Boolean(unsent?.text.trim() || unsent?.attachments?.length);
    if (hasUnsent && (unsent?.text.trim() !== starter.prompt || unsent?.attachments?.length)
      && !window.confirm("Replace the unsent message in this task's new chat?")) {
      return false;
    }
    setDraftImmediate(draftKey, starter.prompt);
    if (starter.playbook) {
      const playbook = starter.playbook;
      setDraftLaunchOptions(draftKey, (launch) => ({ ...launch, playbook }));
    }
    navigate(getTaskDraftSessionPath(taskId));
    return true;
  };

  const handleNewQuickChat = () => {
    navigate(`/sessions/new`);
  };

  const navigateToSession = useCallback((sessionId: string, taskId?: string, replace = false) => {
    navigate(getSessionPath({ sessionId, taskId }), { replace });
  }, [navigate]);

  const addPendingPromptSession = useCallback((sessionId: string) => {
    addOptimisticSession(sessionId, { runState: "busy" });
    bumpSessionBusySignal(sessionId);
    markRead(sessionId);
  }, [addOptimisticSession, bumpSessionBusySignal, markRead]);
  const clearPendingPromptSession = useCallback((sessionId: string) => {
    patchSessionInCache(sessionId, { runState: "idle", intentText: null });
  }, [patchSessionInCache]);

  const cleanupRejectedFirstSendSession = useCallback((sessionId: string, taskId?: string) =>
    cleanupFailedFirstSendSession({
      sessionId,
      taskId,
      queryClient,
      clearPendingPromptSession,
      clearDraft,
      clearDraftSessionBySessionId,
      clearLastViewedSession,
      clearLastActiveQuickChat,
      invalidateAllSessionQueries,
      invalidateTasks,
    }), [
      clearDraft,
      clearDraftSessionBySessionId,
      clearPendingPromptSession,
      invalidateAllSessionQueries,
      invalidateTasks,
      queryClient,
    ]);

  // Actually create a session on the server (called on first message send)
  const materializeSession = useCallback(async (
    taskId?: string,
    options?: CreateSessionOptions,
  ): Promise<string> => {
    if (taskId) {
      const sessionId = await createTaskSession(taskId, options);
      addPendingPromptSession(sessionId);
      const addSession = (t: Task) =>
        t.id === taskId ? addActiveSessionToTask(t, sessionId) : t;
      updateTaskInQueryCaches(queryClient, taskId, addSession);
      return sessionId;
    } else {
      const sessionId = await createSession(options);
      addPendingPromptSession(sessionId);
      return sessionId;
    }
  }, [addPendingPromptSession, queryClient]);

  const handleStartPromptSession = useCallback(async (
    prompt: string,
    taskId?: string,
    options?: StartPromptSessionOptions,
  ) => {
    const newSessionId = await materializeSession(taskId);
    // Send before navigating so the destination reconnect sees an active stream.
    await sendMaterializedFirstPrompt({
      sessionId: newSessionId,
      prompt,
      onRejected: async () => {
        await cleanupRejectedFirstSendSession(newSessionId, taskId);
        if (options?.navigateOnError === false) {
          return;
        }

        restoreDraft(getDraftComposerKey(taskId), { text: prompt });
        navigate(taskId ? getTaskDraftSessionPath(taskId) : "/sessions/new");
      },
    });
    return newSessionId;
  }, [cleanupRejectedFirstSendSession, materializeSession, navigate, restoreDraft]);

  // Helm's route names no chat, so recording recovery is told whose composer is on screen.
  const voiceComposerKey = helmTalkVisible
    ? helmScreen.focusedId ?? HELM_DRAFT_COMPOSER_KEY
    : activeComposerKey;
  const {
    getJobForComposer,
    startBackgroundVoiceJob,
    retryVoiceJobUpload,
    reviewInstead,
    clearVoiceJobError,
    discardVoiceRecording,
    migrateVoiceRecording,
  } = useBackgroundVoiceJobs({
    activeComposerKey: voiceComposerKey,
    getDraft,
    setDraft,
    setDraftImmediate,
    clearDraft,
    rememberDraftSession,
    clearDraftSession,
    materializeSession,
    navigateToSession,
    refreshSessions: invalidateSessions,
    refreshTasks: () => {
      void invalidateTasks();
    },
    onVoiceSessionActivity: handleVoiceSessionActivity,
    onVoiceSessionSettled: (settled) => {
      handleVoiceSessionSettled(settled);
      const heldToastId = `voice-held-${settled.sessionId}`;
      const { jobId } = settled;
      const failedAway = settled.status === "error" && !!jobId && voiceComposerKey !== settled.sessionId;
      if (settled.status !== "held" && !failedAway) {
        dismissToast(heldToastId);
        return;
      }
      if (jobId && isHeldNoticeClosed(jobId)) return;
      showToast({
        id: heldToastId,
        ...(jobId ? { onClosed: () => rememberHeldNoticeClosed(jobId) } : {}),
        tone: failedAway ? "error" : "info",
        title: "Dictation not sent",
        description: failedAway ? "Open the chat to see what went wrong." : "It's waiting in its chat for you to check.",
        durationMs: 0,
        haptic: false,
        action: {
          label: "Open",
          icon: "open",
          onAction: () => {
            const warning = composerLeaveWarning(document);
            if (warning) {
              updateToast(heldToastId, { description: warning });
              return;
            }
            dismissToast(heldToastId);
            // Read now: tasks may have loaded since, and a task chat's dictation names no task.
            const links = sessionLinksRef.current;
            const session = links.sessions.find((entry) => entry.sessionId === settled.sessionId);
            navigateToSession(settled.sessionId, settled.taskId ?? findTaskForSession(links.tasks, settled.sessionId, session)?.id);
          },
        },
      });
    },
  });

  /** Clear every per-composer store here; session deletion has several entry points. */
  const retireComposer = useCallback((sessionId: string) => {
    clearDraft(sessionId);
    discardVoiceRecording(sessionId);
    clearDraftSessionBySessionId(sessionId);
    clearLastViewedSession(sessionId);
    clearLastActiveQuickChat(sessionId);
  }, [clearDraft, clearDraftSessionBySessionId, discardVoiceRecording]);

  const handleNewTask = async (groupId?: string) => {
    try {
      const task = await createTask("New Task", { groupId });
      queryClient.setQueryData<Task[]>(queryKeys.tasks, (prev) => prev ? [task, ...prev] : [task]);
      navigate(`/tasks/${task.id}/sessions/new`);
    } catch (err) {
      console.error("Failed to create task:", err);
    }
  };

  const handleCreateTaskForWorkItems = useCallback(async (workItems: EnrichedWorkItem[]) => {
    try {
      const task = await createTask("New Task", {
        workItems: workItems.map((workItem) => ({
          workItemId: workItem.id,
          provider: workItem.provider,
        })),
      });
      queryClient.setQueryData<Task[]>(queryKeys.tasks, (current) => [
        task,
        ...(current ?? []).filter((candidate) => candidate.id !== task.id),
      ]);
      queryClient.setQueryData(queryKeys.task(task.id), task);
      navigate(getTaskDraftSessionPath(task.id));
    } catch (error) {
      console.error(`Failed to create task for work items ${workItems.map((workItem) => workItem.id).join(", ")}:`, error);
      throw error;
    }
  }, [navigate, queryClient]);

  const handleUpdateTask = async (
    taskId: string,
    updates: Parameters<typeof patchTask>[1],
  ): Promise<Task | null> => {
    try {
      const updated = await patchTask(taskId, updates);
      setTaskInQueryCaches(queryClient, updated);
      if (updates.status || updates.kind !== undefined || updates.completionAction) {
        // When status, kind, or completion changes, refetch all tasks since ordering can shift
        await queryClient.refetchQueries({ queryKey: queryKeys.tasks });
      }
      return updated;
    } catch (err) {
      console.error("Failed to update task:", err);
      return null;
    }
  };

  const handleReorderTasks = async (taskIds: string[]) => {
    // Optimistic: reorder in cache immediately
    queryClient.setQueryData<Task[]>(queryKeys.tasks, (prev) => {
      if (!prev) return prev;
      const map = new Map(prev.map((t) => [t.id, t]));
      const reordered = taskIds.map((id, i) => {
        const t = map.get(id);
        return t ? { ...t, order: i } : null;
      }).filter(Boolean) as Task[];
      const reorderedIds = new Set(taskIds);
      const rest = prev.filter((t) => !reorderedIds.has(t.id));
      return [...reordered, ...rest];
    });
    taskChangeInvalidator.beginTaskMutation();
    try {
      await reorderTasks(taskIds);
    } catch (err) {
      console.error("Failed to reorder tasks:", err);
      await queryClient.refetchQueries({ queryKey: queryKeys.tasks });
    } finally {
      taskChangeInvalidator.endTaskMutation();
    }
  };

  const [pendingTaskDeletion, setPendingTaskDeletion] = useState<{
    task: Task;
    preview?: TaskDeletionPreview;
    previewError?: string;
    busy?: SessionDisposition;
    actionError?: string;
    /** Keeps polling after a lost response, while the server may still be working. */
    monitoring?: boolean;
  } | null>(null);

  const deletionProgress = useTaskDeletionProgress(
    pendingTaskDeletion?.task.id,
    pendingTaskDeletion?.busy === "delete" || pendingTaskDeletion?.monitoring === true,
    getTaskDeletionPreview,
  );

  const finishTaskDeletion = useCallback(async (taskId: string) => {
    setPendingTaskDeletion(null);
    clearLastActiveTask(taskId);
    navigate("/");
    await Promise.all([invalidateTasks(), invalidateAllSessionQueries()]);
  }, [navigate, invalidateTasks, invalidateAllSessionQueries]);

  // A delete can outlive its HTTP reply; the poll seeing the task gone stands in for that reply.
  useEffect(() => {
    const taskId = pendingTaskDeletion?.task.id;
    if (!taskId || !deletionProgress.taskGone) return;
    void finishTaskDeletion(taskId);
  }, [deletionProgress.taskGone, pendingTaskDeletion?.task.id, finishTaskDeletion]);

  const quietTaskDeletionsRef = useRef(new Set<string>());

  const handleDeleteTask = async (taskId: string) => {
    const task = tasks.find((t) => t.id === taskId);
    if (!task) return;
    if (quietTaskDeletionsRef.current.has(taskId)) return;

    // An unused task skips the dialog; an unsent message counts as use, the server checks the rest.
    const draftKey = getDraftComposerKey(taskId);
    const unsent = getDraft(draftKey);
    const hasUnsentMessage = Boolean(unsent?.text.trim() || unsent?.attachments?.length);
    if (looksUntouched(task) && !hasUnsentMessage) {
      quietTaskDeletionsRef.current.add(taskId);
      try {
        await deleteTask(taskId, { ifUntouched: true });
        clearDraft(draftKey);
        await finishTaskDeletion(taskId);
        return;
      } catch (err) {
        const apiError = err instanceof ApiError ? err : undefined;
        if (apiError?.status === 404) {
          await finishTaskDeletion(taskId);
          return;
        }
        const details = apiError?.details as TaskDeletionErrorBody | undefined;
        if (details?.preview) {
          setPendingTaskDeletion({ task, preview: details.preview });
          return;
        }
        // Anything else falls through to the dialog, which reports what is wrong.
      } finally {
        quietTaskDeletionsRef.current.delete(taskId);
      }
    }

    setPendingTaskDeletion({ task });
    try {
      const preview = await getTaskDeletionPreview(taskId);
      setPendingTaskDeletion((prev) => (prev?.task.id === taskId ? { ...prev, preview } : prev));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setPendingTaskDeletion((prev) =>
        prev?.task.id === taskId ? { ...prev, previewError: message } : prev);
    }
  };

  const handleConfirmTaskDeletion = async (sessionDisposition: SessionDisposition) => {
    const pending = pendingTaskDeletion;
    if (!pending) return;
    const taskId = pending.task.id;
    setPendingTaskDeletion({ ...pending, busy: sessionDisposition, actionError: undefined });
    try {
      await deleteTask(taskId, { sessionDisposition, fingerprint: pending.preview?.fingerprint });
      await finishTaskDeletion(taskId);
    } catch (err) {
      console.error("Failed to delete task:", err);
      const apiError = err instanceof ApiError ? err : undefined;
      const details = apiError?.details as TaskDeletionErrorBody | undefined;
      const message = details?.message ?? (err instanceof Error ? err.message : String(err));
      // A lost response or run in flight may still be deleting: keep polling. Retry is safe.
      const stillRunning = apiError === undefined || details?.error === "deletion_in_progress";
      setPendingTaskDeletion((prev) => prev && prev.task.id === taskId
        ? {
          ...prev,
          busy: undefined,
          monitoring: stillRunning,
          actionError: message,
          preview: details?.preview ?? prev.preview,
        }
        : prev);
      await Promise.all([invalidateTasks(), invalidateAllSessionQueries()]);
    }
  };

  // ── Task Group handlers ─────────────────────────────────────────

  const handleCreateGroup = async (name: string, color?: string) => {
    try {
      const group = await createTaskGroup(name, color);
      queryClient.setQueryData<TaskGroup[]>(queryKeys.taskGroups, (prev) =>
        prev ? [...prev, group] : [group],
      );
      return group;
    } catch (err) {
      console.error("Failed to create group:", err);
      return null;
    }
  };

  const handleUpdateGroup = async (groupId: string, updates: Partial<Pick<TaskGroup, "name" | "color" | "collapsed" | "notes">>) => {
    try {
      const updated = await patchTaskGroup(groupId, updates);
      queryClient.setQueryData<TaskGroup[]>(queryKeys.taskGroups, (prev) =>
        prev?.map((g) => (g.id === groupId ? updated : g)),
      );
    } catch (err) {
      console.error("Failed to update group:", err);
    }
  };

  const handleDeleteGroup = async (groupId: string) => {
    try {
      await deleteTaskGroup(groupId);
      queryClient.setQueryData<TaskGroup[]>(queryKeys.taskGroups, (prev) =>
        prev?.filter((g) => g.id !== groupId),
      );
      // Tasks in this group become ungrouped — refetch
      await queryClient.refetchQueries({ queryKey: queryKeys.tasks });
    } catch (err) {
      console.error("Failed to delete group:", err);
    }
  };

  const handleReorderGroups = async (groupIds: string[]) => {
    // Optimistic update
    queryClient.setQueryData<TaskGroup[]>(queryKeys.taskGroups, (prev) => {
      if (!prev) return prev;
      const map = new Map(prev.map((g) => [g.id, g]));
      const reordered = groupIds.map((id, i) => {
        const g = map.get(id);
        return g ? { ...g, order: i } : null;
      }).filter(Boolean) as TaskGroup[];
      const reorderedIds = new Set(groupIds);
      const rest = prev.filter((g) => !reorderedIds.has(g.id));
      return [...reordered, ...rest];
    });
    try {
      await reorderTaskGroups(groupIds);
    } catch (err) {
      console.error("Failed to reorder groups:", err);
      await queryClient.refetchQueries({ queryKey: queryKeys.taskGroups });
    }
  };

  const handleMoveTaskToGroup = async (taskId: string, groupId: string | undefined) => {
    // Optimistic update
    updateTaskInQueryCaches(queryClient, taskId, (task) => ({ ...task, groupId }));
    taskChangeInvalidator.beginTaskMutation();
    try {
      await patchTask(taskId, { groupId: groupId ?? "" });
    } catch (err) {
      console.error("Failed to move task to group:", err);
      await queryClient.refetchQueries({ queryKey: queryKeys.tasks });
    } finally {
      taskChangeInvalidator.endTaskMutation();
    }
  };

  const dismissTaskCompletionFeedback = useCallback((taskId: string) => {
    setTaskCompletionFeedback((current) => (current?.taskId === taskId ? null : current));
    dismissToast(`task-completion-${taskId}`);
  }, [dismissToast]);

  const handleUndoTaskCompletion = useCallback(async (feedback: TaskCompletionFeedback) => {
    const updated = await handleUpdateTask(feedback.taskId, {
      status: feedback.previousStatus,
    });
    if (updated) {
      dismissTaskCompletionFeedback(feedback.taskId);
    } else {
      showToast({
        tone: "error",
        title: `Could not reopen ${feedback.taskTitle}`,
        description: "The task could not be reopened. Try again from the task panel.",
      });
      dismissToast(`task-completion-${feedback.taskId}`);
    }
  }, [dismissTaskCompletionFeedback, dismissToast, handleUpdateTask, showToast]);

  // handleUpdateTask changes every render; a ref keeps the toast effect from resetting its timer.
  const undoTaskCompletionRef = useRef(handleUndoTaskCompletion);
  useEffect(() => {
    undoTaskCompletionRef.current = handleUndoTaskCompletion;
  });

  useEffect(() => {
    if (!taskCompletionFeedback) return;
    showToast(createTaskCompletionToast(
      taskCompletionFeedback,
      () => undoTaskCompletionRef.current(taskCompletionFeedback),
    ));
  }, [taskCompletionFeedback, showToast]);

  const handleMoveAndReorder = async (taskId: string, groupId: string | undefined, taskIds: string[]) => {
    updateTaskInQueryCaches(queryClient, taskId, (task) => ({ ...task, groupId }));
    queryClient.setQueryData<Task[]>(queryKeys.tasks, (prev) => {
      if (!prev) return prev;
      const map = new Map(prev.map((t) => [t.id, t]));
      const reordered = taskIds.map((id, i) => {
        const t = map.get(id);
        return t ? { ...t, order: i } : null;
      }).filter(Boolean) as Task[];
      const reorderedIds = new Set(taskIds);
      const rest = prev.filter((t) => !reorderedIds.has(t.id));
      return [...reordered, ...rest];
    });
    taskChangeInvalidator.beginTaskMutation();
    try {
      await patchTask(taskId, { groupId: groupId ?? "" });
      await reorderTasks(taskIds);
    } catch (err) {
      console.error("Failed to move and reorder:", err);
      await queryClient.refetchQueries({ queryKey: queryKeys.tasks });
    } finally {
      taskChangeInvalidator.endTaskMutation();
    }
  };

  // ── Tag handlers ────────────────────────────────────────────────

  const handleSetTaskTags = async (taskId: string, tagIds: string[]) => {
    try {
      const tags = await setTaskTags(taskId, tagIds);
      updateTaskInQueryCaches(queryClient, taskId, (task) => ({ ...task, tags }));
    } catch (err) {
      console.error("Failed to set task tags:", err);
    }
  };

  const handleSetGroupTags = async (groupId: string, tagIds: string[]) => {
    try {
      const tags = await setGroupTags(groupId, tagIds);
      queryClient.setQueryData<TaskGroup[]>(queryKeys.taskGroups, (prev) =>
        prev?.map((g) => (g.id === groupId ? { ...g, tags } : g)),
      );
    } catch (err) {
      console.error("Failed to set group tags:", err);
    }
  };

  const handleArchiveSession = async (sessionId: string, archived: boolean) => {
    const nextId = archived && activeSessionId === sessionId ? getNextSessionId(sessionId) : null;
    // Animate out before removing
    setExitingIds((prev) => new Set(prev).add(sessionId));
    if (archived && activeSessionId === sessionId) {
      if (nextId) {
        navigate(activeTaskId ? `/tasks/${activeTaskId}/sessions/${nextId}` : `/sessions/${nextId}`);
      } else if (activeTaskId) {
        navigate(`/tasks/${activeTaskId}`);
      } else {
        navigate("/");
      }
    }
    await new Promise((r) => setTimeout(r, EXIT_ANIM_MS));
    setArchivingIds((prev) => new Set(prev).add(sessionId));
    try {
      await patchSession(sessionId, { archived });
      if (archived && helmPins.has(sessionId)) void refreshHelmPins();
      trackArchiveTransition(sessionId, archived);
      patchSessionInCache(sessionId, {
        archived,
        archivedAt: archived ? new Date().toISOString() : undefined,
      });
      await invalidateAllSessionQueries();
    } catch (err) {
      showToast({
        tone: "error",
        title: archived ? "Could not archive chat" : "Could not unarchive chat",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setArchivingIds((prev) => {
        const next = new Set(prev);
        next.delete(sessionId);
        return next;
      });
      setExitingIds((prev) => {
        const next = new Set(prev);
        next.delete(sessionId);
        return next;
      });
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    retireComposer(sessionId);
    const nextId = activeSessionId === sessionId ? getNextSessionId(sessionId) : null;
    // Animate out before removing
    setExitingIds((prev) => new Set(prev).add(sessionId));
    if (activeSessionId === sessionId) {
      if (nextId) {
        navigate(activeTaskId ? `/tasks/${activeTaskId}/sessions/${nextId}` : `/sessions/${nextId}`);
      } else if (activeTaskId) {
        navigate(`/tasks/${activeTaskId}`);
      } else {
        navigate("/");
      }
    }
    await new Promise((r) => setTimeout(r, EXIT_ANIM_MS));
    try {
      await deleteSession(sessionId);
      await Promise.all([invalidateAllSessionQueries(), invalidateTasks()]);
    } catch (err) {
      console.error("Failed to delete session:", err);
    } finally {
      setExitingIds((prev) => {
        const next = new Set(prev);
        next.delete(sessionId);
        return next;
      });
    }
  };

  const handleForkSession = async (sessionId: string, opts?: ForkSessionOptions, taskId?: string) => {
    const linkedTaskId = opts?.targetTaskId !== undefined
      ? (opts.targetTaskId ?? undefined)
      : (taskId ?? findTaskForSession(tasks, sessionId, sessions.find((s) => s.sessionId === sessionId))?.id);
    try {
      const accepted = await startSessionFork(sessionId, opts);
      const toastId = `session-fork-${accepted.job.id}`;
      showToast({
        id: toastId,
        tone: "info",
        title: accepted.reused ? "Fork already in progress" : "Creating fork in background",
        description: "Large sessions take a while; you can keep working meanwhile.",
        loading: true,
        durationMs: 0,
      });

      if (monitoredForkJobIdsRef.current.has(accepted.job.id)) return;
      monitoredForkJobIdsRef.current.add(accepted.job.id);
      void waitForSessionFork(accepted.job.id, accepted.job)
        .then((completed) => {
          if (completed.status === "failed" || !completed.sessionId) {
            throw new Error(completed.error ?? "Session fork failed");
          }

          const newId = completed.sessionId;
          addOptimisticSession(newId, { summary: opts?.toEventId ? "Fork from session" : "Fork of session" });
          if (linkedTaskId) linkOptimisticTaskSession(linkedTaskId, newId);
          void Promise.all([invalidateAllSessionQueries(), invalidateTasks()]).catch((error) => {
            console.error("Failed to refresh sessions after fork:", error);
          });

          const destination = linkedTaskId
            ? `/tasks/${linkedTaskId}/sessions/${newId}`
            : `/sessions/${newId}`;
          showToast({
            id: toastId,
            tone: "success",
            title: "Fork ready",
            description: "The new session is ready when you are.",
            durationMs: 15_000,
            action: {
              label: "Open fork",
              icon: "open",
              onAction: () => {
                navigate(destination);
                dismissToast(toastId);
              },
            },
          });
        })
        .catch((error) => {
          const statusUnavailable = error instanceof ApiError && error.status === 404;
          console.error(statusUnavailable ? "Lost session fork status:" : "Failed to finish session fork:", error);
          showToast({
            id: toastId,
            tone: statusUnavailable ? "info" : "error",
            title: statusUnavailable ? "Fork status unavailable" : "Fork failed",
            description: statusUnavailable
              ? "The server stopped tracking this background fork. Check Sessions before trying again."
              : error instanceof Error ? error.message : String(error),
            footnote: statusUnavailable
              ? "The fork may still have completed."
              : "The original session was not changed.",
            durationMs: statusUnavailable ? 0 : 12_000,
          });
        })
        .finally(() => {
          monitoredForkJobIdsRef.current.delete(accepted.job.id);
        });
    } catch (err) {
      console.error("Failed to start session fork:", err);
      showToast({
        tone: "error",
        title: "Could not start fork",
        description: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  };

  const handleReloadSession = async (sessionId: string) => {
    try {
      await reloadSession(sessionId);
      void queryClient.invalidateQueries({ queryKey: queryKeys.mcpStatus(sessionId), exact: true });
      setSessionReloadSignals((prev) => ({
        ...prev,
        [sessionId]: (prev[sessionId] ?? 0) + 1,
      }));
    } catch (err) {
      console.error("Failed to reload session MCPs:", err);
    }
  };

  const handleResumeTask = async (taskId: string, sessionId?: string) => {
    if (sessionId) {
      navigate(`/tasks/${taskId}/sessions/${sessionId}`);
    } else {
      await handleNewSession(taskId);
    }
  };

  const handleLinkToTask = async (sessionId: string, taskId: string) => {
    await setSessionContext(sessionId, { taskId });
    await Promise.all([
      invalidateTasks(),
      invalidateAllSessionQueries(),
      queryClient.invalidateQueries({ queryKey: helmStateQueryKey }),
      refreshHelmPins(),
    ]);
    // Update URL to reflect the new task context
    if (activeSessionId === sessionId) {
      navigate(`/tasks/${taskId}/sessions/${sessionId}`, { replace: true });
    }
  };

  // ── Bulk actions for quick chats ──────────────────────────────
  const handleMarkAllRead = useCallback(() => {
    const unreadIds = globalSessions
      .filter((s) => !s.archived && isUnread(s.sessionId, getSessionActivityTime(s)))
      .map((s) => s.sessionId);
    if (unreadIds.length === 0) return;
    // Mark each read locally (instant UI update)
    for (const id of unreadIds) {
      const session = globalSessions.find((s) => s.sessionId === id);
      markRead(id, session ? getSessionActivityTime(session) : undefined);
    }
    // Batch sync to server
    batchSessionAction("markRead", unreadIds).catch(() => {});
  }, [globalSessions, isUnread, markRead]);

  const handleBulkAction = useCallback(async (action: import("./api").BatchAction, sessionIds: string[]) => {
    if (sessionIds.length === 0) return;

    // If active session is in the set and we're archiving/deleting, navigate to best fallback
    if ((action === "archive" || action === "delete") && activeSessionId && sessionIds.includes(activeSessionId)) {
      const bulkSet = new Set(sessionIds);
      const nextId = (() => {
        // Find the next sibling session not in the bulk set
        const pool = activeTaskId
          ? sessions.filter((s) => !s.archived && selectedTask?.activeSessionIds.includes(s.sessionId))
          : globalSessions.filter((s) => !s.archived);
        const remaining = pool.filter((s) => !bulkSet.has(s.sessionId));
        return remaining.length > 0 ? remaining[remaining.length - 1].sessionId : null;
      })();
      if (nextId) {
        navigate(activeTaskId ? `/tasks/${activeTaskId}/sessions/${nextId}` : `/sessions/${nextId}`);
      } else if (activeTaskId) {
        navigate(`/tasks/${activeTaskId}`);
      } else {
        navigate("/");
      }
    }

    if (action === "markRead") {
      for (const id of sessionIds) {
        const session = sessions.find((s) => s.sessionId === id);
        markRead(id, session ? getSessionActivityTime(session) : undefined);
      }
    }

    if (action === "archive") {
      // Animate out
      setExitingIds((prev) => {
        const next = new Set(prev);
        for (const id of sessionIds) next.add(id);
        return next;
      });
      await new Promise((r) => setTimeout(r, EXIT_ANIM_MS));
      setArchivingIds((prev) => {
        const next = new Set(prev);
        for (const id of sessionIds) next.add(id);
        return next;
      });
    }

    if (action === "delete") {
      for (const id of sessionIds) {
        retireComposer(id);
      }
      setExitingIds((prev) => {
        const next = new Set(prev);
        for (const id of sessionIds) next.add(id);
        return next;
      });
      await new Promise((r) => setTimeout(r, EXIT_ANIM_MS));
    }

    try {
      const result = await batchSessionAction(action, sessionIds);
      if (action === "archive" || action === "unarchive") {
        const successfulIds = getSuccessfulBatchSessionIds(sessionIds, result.errors);
        trackArchiveTransitions(successfulIds, action === "archive");
        patchSessionsInCache(successfulIds, {
          archived: action === "archive",
          archivedAt: action === "archive" ? new Date().toISOString() : undefined,
        });
      }
      if (Object.keys(result.errors).length > 0) {
        console.error(`Bulk ${action} partially failed:`, result.errors);
      }
      await Promise.all([invalidateAllSessionQueries(), invalidateTasks()]);
    } catch (err) {
      console.error(`Bulk ${action} failed:`, err);
    } finally {
      setArchivingIds((prev) => {
        const next = new Set(prev);
        for (const id of sessionIds) next.delete(id);
        return next;
      });
      setExitingIds((prev) => {
        const next = new Set(prev);
        for (const id of sessionIds) next.delete(id);
        return next;
      });
    }
  }, [activeSessionId, activeTaskId, selectedTask, sessions, globalSessions, navigate, markRead, retireComposer, patchSessionsInCache, trackArchiveTransitions, invalidateAllSessionQueries, invalidateTasks]);

  // ── Mobile (< md): stacked full-screen views; the route picks the level shown ──

  const isMobileRoute = {
    dashboard: mobileRouteMeta.route === "dashboard",
    taskList: mobileRouteMeta.route === "task-list" || mobileRouteMeta.route === "chat-list",
    taskDashboard: mobileRouteMeta.route === "task-dashboard" || mobileRouteMeta.route === "task-cockpit",
    taskPanel: mobileRouteMeta.route === "task-session",
    chat: mobileRouteMeta.route === "task-session" || mobileRouteMeta.route === "quick-chat",
    settings: mobileRouteMeta.route === "settings",
    usage: mobileRouteMeta.route === "usage",
    docs: mobileRouteMeta.route === "docs-root" || mobileRouteMeta.route === "docs-detail",
    search: location.pathname === "/search",
    helm: mobileRouteMeta.route === "helm",
    calendar: mobileRouteMeta.route === "calendar",
  };

  const calendarScreen = <CalendarScreen phone={isMobile} lifted={!!homeBehind} entry={calendarEntry} onSelectTask={handleSelectTask} tasks={tasks} />;
  const helmTalk = (
    <Suspense fallback={<div className="flex flex-1 items-center justify-center text-sm text-text-muted">Loading Helm…</div>}>
      <HelmView
        sessions={activeSessions}
        onPendingTaskPin={setPendingTaskPin}
        onArchiveSession={handleArchiveSession}
        onDeleteSession={handleDeleteSession}
        onForkChat={(id, taskId) => handleForkSession(id, undefined, taskId)}
        onReloadSession={handleReloadSession}
        onMarkUnread={markUnreadAndHold}
        isUnread={isUnread}
        onLinkToTask={handleLinkToTask}
        onTasksChanged={invalidateTasks}
        onSelectChats={(chat, taskId) => {
          if (!activeSessions.includes(chat)) {
            queryClient.setQueryData<Session[]>(queryKeys.sessions({ includeArchived: false }), list =>
              list && !list.some(row => row.sessionId === chat.sessionId) ? [chat, ...list] : list);
          }
          if (!taskId && !isMobile) setRailExpanded(true);
          navigate(taskId ? `/tasks/${taskId}` : "/chats", { state: { selectChatId: chat.sessionId } });
        }}
        exitingIds={exitingIds}
        tasks={tasks}
        externallyInUse={externallyInUseSessionIds}
        onMessageSent={handleMessageSent}
        getDraft={getDraft}
        setDraft={setDraft}
        clearDraft={clearDraft}
        readDraft={readDraft}
        releaseDraft={releaseDraft}
        restoreDraft={restoreDraft}
        getVoiceJob={getJobForComposer}
        startBackgroundVoiceJob={startBackgroundVoiceJob}
        retryVoiceJobUpload={retryVoiceJobUpload}
        reviewVoiceJob={reviewInstead}
        clearVoiceJobError={clearVoiceJobError}
        discardVoiceRecording={discardVoiceRecording}
        sessionReloadSignals={sessionReloadSignals}
        sessionBusySignals={sessionBusySignals}
        sessionHistorySignals={sessionHistorySignals}
        onSessionHistoryChanged={bumpSessionHistorySignal}
        onRenderedReadThrough={rememberRenderedReadThrough}
        isReplyUnread={readStateHydrated ? isHelmConversationUnread : undefined}
      />
    </Suspense>
  );
  const openResetTargetSession = useCallback((targetSessionId: string, targetTaskId?: string | null) => {
    if (isHelmRoute && helmIds.has(targetSessionId)) {
      navigate(`/helm?c=${encodeURIComponent(targetSessionId)}`);
      return;
    }
    navigate(
      targetTaskId
        ? `/tasks/${targetTaskId}/sessions/${targetSessionId}`
        : `/sessions/${targetSessionId}`,
    );
  }, [helmIds, isHelmRoute, navigate]);
  const visibleResetSessionId = isHelmRoute ? (homeSearch.get("c") ?? null) : activeSessionId;

  return (
    <SessionResetJobsProvider
      activeSessionId={visibleResetSessionId}
      onOpenSession={openResetTargetSession}
      onCompactCompleted={bumpSessionHistorySignal}
      bridgeRef={resetJobsBridgeRef}
    >
    <StandaloneResetCompletionEffect
      activeSessionId={isHelmRoute ? null : activeSessionId}
      onNavigate={(nextSessionId, nextTaskId) => {
        navigate(
          nextTaskId
            ? `/tasks/${nextTaskId}/sessions/${nextSessionId}`
            : `/sessions/${nextSessionId}`,
        );
      }}
    />
    <BridgeReferenceContext.Provider value={bridgeReferenceContext}>
    <div
      inert={searchOpen || undefined}
      className={cx(DS.surface.canvas, "flex h-dvh flex-col text-text-primary")}
      style={{ paddingTop: "env(safe-area-inset-top)" }}
    >
      {restartNotice && (
        <RestartNotice
          notice={restartNotice}
          waitingSessionTitles={restartNotice.kind === "waiting"
            ? restartNotice.sessionIds.map((id) => sessions.find((session) => session.sessionId === id)?.summary ?? id.slice(0, 8))
            : undefined}
          reloadHeld={restartReloadHeld}
          restartingNow={restartNow.isPending}
          error={restartNow.error instanceof Error ? `Restart failed: ${restartNow.error.message}` : null}
          onRestartNow={() => {
            // copy-ok: confirms a destructive action
            if (window.confirm("Restart now?\n\nRunning sessions stop and pick up where they left off once the Bridge is back.")) {
              restartNow.mutate({ force: true, resume: true });
            }
          }}
          onReload={() => window.location.reload()}
        />
      )}
      {backendStatusBanner.banner && (
        <BackendStatusBanner
          banner={backendStatusBanner.banner}
          onDismiss={() => setBackendStatusBanner((prev) => reduceBackendStatusBannerState(prev, { type: "dismiss" }))}
        />
      )}

      {/* Row wrapper: TaskRail + sidebar + main content fill space above mobile nav */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
      {/* ── Task Rail (desktop only) ──────────────────────── */}
      <TaskRail
        tasks={tasks}
        taskGroups={taskGroups}
        activeTaskId={activeTaskId}
        onSelectTask={handleSelectTask}
        onNewTask={handleNewTask}
        isQuickChatsActive={quickChatsMode && !activeTaskId}
        onGoHome={handleOpenDashboard}
        onOpenCalendar={handleOpenCalendar}
        isCalendarActive={location.pathname === "/calendar"}
        onOpenSettings={handleOpenSettings}
        onOpenDocs={handleOpenDocs}
        onOpenSearch={() => navigate(`/search?from=${encodeURIComponent(`${location.pathname}${location.search}`)}`)}
        isDocsActive={isDocsActive}
        isDashboardActive={isDashboardActive || isHelmRoute || location.pathname === "/helm/memory"}
        homeMark={homeMark}
        expanded={railExpanded}
        onToggleExpanded={() => setRailExpanded((v) => !v)}
        sessions={sessions}
        isUnread={isUnread}
        readStateReady={readStateHydrated}
        readStateError={readStateError ?? undefined}
        sessionSource={taskSessionSource}
        markRead={markRead}
        onUpdateTask={handleUpdateTask}
        onDeleteTask={handleDeleteTask}
        onReorderTasks={handleReorderTasks}
        onCreateGroup={handleCreateGroup}
        onUpdateGroup={handleUpdateGroup}
        onDeleteGroup={handleDeleteGroup}
        onReorderGroups={handleReorderGroups}
        onSetGroupTags={handleSetGroupTags}
        onMoveTaskToGroup={handleMoveTaskToGroup}
        onMoveAndReorder={handleMoveAndReorder}
        orphanSessions={globalSessions}
        activeSessionId={activeSessionId}
        onSelectSession={(id) => navigate(`/sessions/${id}`)}
        onNewQuickChat={handleNewQuickChat}
        onArchiveSession={handleArchiveSession}
        onDeleteSession={handleDeleteSession}
        onForkSession={handleForkSession}
        onReloadSession={handleReloadSession}
        onLinkToTask={handleLinkToTask}
        onMarkUnread={markUnreadAndHold}
        onMarkAllQuickChatsRead={handleMarkAllRead}
        onRequestArchived={requestArchivedSessions}
        archivedLoaded={archivedLoaded}
        archivedLoading={archivedLoading}
        archivingIds={archivingIds}
        exitingIds={exitingIds}
        hasDraft={hasDraft}
        onBulkAction={handleBulkAction}
        onRailTabChange={handleRailTabChange}
      />

      {/* ── Task panel (desktop: task chats and overview) / task list (mobile, at / only) ── */}
      {(() => {
        const showDesktopPanel = !!selectedTask
          && !!activeTaskId
          && (!!activeSessionId || mobileRouteMeta.route === "task-dashboard");
        const showMobileTaskList = isMobileRoute.taskList;
        const showOuterContainer = showDesktopPanel || showMobileTaskList;
        return showOuterContainer ? (
          <div className={`
            md:shrink-0 min-w-0 min-h-0 overflow-hidden
            ${showMobileTaskList ? "flex flex-1 md:flex-none" : "hidden md:flex"}
          `.trim()}>
            {/* Mobile task list — full screen at / */}
            {showMobileTaskList && (
              <div className="md:hidden min-w-0 min-h-0 flex flex-col flex-1">
                <MobileTaskListView
                  tasks={tasks}
                  activeTaskId={activeTaskId}
                  onSelectTask={handleSelectTask}
                  onNewTask={handleNewTask}
                  sessions={sessions}
                  isUnread={isUnread}
                  readStateReady={readStateHydrated}
                  readStateError={readStateError ?? undefined}
                  sessionSource={taskSessionSource}
                  markRead={markRead}
                  onUpdateTask={handleUpdateTask}
                  onDeleteTask={handleDeleteTask}
                  onReorderTasks={handleReorderTasks}
                  quickChatsMode={quickChatsMode}
                  taskAttention={mobileTaskAttention}
                  chatAttention={mobileChatAttention}
                  onSelectWorkSegment={handleSelectMobileWorkSegment}
                  taskGroups={taskGroups}
                  onMoveTaskToGroup={handleMoveTaskToGroup}
                  onMoveAndReorder={handleMoveAndReorder}
                  onCreateGroup={handleCreateGroup}
                  onUpdateGroup={handleUpdateGroup}
                  onDeleteGroup={handleDeleteGroup}
                  onReorderGroups={handleReorderGroups}
                  orphanSessions={globalSessions}
                  activeSessionId={activeSessionId}
                  onSelectSession={(id) => navigate(`/sessions/${id}`)}
                  onNewQuickChat={handleNewQuickChat}
                  onArchiveSession={handleArchiveSession}
                  archivingIds={archivingIds}
                  exitingIds={exitingIds}
                  allTasks={tasks}
                  onLinkToTask={handleLinkToTask}
                  onDeleteSession={handleDeleteSession}
                  onForkSession={handleForkSession}
                  onReloadSession={handleReloadSession}
                  markUnread={markUnreadAndHold}
                  onRefresh={async () => { await Promise.all([invalidateTasks(), invalidateAllSessionQueries(), invalidateTaskGroups()]); }}
                  onOpenSearch={() => navigate(`/search?from=${encodeURIComponent(`${location.pathname}${location.search}`)}`)}
                  hasDraft={hasDraft}
                  onMarkAllRead={handleMarkAllRead}
                  onBulkAction={handleBulkAction}
                  onRequestArchived={requestArchivedSessions}
                  archivedLoaded={archivedLoaded}
                  archivedLoading={archivedLoading}
                  scrollRestoration={mobileTaskListScrollRestoration}
                />
              </div>
            )}

            {/* Desktop panel (only when inside a session or quick chats) */}
            {showDesktopPanel && (
              <div
                className="relative hidden md:flex md:shrink-0 min-w-0 min-h-0 border-r border-border bg-bg-secondary"
                style={{ width: taskPanelWidth }}
              >
                <PaneResizeHandle
                  label="Resize task panel"
                  width={taskPanelWidth}
                  minWidth={taskPanelPane.minWidth}
                  maxWidth={taskPanelMaxWidth}
                  defaultWidth={Math.min(taskPanelPane.defaultWidth, taskPanelMaxWidth)}
                  onResize={(width) => taskPanelPane.setWidth(Math.min(width, taskPanelMaxWidth))}
                />
                <TaskPanel
                  task={selectedTask}
                  taskGroups={taskGroups}
                  sessions={sessions}
                  activeSessionId={activeSessionId}
                  onSelectSession={handleSelectSession}
                  onNewSession={handleNewSession}
                  onStartSuggestedChat={handleStartSuggestedChat}
                  onUpdateTask={handleUpdateTask}
                  onTasksChanged={invalidateTasks}
                  isUnread={isUnread}
                  readStateReady={readStateHydrated}
                  readStateError={readStateError ?? undefined}
                  sessionSource={taskSessionSource}
                  onArchiveSession={handleArchiveSession}
                  archivingIds={archivingIds}
                  exitingIds={exitingIds}
                  tasks={tasks}
                  onLinkToTask={handleLinkToTask}
                  onDeleteTask={handleDeleteTask}
                  onDeleteSession={handleDeleteSession}
                  onForkSession={handleForkSession}
                  onReloadSession={handleReloadSession}
                  onMarkUnread={markUnreadAndHold}
                  hasDraft={hasDraft}
                  onMoveTaskToGroup={handleMoveTaskToGroup}
                  onRefresh={async () => { await Promise.all([invalidateTasks(), invalidateAllSessionQueries(), invalidateTaskGroups()]); }}
                  onViewDashboard={(taskId) => navigate(`/tasks/${taskId}/overview`)}
                  onMarkAllRead={handleMarkAllRead}
                  onBulkAction={handleBulkAction}
                  onSetTaskTags={handleSetTaskTags}
                />
              </div>
            )}
          </div>
        ) : null;
      })()}

      {/* ── Main content area ─────────────────────────────── */}
      <div className={`
        flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden
        ${/* Desktop: always visible */""}
        ${/* Mobile: visible for chat, settings, usage, and task dashboard */""}
        ${isMobileRoute.dashboard || isMobileRoute.chat || isMobileRoute.settings || isMobileRoute.usage || isMobileRoute.taskDashboard || isMobileRoute.docs || isMobileRoute.search || isMobileRoute.helm || isMobileRoute.calendar ? "flex" : "hidden md:flex"}
      `.trim()}>
        {mobileRouteMeta.showSharedHeader && (
          <MobileDetailHeader
            onBack={handleMobileUp}
            upLabel={mobileRouteMeta.upTarget?.label}
            title={mobileRouteMeta.detailHeader?.title
              ?? (mobileRouteMeta.route === "task-session" || mobileRouteMeta.route === "quick-chat"
                ? mobileRouteMeta.isDraft ? "New chat" : sessionLabel || "Chat"
                : undefined)}
            metadata={mobileRouteMeta.detailHeader?.metadata}
          />
        )}

        <main className={cx("flex-1 flex flex-col min-h-0", homeBehind && "relative")}>
          <div className="contents" inert={homeBehind ? true : undefined} aria-hidden={homeBehind ? true : undefined}>
          <Routes location={homeBehind ?? location}>
            <Route
              index
              element={
                <Dashboard
                  onSelectTask={handleSelectTask}
                  onCreateTaskForWorkItems={handleCreateTaskForWorkItems}
                  onSelectSession={navigateToSession}
                  onStartPromptSession={handleStartPromptSession}
                  tasks={tasks}
                  taskGroups={taskGroups}
                  helmTalk={helmTalk}
                />
              }
            />
            <Route
              path="dashboard"
              element={<FocusDashboardRedirect />}
            />
            <Route
              path="dashboard/home"
              element={
                <Dashboard
                  onSelectTask={handleSelectTask}
                  onCreateTaskForWorkItems={handleCreateTaskForWorkItems}
                  onSelectSession={navigateToSession}
                  onStartPromptSession={handleStartPromptSession}
                  tasks={tasks}
                  taskGroups={taskGroups}
                  helmTalk={helmTalk}
                  scrollRestoration={mobileDashboardScrollRestoration}
                />
              }
            />
            <Route path="dashboard/focus" element={<FocusDashboardRedirect />} />
            <Route path="dashboard/archive" element={<FocusDashboardRedirect />} />
            <Route
              path="dashboard/checklist"
              element={<FocusDashboardRedirect />}
            />
            <Route
              path="dashboard/feed"
              element={<FocusDashboardRedirect />}
            />
            <Route
              path="dashboard/work-map"
              element={
                <Dashboard
                  onSelectTask={handleSelectTask}
                  onCreateTaskForWorkItems={handleCreateTaskForWorkItems}
                  onSelectSession={navigateToSession}
                  onStartPromptSession={handleStartPromptSession}
                  tasks={tasks}
                  taskGroups={taskGroups}
                  scrollRestoration={mobileDashboardScrollRestoration}
                />
              }
            />
            <Route
              path="chats"
              element={
                <div className="flex-1 flex items-center justify-center text-text-muted text-sm">
                  Select a chat or start a new one
                </div>
              }
            />
            <Route
              path="tasks/:taskId"
              element={
                selectedTask ? (
                  <TaskPanel
                    task={selectedTask}
                    taskGroups={taskGroups}
                    sessions={sessions}
                    activeSessionId={activeSessionId}
                    onSelectSession={handleSelectSession}
                    onNewSession={handleNewSession}
                    onStartSuggestedChat={handleStartSuggestedChat}
                    onUpdateTask={handleUpdateTask}
                    onTasksChanged={invalidateTasks}
                    isUnread={isUnread}
                    readStateReady={readStateHydrated}
                    readStateError={readStateError ?? undefined}
                    sessionSource={taskSessionSource}
                    onArchiveSession={handleArchiveSession}
                    archivingIds={archivingIds}
                    exitingIds={exitingIds}
                    tasks={tasks}
                    onLinkToTask={handleLinkToTask}
                    onDeleteTask={handleDeleteTask}
                    onDeleteSession={handleDeleteSession}
                    onForkSession={handleForkSession}
                    onReloadSession={handleReloadSession}
                    onMarkUnread={markUnreadAndHold}
                    hasDraft={hasDraft}
                    onMoveTaskToGroup={handleMoveTaskToGroup}
                    onRefresh={async () => { await Promise.all([invalidateTasks(), invalidateAllSessionQueries(), invalidateTaskGroups()]); }}
                    onViewDashboard={(taskId) => navigate(`/tasks/${taskId}/overview`)}
                    onMarkAllRead={handleMarkAllRead}
                    onBulkAction={handleBulkAction}
                    onSetTaskTags={handleSetTaskTags}
                    scrollRestoration={mobileTaskCockpitScrollRestoration}
                  />
                ) : taskNotFound ? (
                  <div className="flex-1 flex flex-col items-center justify-center gap-3">
                    <div className="text-text-muted text-sm">Task not found</div>
                    <button
                      onClick={() => navigate("/")}
                      className="hidden text-xs text-accent hover:text-accent-hover md:inline-block"
                    >
                      ← Back to Home
                    </button>
                  </div>
                ) : (
                  <TaskPanelRouteSkeleton />
                )
              }
            />
            <Route
              path="tasks/:taskId/sessions/:sessionId"
              element={
                <SessionRoute
                  onStartSuggestedChat={handleStartSuggestedChat}
                  tasks={tasks}
                  sessions={sessions}
                  onSessionHistoryChanged={bumpSessionHistorySignal}
                  onMessageSent={handleMessageSent}
                  onRenderedReadThrough={rememberRenderedReadThrough}
                  getDraft={getDraft}
                  getDraftSession={getDraftSession}
                  setDraft={setDraft}
                  setDraftLaunchOptions={setDraftLaunchOptions}
                  clearDraft={clearDraft}
                  readDraft={readDraft}
                  releaseDraft={releaseDraft}
                  restoreDraft={restoreDraft}
                  clearDraftSession={clearDraftSession}
                  clearDraftSessionBySessionId={clearDraftSessionBySessionId}
                  materializeSession={materializeSession}
                  cleanupFailedFirstSendSession={cleanupRejectedFirstSendSession}
                  getVoiceJob={getJobForComposer}
                  startBackgroundVoiceJob={startBackgroundVoiceJob}
                  retryVoiceJobUpload={retryVoiceJobUpload}
                  reviewVoiceJob={reviewInstead}
                  clearVoiceJobError={clearVoiceJobError}
                  discardVoiceRecording={discardVoiceRecording}
                  migrateVoiceRecording={migrateVoiceRecording}
                  sessionReloadSignals={sessionReloadSignals}
                  sessionBusySignals={sessionBusySignals}
                  onForkSession={handleForkSession}
                  sessionHistorySignals={sessionHistorySignals}
                  defaultModelId={settings?.model}
                  defaultReasoningEffort={settings?.reasoningEffort}
                  defaultContextTier={settings?.contextTier}
                  launchDefaultsLoading={settingsLoading}
                />
              }
            />
            <Route
              path="tasks/:taskId/overview"
              element={
                selectedTask ? (
                  <TaskDashboard
                    task={selectedTask}
                    taskGroups={taskGroups}
                    sessions={sessions}
                    onSelectSession={(id) => navigate(`/tasks/${activeTaskId}/sessions/${id}`)}
                    onNewSession={handleNewSession}
                    onUpdateTask={handleUpdateTask}
                    onUpdateGroup={handleUpdateGroup}
                    onTasksChanged={invalidateTasks}
                    isUnread={isUnread}
                    onSetTaskTags={handleSetTaskTags}
                    onRefresh={async () => { await Promise.all([invalidateTasks(), invalidateAllSessionQueries(), invalidateTaskGroups()]); }}
                    onDeleteSession={handleDeleteSession}
                    onForkSession={handleForkSession}
                    onReloadSession={handleReloadSession}
                    onArchiveSession={handleArchiveSession}
                    archivingIds={archivingIds}
                    exitingIds={exitingIds}
                    onBulkAction={handleBulkAction}
                    onMarkUnread={markUnreadAndHold}
                    hasDraft={hasDraft}
                    onRequestArchived={requestArchivedSessions}
                    archivedLoaded={archivedLoaded}
                    archivedLoading={archivedLoading}
                    scrollRestoration={mobileTaskDashboardScrollRestoration}
                  />
                ) : taskNotFound ? (
                  <div className="flex-1 flex flex-col items-center justify-center gap-3">
                    <div className="text-text-muted text-sm">Task not found</div>
                    <button
                      onClick={() => navigate("/")}
                      className="hidden text-xs text-accent hover:text-accent-hover md:inline-block"
                    >
                      ← Back to Home
                    </button>
                  </div>
                ) : (
                  <TaskDashboardRouteSkeleton />
                )
              }
            />
            <Route
              path="sessions/:sessionId"
              element={
                <SessionRoute
                  helm={activeHelm}
                  onStartSuggestedChat={handleStartSuggestedChat}
                  tasks={tasks}
                  sessions={sessions}
                  onSessionHistoryChanged={bumpSessionHistorySignal}
                  onMessageSent={handleMessageSent}
                  onRenderedReadThrough={rememberRenderedReadThrough}
                  getDraft={getDraft}
                  getDraftSession={getDraftSession}
                  setDraft={setDraft}
                  setDraftLaunchOptions={setDraftLaunchOptions}
                  clearDraft={clearDraft}
                  readDraft={readDraft}
                  releaseDraft={releaseDraft}
                  restoreDraft={restoreDraft}
                  clearDraftSession={clearDraftSession}
                  clearDraftSessionBySessionId={clearDraftSessionBySessionId}
                  materializeSession={materializeSession}
                  cleanupFailedFirstSendSession={cleanupRejectedFirstSendSession}
                  getVoiceJob={getJobForComposer}
                  startBackgroundVoiceJob={startBackgroundVoiceJob}
                  retryVoiceJobUpload={retryVoiceJobUpload}
                  reviewVoiceJob={reviewInstead}
                  clearVoiceJobError={clearVoiceJobError}
                  discardVoiceRecording={discardVoiceRecording}
                  migrateVoiceRecording={migrateVoiceRecording}
                  sessionReloadSignals={sessionReloadSignals}
                  sessionBusySignals={sessionBusySignals}
                  onForkSession={handleForkSession}
                  sessionHistorySignals={sessionHistorySignals}
                  defaultModelId={settings?.model}
                  defaultReasoningEffort={settings?.reasoningEffort}
                  defaultContextTier={settings?.contextTier}
                  launchDefaultsLoading={settingsLoading}
                />
              }
            />
            <Route path="docs/*" element={<DocsView onDocTitleChange={setDocTitle} />} />
            <Route path="settings" element={<SettingsView />} />
            <Route
              path="usage"
              element={
                <Suspense fallback={<div className="flex flex-1 items-center justify-center text-sm text-text-muted">Loading…</div>}>
                  <UsageView />
                </Suspense>
              }
            />
            <Route path="calendar" element={calendarScreen} />
            <Route
              path="helm"
              element={
                <Dashboard
                  onSelectTask={handleSelectTask}
                  onCreateTaskForWorkItems={handleCreateTaskForWorkItems}
                  onSelectSession={navigateToSession}
                  onStartPromptSession={handleStartPromptSession}
                  tasks={tasks}
                  taskGroups={taskGroups}
                  helmTalk={helmTalk}
                />
              }
            />
            <Route
              path="helm/memory"
              element={
                <Suspense fallback={<div className="flex flex-1 items-center justify-center text-sm text-text-muted">Loading…</div>}>
                  <HelmMemory />
                </Suspense>
              }
            />
            {/* Old voice-mode links and home-screen shortcuts now open Helm. */}
            <Route path="voice" element={<Navigate to="/helm" replace />} />
          </Routes>
          </div>
          {homeBehind && <div className="absolute inset-0 isolate flex min-h-0 flex-col overflow-hidden">
            <Routes location={location}><Route path="calendar" element={calendarScreen} /></Routes>
          </div>}
        </main>
      </div>
      </div>{/* ← close row wrapper */}

      {pendingTaskDeletion && (
        <ConfirmTaskDeleteDialog
          task={pendingTaskDeletion.task}
          preview={pendingTaskDeletion.preview}
          previewError={pendingTaskDeletion.previewError}
          progressRemaining={deletionProgress.remaining}
          busy={pendingTaskDeletion.busy}
          actionError={pendingTaskDeletion.actionError}
          onConfirm={handleConfirmTaskDeletion}
          onClose={() => setPendingTaskDeletion(null)}
        />
      )}

      {/* ── Mobile bottom navigation ──────────────────────── */}
      {showBottomNav && (
        <MobileBottomNav
          activeTab={mobileActiveTab}
          onSelectTab={handleMobileTab}
          homeMark={mobileHomeMark}
          helmMark={mobileHelmMark}
          taskAttention={mobileTaskAttention}
          chatAttention={mobileChatAttention}
        />
      )}
    </div>
    <FileViewerHost />
    {searchOpen && <SearchView
      tasks={tasks}
      sessions={sessions}
      isUnread={unreadChatsKnown ? isUnread : undefined}
      activeSessionId={activeSessionId}
      onClose={closeSearch}
    />}
    {handsFree.active && !handsFreeChatVisible && !searchOpen && (
      <HandsFreePill
        controller={handsFree}
        onOpen={handleOpenHandsFreeChat}
        onEnd={() => void handsFree.stop()}
        bottomOffset={showBottomNav
          ? "calc(4.25rem + env(safe-area-inset-bottom))"
          : "max(0.75rem, env(safe-area-inset-bottom))"}
      />
    )}
    </BridgeReferenceContext.Provider>
    </SessionResetJobsProvider>
  );
}

function StandaloneResetCompletionEffect({
  activeSessionId,
  onNavigate,
}: {
  activeSessionId: string | null;
  onNavigate: (sessionId: string, taskId?: string | null) => void;
}) {
  const { subscribeCompletion } = useSessionResetJobs();
  const activeRef = useRef(activeSessionId);
  const navigateRef = useRef(onNavigate);
  activeRef.current = activeSessionId;
  navigateRef.current = onNavigate;

  useEffect(() => subscribeCompletion((job) => {
    if (job.status !== "succeeded" || job.mode !== "fresh" || !job.sessionId) return;
    if (activeRef.current !== job.sourceSessionId) return;
    navigateRef.current(job.sessionId, job.taskId);
    return { navigated: true };
  }), [subscribeCompletion]);

  return null;
}

// ── Mobile Work tab: the task list or the quick chats, switched from its header ──

function MobileTaskListView({
  tasks,
  activeTaskId,
  onSelectTask,
  onNewTask,
  sessions,
  isUnread,
  readStateReady,
  readStateError,
  sessionSource,
  markRead,
  onUpdateTask,
  onDeleteTask,
  onReorderTasks,
  quickChatsMode,
  taskAttention,
  chatAttention,
  onSelectWorkSegment,
  taskGroups,
  onMoveTaskToGroup,
  onMoveAndReorder,
  onCreateGroup,
  onUpdateGroup,
  onDeleteGroup,
  onReorderGroups,
  orphanSessions,
  activeSessionId,
  onSelectSession,
  onNewQuickChat,
  onArchiveSession,
  archivingIds,
  exitingIds,
  allTasks,
  onLinkToTask,
        onDeleteSession,
        onForkSession,
        onReloadSession,
        markUnread: markUnreadAndHold,
  onRefresh,
  hasDraft,
  onMarkAllRead,
  onBulkAction,
  onRequestArchived,
  archivedLoaded,
  archivedLoading,
  scrollRestoration,
  onOpenSearch,
}: {
  tasks: Task[];
  activeTaskId: string | null;
  onSelectTask: (id: string) => void;
  onNewTask: (groupId?: string) => void;
  sessions: Session[];
  isUnread?: (sessionId: string, modifiedTime?: string) => boolean;
  readStateReady?: boolean;
  readStateError?: string;
  sessionSource?: import("./hooks/useTaskIndicators").TaskSessionSource;
  markRead?: (sessionId: string) => void;
  onUpdateTask?: (
    taskId: string,
    updates: {
      title?: Task["title"];
      status?: Task["status"];
      nextTouchAt?: Task["nextTouchAt"] | null;
    },
  ) => void;
  onDeleteTask?: (taskId: string) => void;
  onReorderTasks?: (taskIds: string[]) => void;
  quickChatsMode: boolean;
  taskAttention: TabAttentionSummary;
  chatAttention: TabAttentionSummary;
  onSelectWorkSegment: (segment: MobileWorkSegment) => void;
  taskGroups?: TaskGroup[];
  onMoveTaskToGroup?: (taskId: string, groupId: string | undefined) => void;
  onMoveAndReorder?: (taskId: string, groupId: string | undefined, taskIds: string[]) => void;
  onCreateGroup?: (name: string, color?: string) => Promise<TaskGroup | null>;
  onUpdateGroup?: (groupId: string, updates: Partial<Pick<TaskGroup, "name" | "color" | "collapsed" | "notes">>) => void;
  onDeleteGroup?: (groupId: string) => void;
  onReorderGroups?: (groupIds: string[]) => void;
  orphanSessions: Session[];
  activeSessionId: string | null;
  onSelectSession: (id: string) => void;
  onNewQuickChat: () => void;
  onArchiveSession: (id: string, archived: boolean) => void;
  archivingIds: Set<string>;
  exitingIds: Set<string>;
  allTasks: Task[];
  onLinkToTask: (sessionId: string, taskId: string) => void;
  onDeleteSession?: (sessionId: string) => void;
  onForkSession?: (sessionId: string) => void;
  onReloadSession?: (sessionId: string) => void;
  markUnread?: (sessionId: string) => void;
  onRefresh: () => Promise<void>;
  hasDraft?: (sessionId: string) => boolean;
  onMarkAllRead?: () => void;
  onBulkAction?: (action: import("./api").BatchAction, sessionIds: string[]) => void;
  onRequestArchived?: () => void;
  archivedLoaded?: boolean;
  archivedLoading?: boolean;
  scrollRestoration?: PullToRefreshScrollRestoration;
  onOpenSearch: () => void;
}){
  return (
    <div className="flex flex-col h-full bg-bg-secondary min-w-0 overflow-hidden">
      {/* Header: the Work tab's two lists, then search */}
      <div className="px-4 py-3 border-b border-border flex items-center gap-3">
        <MobileWorkSegments
          activeSegment={quickChatsMode ? "chats" : "tasks"}
          onSelectSegment={onSelectWorkSegment}
          taskAttention={taskAttention}
          chatAttention={chatAttention}
        />
        <button type="button" onClick={onOpenSearch} className="min-h-9 shrink-0 rounded-lg border border-border bg-bg-surface px-3 text-xs font-medium text-text-secondary">
          Search
        </button>
      </div>

      {/* Content — pull-to-refresh wraps both tabs */}
      <div className="flex-1 min-h-0 relative">
      <PullToRefresh
        onRefresh={onRefresh}
        className="absolute inset-0 overflow-x-hidden min-w-0"
        scrollRestoration={scrollRestoration}
      >
        {quickChatsMode ? (
          <SessionList
            variant="compact"
            sessions={orphanSessions}
            activeSessionId={activeSessionId}
            onSelectSession={onSelectSession}
            onNewSession={onNewQuickChat}
            newButtonLabel="+ Quick Chat"
            isUnread={isUnread}
            onArchiveSession={onArchiveSession}
            archivingIds={archivingIds}
            exitingIds={exitingIds}
            tasks={allTasks}
            onLinkToTask={onLinkToTask}
            onDeleteSession={onDeleteSession}
            onForkSession={onForkSession}
            onReloadSession={onReloadSession}
            onMarkUnread={markUnreadAndHold}
            onMarkAllRead={onMarkAllRead}
            hasDraft={hasDraft}
            onBulkAction={onBulkAction}
            onRequestArchived={onRequestArchived}
            archivedLoaded={archivedLoaded}
            archivedLoading={archivedLoading}
            className="min-w-0 overflow-x-hidden p-2 space-y-0.5"
          />
        ) : (
          <TaskList
            tasks={tasks}
            taskGroups={taskGroups}
            activeTaskId={activeTaskId}
            activeSessionId={activeSessionId}
            onSelectTask={onSelectTask}
            onNewTask={onNewTask}
            sessions={sessions}
            isUnread={isUnread}
            readStateReady={readStateReady}
            readStateError={readStateError}
            sessionSource={sessionSource}
            markRead={markRead}
            onUpdateTask={onUpdateTask}
            onDeleteTask={onDeleteTask}
            onReorderTasks={onReorderTasks}
            onMoveTaskToGroup={onMoveTaskToGroup}
            onMoveAndReorder={onMoveAndReorder}
            onCreateGroup={onCreateGroup}
            onUpdateGroup={onUpdateGroup}
            onDeleteGroup={onDeleteGroup}
            onReorderGroups={onReorderGroups}
            className="p-2 space-y-2"
          />
        )}
      </PullToRefresh>
      </div>
    </div>
  );
}

// Thin wrapper to extract sessionId from URL and pass hasPlan + draft props
function SessionRoute({
  helm,
  tasks,
  sessions,
  onSessionHistoryChanged,
  onMessageSent,
  onRenderedReadThrough,
  getDraft,
  getDraftSession,
  setDraft,
  setDraftLaunchOptions,
  clearDraft,
  readDraft,
  releaseDraft,
  restoreDraft,
  clearDraftSession,
  clearDraftSessionBySessionId,
  materializeSession,
  cleanupFailedFirstSendSession,
  getVoiceJob,
  startBackgroundVoiceJob,
  retryVoiceJobUpload,
  reviewVoiceJob,
  clearVoiceJobError,
  discardVoiceRecording,
  migrateVoiceRecording,
  sessionReloadSignals,
  sessionBusySignals,
  onForkSession,
  sessionHistorySignals,
  defaultModelId,
  defaultReasoningEffort,
  defaultContextTier,
  launchDefaultsLoading,
  onStartSuggestedChat,
}: {
  helm?: HelmConversation;
  tasks: Task[];
  sessions: Session[];
  onSessionHistoryChanged: (sessionId: string) => void;
  onMessageSent: () => void;
  onRenderedReadThrough: (sessionId: string, readThroughActivityAt: string) => void;
  getDraft: (composerKey: string) => import("./useDrafts").Draft | null;
  getDraftSession: (composerKey: string) => string | null;
  setDraft: (composerKey: string, text: string, attachments?: import("./api").Attachment[]) => void;
  setDraftLaunchOptions: (
    composerKey: string,
    update: DraftLaunchOptions | undefined | (
      (current: DraftLaunchOptions | undefined) => DraftLaunchOptions | undefined
    ),
  ) => void;
  clearDraft: (composerKey: string) => void;
  readDraft: (composerKey: string) => Draft | null;
  releaseDraft: (composerKey: string, sent: Draft | null) => void;
  restoreDraft: (composerKey: string, restored: Draft) => void;
  clearDraftSession: (composerKey: string) => void;
  clearDraftSessionBySessionId: (sessionId: string) => void;
  materializeSession: (taskId?: string, options?: CreateSessionOptions) => Promise<string>;
  cleanupFailedFirstSendSession: (sessionId: string, taskId?: string) => Promise<void>;
  getVoiceJob: (composerKey: string) => VoiceBackgroundJob | null;
  startBackgroundVoiceJob: UseBackgroundVoiceJobsResult["startBackgroundVoiceJob"];
  retryVoiceJobUpload: (composerKey: string) => void;
  reviewVoiceJob: (composerKey: string) => void;
  clearVoiceJobError: (composerKey: string) => void;
  discardVoiceRecording: (composerKey: string) => void;
  migrateVoiceRecording: (fromComposerKey: string, toComposerKey: string) => void;
  sessionReloadSignals: Record<string, number>;
  sessionBusySignals: Record<string, number>;
  onForkSession?: (sessionId: string, opts?: { toEventId?: string }) => Promise<void> | void;
  sessionHistorySignals: Record<string, number>;
  defaultModelId?: string;
  defaultReasoningEffort?: string;
  defaultContextTier?: CopilotContextTier;
  launchDefaultsLoading: boolean;
  onStartSuggestedChat?: (taskId: string, starter: TaskStarter) => boolean;
}) {
  const { sessionId: rawSessionId, taskId } = useParams<{ sessionId: string; taskId: string }>();
  const location = useLocation();
  const currentPathnameRef = useRef(location.pathname);
  currentPathnameRef.current = location.pathname;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [inFlightFirstSendSessions, setInFlightFirstSendSessions] = useState<ReadonlySet<string>>(() => new Set());
  const [launchMode, setLaunchModeState] = useState<SendMode>(DEFAULT_SEND_MODE);
  /** Counts launch-mode choices, so a late voice first message never undoes a newer one. */
  const launchModeChoiceRef = useRef(0);
  const setLaunchMode = useCallback((mode: SendMode) => {
    launchModeChoiceRef.current += 1;
    setLaunchModeState(mode);
  }, []);

  const draftRouteKey = getDraftComposerKey(taskId);
  const isDraftRoute = rawSessionId === "new";
  const mappedDraftSessionId = getDraftSession(draftRouteKey);
  const validMappedDraftSessionId = mappedDraftSessionId && sessions.some((session) => session.sessionId === mappedDraftSessionId)
    ? mappedDraftSessionId
    : null;
  const sessionId = isDraftRoute ? validMappedDraftSessionId : (rawSessionId ?? null);
  const composerKey = sessionId ?? draftRouteKey;
  const isDraft = sessionId === null;
  const chatHandsFree = useChatHandsFree(sessionId);
  const modelsQuery = useModelsQuery({ enabled: isDraft || Boolean(sessionId) });
  const sessionModelQuery = useSessionModelQuery(sessionId);
  const modelHidden = isModelHidden(useModelComparisonQuery(sessionId).data);
  const sessionReloadToken = sessionId ? sessionReloadSignals[sessionId] ?? 0 : 0;
  const busySignal = sessionId ? sessionBusySignals[sessionId] ?? 0 : 0;
  const historySignal = sessionId ? sessionHistorySignals[sessionId] ?? 0 : 0;
  const activeSession = sessions.find((s) => s.sessionId === sessionId);
  const currentTask = taskId
    ? tasks.find((task) => task.id === taskId)
    : (sessionId ? findTaskForSession(tasks, sessionId, activeSession) : undefined);
  const currentTaskId = currentTask?.id ?? taskId ?? activeSession?.linkedTaskIds?.[0] ?? null;
  const hasPlan = activeSession?.hasPlan;
  // Tied to the chat it was opened from: leaving that chat closes it instead of retargeting it.
  const [modelDialogSessionId, setModelDialogSessionId] = useState<string | null>(null);
  const busy = Boolean(helm?.busy || helm?.replying || (activeSession && isSessionActive(activeSession)));
  const title = helm ? helmTitle(helm) : activeSession?.summary || activeSession?.intentText || "Chat";
  const closeModelDialog = useCallback(() => setModelDialogSessionId(null), []);
  useEffect(() => {
    setModelDialogSessionId((current) => (current && current !== sessionId ? null : current));
  }, [sessionId]);
  const draft = getDraft(composerKey);
  const draftLaunch = draft?.launch;
  const voiceJob = getVoiceJob(composerKey);
  const previousDraftRouteKeyRef = useRef(draftRouteKey);
  // Only the draft route fetches settings; cached ones are still read when fetching is off.
  const modelPresetMemory = useModelPresets({ enabled: isDraft });
  const { presets } = modelPresetMemory;
  const rememberedLaunchSelection = !draftLaunch?.model
    ? modelPresetMemory.resolveNewChatSelection(modelsQuery.data ?? [])
    : null;
  const effectiveSelectedModelId = draftLaunch?.model
    || rememberedLaunchSelection?.modelId
    || "";
  const launchState = resolveNewSessionLaunchState({
    models: modelsQuery.data ?? [],
    selectedModelId: effectiveSelectedModelId,
    defaultModelId,
    defaultReasoningEffort,
    defaultContextTier,
    reasoningEffortSelection: draftLaunch?.reasoningEffort ?? (
      rememberedLaunchSelection?.reasoningEffort
        ? {
          modelId: rememberedLaunchSelection.modelId,
          value: rememberedLaunchSelection.reasoningEffort,
        }
        : undefined
    ),
    contextTierSelection: draftLaunch?.contextTier ?? (
      rememberedLaunchSelection?.contextTier
        ? {
          modelId: rememberedLaunchSelection.modelId,
          value: rememberedLaunchSelection.contextTier,
        }
        : undefined
    ),
  });
  const selectedPresetSlot = draftLaunch?.presetSlot ?? rememberedLaunchSelection?.slot;
  const activePresetSlot = selectedPresetSlot
    ?? modelPresetMemory.findSlotForModel(launchState.modelKey, launchState.availableModels);
  // During a model A/B test, a chat with no picked model lets the server choose the arm.
  const abTestLaunch = isDraft && !draftLaunch?.worker && modelPresetMemory.abTest && !draftLaunch?.model && !draftLaunch?.presetSlot
    && !draftLaunch?.reasoningEffort && !draftLaunch?.contextTier
    ? modelPresetMemory.abTest
    : undefined;
  const armName = (arm: ModelAbTestArmChoice) => ("tier" in arm
    ? getModelPresetSlotLabel(arm.tier)
    : launchState.availableModels.find((model) => model.id === arm.model)?.name ?? arm.model);
  const rememberModelPreset = modelPresetMemory.remember;
  const playbooksQuery = usePlaybooksQuery({ enabled: isDraft });
  // Only an explicit choice is sent; else the agent picks a playbook or the task's pin applies.
  const launchPlaybookForCreate = draftLaunch?.playbook;
  const worker = draftLaunch?.worker;
  const launchCreateOptions = useMemo(
    () => ({
      ...(worker ? { worker } : {}),
      ...(abTestLaunch ? {} : buildNewSessionCreateOptions(launchState)),
      ...(launchPlaybookForCreate ? { playbook: launchPlaybookForCreate } : {}),
    }),
    [
      abTestLaunch,
      worker,
      launchState.modelForCreate,
      launchState.selectedContextTier,
      launchState.selectedReasoningEffort,
      launchPlaybookForCreate,
      taskId,
    ],
  );
  const launchConfigurationLoading = isDraft && (launchDefaultsLoading || modelsQuery.isLoading);

  useEffect(() => {
    if (!sessionId || !activeSession || activeSession.isOptimistic) return;
    void sessionModelQuery.refetch();
  }, [activeSession?.isOptimistic, sessionId, sessionModelQuery.refetch]);

  const resetLaunchOptions = useCallback(() => {
    setLaunchMode(DEFAULT_SEND_MODE);
  }, [setLaunchMode]);

  /** Effort and context follow the chosen preset, each scoped to its model id. */
  const applyLaunchSelection = useCallback((selection: ModelPresetSelection) => {
    const reasoningEffortSelection = selection.reasoningEffort
      ? { modelId: selection.modelId, value: selection.reasoningEffort }
      : undefined;
    const contextTierSelection = selection.contextTier
      ? { modelId: selection.modelId, value: selection.contextTier }
      : undefined;
    const nextLaunchState = resolveNewSessionLaunchState({
      models: launchState.availableModels,
      selectedModelId: selection.modelId,
      defaultModelId,
      defaultReasoningEffort,
      defaultContextTier,
      reasoningEffortSelection,
      contextTierSelection,
    });
    setDraftLaunchOptions(composerKey, (current) => ({
      ...(current?.worker ? { worker: current.worker, playbook: current.playbook } : {}),
      model: selection.modelId,
      presetSlot: selection.slot,
      ...(reasoningEffortSelection ? { reasoningEffort: reasoningEffortSelection } : {}),
      ...(contextTierSelection ? { contextTier: contextTierSelection } : {}),
    }));
    rememberModelPreset({
      slot: selection.slot,
      modelId: selection.modelId,
      reasoningEffort: nextLaunchState.selectedReasoningEffort,
      contextTier: nextLaunchState.selectedContextTier,
    });
  }, [
    composerKey,
    defaultContextTier,
    defaultModelId,
    defaultReasoningEffort,
    launchState.availableModels,
    rememberModelPreset,
    setDraftLaunchOptions,
  ]);

  const handleLaunchPresetChange = useCallback((slot: ModelPresetSlot) => {
    const selection = modelPresetMemory.selectPreset(slot, {
      models: launchState.availableModels,
      selectedModelId: launchState.modelKey,
      selectedPresetSlot: activePresetSlot,
    });
    if (selection) applyLaunchSelection(selection);
  }, [
    activePresetSlot,
    applyLaunchSelection,
    launchState.availableModels,
    launchState.modelKey,
    modelPresetMemory,
  ]);

  const handleLaunchModelChange = useCallback((slot: ModelPresetSlot, modelId: string) => {
    applyLaunchSelection(modelPresetMemory.selectModel(slot, modelId));
  }, [applyLaunchSelection, modelPresetMemory]);

  // What the selected tier gives on its own, to tell when this chat departs from it.
  const tierBaseline = useMemo(() => {
    if (!activePresetSlot) return null;
    const selection = modelPresetMemory.selectPreset(activePresetSlot, { models: launchState.availableModels, selectedModelId: "" });
    if (!selection) return null;
    const state = resolveNewSessionLaunchState({
      models: launchState.availableModels,
      selectedModelId: selection.modelId,
      defaultModelId,
      defaultReasoningEffort,
      defaultContextTier,
      reasoningEffortSelection: selection.reasoningEffort ? { modelId: selection.modelId, value: selection.reasoningEffort } : undefined,
      contextTierSelection: selection.contextTier ? { modelId: selection.modelId, value: selection.contextTier } : undefined,
    });
    return { selection, modelId: state.modelKey, reasoningEffort: state.selectedReasoningEffort, contextTier: state.selectedContextTier };
  }, [activePresetSlot, defaultContextTier, defaultModelId, defaultReasoningEffort, launchState.availableModels, modelPresetMemory]);
  const launchTierChange = activePresetSlot && tierBaseline && (
    tierBaseline.modelId !== launchState.modelKey
    || tierBaseline.reasoningEffort !== launchState.selectedReasoningEffort
    || tierBaseline.contextTier !== launchState.selectedContextTier
  ) ? {
      tierLabel: getModelPresetSlotLabel(activePresetSlot),
      onReset: () => applyLaunchSelection(tierBaseline.selection),
      onSave: () => modelPresetMemory.saveToTier({
        slot: activePresetSlot,
        modelId: launchState.modelKey,
        reasoningEffort: launchState.selectedReasoningEffort,
        contextTier: launchState.selectedContextTier,
      }),
    } : undefined;

  const [composerFocusRequest, setComposerFocusRequest] = useState(0);
  const requestComposerFocus = useCallback(() => {
    setComposerFocusRequest((current) => current + 1);
  }, []);

  const handleLaunchReasoningEffortChange = useCallback((reasoningEffort?: string) => {
    if (!reasoningEffort) return;
    setDraftLaunchOptions(composerKey, (current) => {
      const next = { ...(current ?? {}) };
      next.reasoningEffort = {
        modelId: launchState.modelKey,
        value: reasoningEffort,
      };
      return next;
    });
    if (activePresetSlot) {
      rememberModelPreset({
        slot: activePresetSlot,
        modelId: launchState.modelKey,
        reasoningEffort,
        contextTier: launchState.selectedContextTier,
      });
    }
  }, [
    activePresetSlot,
    composerKey,
    launchState.modelKey,
    launchState.selectedContextTier,
    rememberModelPreset,
    setDraftLaunchOptions,
  ]);

  const handleLaunchContextTierChange = useCallback((contextTier?: CopilotContextTier) => {
    if (!contextTier) return;
    setDraftLaunchOptions(composerKey, (current) => {
      const next = { ...(current ?? {}) };
      next.contextTier = {
        modelId: launchState.modelKey,
        value: contextTier,
      };
      return next;
    });
    if (activePresetSlot) {
      rememberModelPreset({
        slot: activePresetSlot,
        modelId: launchState.modelKey,
        reasoningEffort: launchState.selectedReasoningEffort,
        contextTier,
      });
    }
  }, [
    activePresetSlot,
    composerKey,
    launchState.modelKey,
    launchState.selectedReasoningEffort,
    rememberModelPreset,
    setDraftLaunchOptions,
  ]);

  const handleLaunchPlaybookChange = useCallback((playbook?: string) => {
    setDraftLaunchOptions(composerKey, (current) => {
      const next = { ...(current ?? {}) };
      if (playbook) next.playbook = playbook;
      else delete next.playbook;
      return Object.keys(next).length > 0 ? next : undefined;
    });
  }, [composerKey, setDraftLaunchOptions]);

  useEffect(() => {
    if (previousDraftRouteKeyRef.current === draftRouteKey) return;
    previousDraftRouteKeyRef.current = draftRouteKey;
    resetLaunchOptions();
  }, [draftRouteKey, resetLaunchOptions]);

  useEffect(() => {
    if (!isDraftRoute || !validMappedDraftSessionId) return;
    const path = taskId
      ? `/tasks/${taskId}/sessions/${validMappedDraftSessionId}`
      : `/sessions/${validMappedDraftSessionId}`;
    navigate(path, { replace: true });
  }, [isDraftRoute, navigate, taskId, validMappedDraftSessionId]);

  const handleDraftChange = useCallback(
    (text: string, attachments?: import("./api").Attachment[]) => {
      setDraft(composerKey, text, attachments);
    },
    [composerKey, setDraft],
  );
  const handleRestoreDraft = useCallback((restored: { text: string; attachments?: import("./api").Attachment[] }) => {
    restoreDraft(composerKey, restored);
    requestComposerFocus();
  }, [composerKey, requestComposerFocus, restoreDraft]);
  const handleDraftClear = useCallback(() => {
    clearDraft(composerKey);
    if (sessionId) {
      clearDraftSessionBySessionId(sessionId);
    }
  }, [clearDraft, clearDraftSessionBySessionId, composerKey, sessionId]);

  const handleMessageSent = useCallback(() => {
    if (sessionId) {
      clearDraftSessionBySessionId(sessionId);
    }
    onMessageSent();
  }, [clearDraftSessionBySessionId, onMessageSent, sessionId]);

  // Create session on first message, then redirect to real URL
  const onCreateAndSend = useCallback(async (
    prompt: string,
    attachments?: import("./api").Attachment[],
    mode?: SendMode,
    clientMessageId?: string,
    onSessionCreated?: (sessionId: string) => void,
  ) => {
    const createOptions = typeof mode === "object" ? { ...launchCreateOptions, compare: false as const } : launchCreateOptions;
    const sentDraft = readDraft(composerKey);
    const sentLaunchMode = launchMode;
    const newSessionId = await materializeSession(taskId, createOptions);
    onSessionCreated?.(newSessionId);
    // A test arm is the server's pick; the chat shows its model once the server has chosen.
    const optimisticModelState = abTestLaunch ? undefined : buildOptimisticSessionModelState(createOptions, defaultModelId);
    if (optimisticModelState) {
      queryClient.setQueryData(queryKeys.sessionModel(newSessionId), optimisticModelState);
    }
    const path = taskId
      ? `/tasks/${taskId}/sessions/${newSessionId}`
      : `/sessions/${newSessionId}`;
    const normalizePath = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);
    const isViewingCreatedPath = () => normalizePath(currentPathnameRef.current) === normalizePath(path);
    // Keep any unsent recording attached to the conversation it was made for.
    migrateVoiceRecording(composerKey, newSessionId);
    // Release the shared draft now: after delivery it would show in, then wipe, the next new chat.
    releaseDraft(composerKey, sentDraft);
    resetLaunchOptions();
    const launchModeChoice = launchModeChoiceRef.current;
    setInFlightFirstSendSessions((prev) => new Set(prev).add(newSessionId));
    const delivery = sendMaterializedFirstPrompt({
      sessionId: newSessionId,
      prompt,
      attachments,
      mode,
      clientMessageId,
      onRejected: async () => {
        if (sentDraft) restoreDraft(composerKey, sentDraft);
        if (launchModeChoiceRef.current === launchModeChoice) setLaunchMode(sentLaunchMode);
        await cleanupFailedFirstSendSession(newSessionId, taskId);
        migrateVoiceRecording(newSessionId, composerKey);
        if (isViewingCreatedPath()) {
          navigate(taskId ? getTaskDraftSessionPath(taskId) : "/sessions/new", { replace: true });
        }
      },
    });
    navigate(path, { replace: true });
    try {
      await delivery;
    } catch (error) {
      // Restore only on pre-`/api/chat` upload failure after leaving the chat.
      if (error instanceof AttachmentUploadError && sentDraft && !isViewingCreatedPath()) {
        restoreDraft(newSessionId, sentDraft);
      }
      throw error;
    } finally {
      setInFlightFirstSendSessions((prev) => {
        if (!prev.has(newSessionId)) return prev;
        const next = new Set(prev);
        next.delete(newSessionId);
        return next;
      });
    }
  }, [
    abTestLaunch,
    cleanupFailedFirstSendSession,
    composerKey,
    defaultModelId,
    launchCreateOptions,
    launchMode,
    materializeSession,
    migrateVoiceRecording,
    navigate,
    queryClient,
    readDraft,
    releaseDraft,
    resetLaunchOptions,
    restoreDraft,
    setLaunchMode,
    taskId,
  ]);

  const handleSubmitVoiceCapture = useCallback(async (
    capture: import("./lib/voice-submit-mode").VoiceCaptureSubmission,
  ) => {
    const launchModeChoice = launchModeChoiceRef.current;
    const delivered = await startBackgroundVoiceJob({
      ...capture,
      ...(isDraft && Object.keys(launchCreateOptions).length > 0
        ? { sessionOptions: launchCreateOptions }
        : {}),
    });
    // An auto-sent recording starts the chat, using up its launch mode like a typed first send.
    if (isDraft && delivered === "autosend" && launchModeChoice === launchModeChoiceRef.current) {
      resetLaunchOptions();
    }
    return delivered;
  }, [isDraft, launchCreateOptions, resetLaunchOptions, startBackgroundVoiceJob]);

  const draftEmptyState = isDraft ? (
    <NewSessionLaunchPanel
      worker={worker}
      onWorkerChange={value => {
        setLaunchMode(DEFAULT_SEND_MODE);
        setDraftLaunchOptions(composerKey, current => ({ ...current, worker: value || undefined }));
      }}
      models={launchState.availableModels}
      modelsLoading={modelsQuery.isLoading || launchDefaultsLoading}
      modelsError={modelsQuery.error instanceof Error ? modelsQuery.error.message : undefined}
      defaultModelId={abTestLaunch ? undefined : defaultModelId}
      presets={presets}
      selectedModelId={abTestLaunch ? "" : launchState.modelKey}
      selectedPresetSlot={abTestLaunch ? undefined : activePresetSlot}
      abTestArms={abTestLaunch ? [armName(abTestLaunch.a), armName(abTestLaunch.b)] : undefined}
      reasoningEffortOptions={launchState.reasoningEffortOptions}
      selectedReasoningEffort={launchState.selectedReasoningEffort}
      contextOptions={launchState.contextOptions}
      selectedContextTier={launchState.selectedContextTier}
      playbooks={playbooksQuery.data ?? []}
      playbooksLoading={playbooksQuery.isLoading}
      selectedPlaybook={draftLaunch?.playbook}
      mode={launchMode}
      onPresetChange={handleLaunchPresetChange}
      onModelChange={handleLaunchModelChange}
      onReasoningEffortChange={handleLaunchReasoningEffortChange}
      onContextTierChange={handleLaunchContextTierChange}
      onPlaybookChange={handleLaunchPlaybookChange}
      onModeChange={setLaunchMode}
      onModelSelectionCommitted={requestComposerFocus}
      tierChange={abTestLaunch ? undefined : launchTierChange}
      suggestions={taskId && onStartSuggestedChat
        ? <TaskStarterChips taskId={taskId} onStart={(starter) => onStartSuggestedChat(taskId, starter)} />
        : undefined}
    />
  ) : undefined;

  return (
    <>
      {modelDialogSessionId && modelDialogSessionId === sessionId && (
        <SessionModelDialog
          key={modelDialogSessionId}
          sessionId={modelDialogSessionId}
          sessionSummary={title}
          busy={busy}
          modelOnly={!!helm}
          inTask={Boolean(taskId)}
          onClose={closeModelDialog}
        />
      )}
      {sessionId && isAnnexSession(sessionId) && <AnnexLocation id={sessionId} />}
      <ChatView
        // No key: a remount on draft-to-real switch would drop the pending first send.
        composerKey={composerKey}
        sessionId={sessionId}
        hasPlan={hasPlan}
        routedModel={modelUsesDynamicSelection(modelsQuery.data?.find((model) => model.id === sessionModelQuery.data?.model))}
        sessionModelSummary={sessionId ? (
          <SessionModelSummary
            title={title}
            modelOnly={!!helm}
            state={sessionModelQuery.data}
            models={modelsQuery.data}
            loading={sessionModelQuery.isLoading || sessionModelQuery.isFetching}
            error={sessionModelQuery.error instanceof Error ? sessionModelQuery.error.message : undefined}
            onRetry={() => {
              void sessionModelQuery.refetch();
            }}
            onEdit={() => setModelDialogSessionId(sessionId)}
            editDisabledReason={busy
              ? "This session is busy"
              : undefined}
            modelHidden={modelHidden}
          />
        ) : undefined}
        contextLens={sessionId ? (
          <ContextLensControl
            sessionId={sessionId}
            currentTaskId={currentTaskId}
            currentTaskTitle={currentTask?.title ?? null}
            tasks={tasks}
            busy={busy}
            unlinkedLabel="No task"
            onContextChanged={(result) => {
              navigate(
                result.taskId
                  ? `/tasks/${result.taskId}/sessions/${result.sessionId}`
                  : `/sessions/${result.sessionId}`,
                { replace: true },
              );
            }}
            onForked={(newSessionId, targetTaskId) => {
              navigate(
                targetTaskId
                  ? `/tasks/${targetTaskId}/sessions/${newSessionId}`
                  : `/sessions/${newSessionId}`,
              );
            }}
          />
        ) : undefined}
        onMessageSent={handleMessageSent}
        onRenderedReadThrough={onRenderedReadThrough}
        draft={draft}
        onDraftChange={handleDraftChange}
        onDraftClear={handleDraftClear}
        onCreateAndSend={isDraft ? onCreateAndSend : undefined}
        onRestoreDraft={handleRestoreDraft}
        emptyState={helm?.card && !helm.turnCount ? <AttachedHelmCard card={helm.card} fresh /> : draftEmptyState}
        defaultSendMode={isDraft ? launchMode : DEFAULT_SEND_MODE}
        voiceJob={voiceJob}
        onSubmitVoiceCapture={handleSubmitVoiceCapture}
        onReviewVoiceJob={reviewVoiceJob}
        onClearVoiceJobError={clearVoiceJobError}
        onDiscardVoiceRecording={discardVoiceRecording}
        onRetryVoiceJobUpload={retryVoiceJobUpload}
        reloadToken={sessionReloadToken}
        busySignal={busySignal}
        historySignal={historySignal}
        externallyInUse={activeSession?.externallyInUse}
        backgroundAgents={activeSession?.backgroundAgents}
        onForkSession={onForkSession}
        newWorkDisabled={launchConfigurationLoading || (sessionId !== null && inFlightFirstSendSessions.has(sessionId))}
        newWorkDisabledHint={launchConfigurationLoading
          ? "Loading model defaults…"
          : (sessionId !== null && inFlightFirstSendSessions.has(sessionId) ? "Starting chat…" : undefined)}
        composerFocusRequest={composerFocusRequest}
        composerAccessory={chatHandsFree.accessory}
        composerTool={chatHandsFree.composerTool ?? undefined}
        hideVoiceInput={chatHandsFree.micInUse}
      />
    </>
  );
}
