import { useState, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { getSessionActivityTime, getSessionRunState, type BatchAction, type Session } from "../api";
import { timeAgo } from "../time";
import { ChevronDown, ChevronRight, Archive, ClipboardList, Compass, Check, CheckCheck, Loader2, Trash2, Zap, Pencil, Plus, ShipWheel, Square, SquareCheckBig, Bot, Terminal, TriangleAlert } from "lucide-react";
import { useHelmPins } from "../helm/helm-pins";
import { DS } from "../design/tokens";
import { Button, StatusIcon } from "../design/primitives";
import SessionContextMenu, { type SessionMenuActions } from "./SessionContextMenu";
import useLongPressMenu from "../hooks/useLongPressMenu";
import { LoadingSkeletonRegion, SkeletonRow } from "./shared/Skeleton";
import { hasSurfacedBackgroundAgents } from "../../shared/session-agents.js";
import TriggerSheet from "./TriggerSheet";
import { describeSessionLogSize } from "../lib/session-log-size";

/** Archived rows are drawn this many at a time; a task can hold thousands. */
export const ARCHIVED_SESSION_RENDER_PAGE = 25;

export function formatTriggerSummaryLabel(triggerSummary?: Session["triggerSummary"]): string | null {
  const count = triggerSummary?.count ?? 0;
  if (count <= 0) return null;

  const runningCount = Math.min(count, Math.max(0, triggerSummary?.runningCount ?? 0));
  if (runningCount > 0) {
    if (runningCount === count) {
      return count === 1 ? "Trigger running" : `${count} triggers running`;
    }
    return `${runningCount} running · ${count - runningCount} waiting`;
  }

  const nextRun = triggerSummary?.nextRunAt ? timeAgo(triggerSummary.nextRunAt) : null;
  if (count === 1) {
    return nextRun ? `Trigger ${nextRun}` : "Trigger";
  }

  return nextRun ? `${count} triggers · next ${nextRun}` : `${count} triggers`;
}

export { canKeepCurrentReasoningEffortForModel } from "./SessionModelDialog";

const styles = {
  global: {
    wrapper: "flex-1 overflow-y-auto overflow-x-hidden min-w-0 p-2 space-y-1",
    newButton: `${DS.button.base} ${DS.button.size.md} ${DS.button.variant.secondary} w-full`,
    itemPadding: "py-2.5",
    titleClass: "font-medium truncate",
    metaClass: "text-xs text-text-muted mt-0.5",
    dotSize: "size-3 mr-1.5",
    /** Lines the meta row up with the title, past the status slot. */
    metaIndent: "pl-[18px]",
    triggerIndent: "left-[30px]",
    listGap: "space-y-1",
  },
  compact: {
    wrapper: "min-w-0 overflow-x-hidden",
    newButton: `${DS.button.base} ${DS.button.size.sm} ${DS.button.variant.secondary} mb-1.5 w-full`,
    itemPadding: "py-2",
    titleClass: "font-medium truncate text-[13px]",
    metaClass: "text-[11px] text-text-muted mt-0.5",
    dotSize: "size-3 mr-1",
    metaIndent: "pl-4",
    triggerIndent: "left-7",
    listGap: "space-y-0.5",
  },
} as const;

/** "+ New chat" with the plus drawn as an icon, matching every other create action. */
function NewLabel({ label }: { label: string }) {
  const text = label.replace(/^\+\s*/, "");
  return (
    <>
      {text !== label && <Plus size={14} aria-hidden="true" />}
      {text}
    </>
  );
}

// ── Bulk action bar for multi-select mode ────────────────────────
function BulkActionBar({
  activeSessions,
  selectedIds,
  onToggleSelect,
  onBulkAction,
  isUnread,
}: {
  activeSessions: Session[];
  selectedIds: Set<string>;
  onToggleSelect: (id: string) => void;
  onBulkAction: (action: BatchAction, ids: string[]) => void;
  isUnread?: (sessionId: string, modifiedTime?: string) => boolean;
}) {
  const count = selectedIds.size;
  const allSelected = activeSessions.length > 0 && activeSessions.every((s) => selectedIds.has(s.sessionId));
  const unreadSelected = activeSessions.filter(
    (s) => selectedIds.has(s.sessionId) && isUnread?.(s.sessionId, getSessionActivityTime(s)),
  );

  const handleToggleAll = () => {
    if (allSelected) {
      for (const s of activeSessions) onToggleSelect(s.sessionId);
    } else {
      for (const s of activeSessions) {
        if (!selectedIds.has(s.sessionId)) onToggleSelect(s.sessionId);
      }
    }
  };

  return (
    <div className="flex items-center gap-1.5 flex-wrap text-xs">
      <button
        onClick={handleToggleAll}
        className="flex items-center gap-1 px-2 py-1 rounded hover:bg-bg-hover transition-colors text-text-secondary"
        title={allSelected ? "Deselect all" : "Select all"}
      >
        {allSelected ? <SquareCheckBig size={13} className="text-accent" /> : <Square size={13} />}
        <span>{allSelected ? "All" : "All"}</span>
      </button>
      {count > 0 && (
        <>
          <span className="text-text-faint">·</span>
          <span className="text-text-muted">{count} selected</span>
          <span className="text-text-faint">·</span>
          {unreadSelected.length > 0 && (
            <button
              onClick={() => onBulkAction("markRead", [...selectedIds])}
              className="flex items-center gap-1 px-2 py-1 rounded hover:bg-bg-hover transition-colors text-text-secondary"
              title={`Mark ${count} as read`}
            >
              <Check size={13} />
              Read
            </button>
          )}
          <button
            onClick={() => onBulkAction("archive", [...selectedIds])}
            className="flex items-center gap-1 px-2 py-1 rounded hover:bg-bg-hover transition-colors text-text-secondary"
            title={`Archive ${count} sessions`}
          >
            <Archive size={13} />
            Archive
          </button>
          <button
            onClick={() => {
              if (confirm(`Delete ${count} session${count === 1 ? "" : "s"}? This cannot be undone.`)) {
                onBulkAction("delete", [...selectedIds]);
              }
            }}
            className="flex items-center gap-1 px-2 py-1 rounded hover:bg-bg-hover transition-colors text-error"
            title={`Delete ${count} sessions`}
          >
            <Trash2 size={13} />
            Delete
          </button>
        </>
      )}
    </div>
  );
}

interface SessionListProps extends SessionMenuActions {
  variant: "global" | "compact";
  sessions: Session[];
  activeSessionId: string | null;
  onSelectSession: (id: string) => void;
  onNewSession: () => void;
  newButtonLabel?: string;
  showEmptyState?: boolean;
  archivingIds?: Set<string>;
  onMarkAllRead?: () => void;
  // Draft indicator
  hasDraft?: (sessionId: string) => boolean;
  exitingIds?: Set<string>;
  className?: string;
  // Bulk actions
  onBulkAction?: (action: BatchAction, sessionIds: string[]) => void;
  // Lazy-load archived sessions
  onRequestArchived?: () => void;
  archivedLoaded?: boolean;
  archivedLoading?: boolean;
  /** How many archived sessions exist when the caller loads them a page at a time. */
  archivedTotal?: number;
  /** Fetches the next page of archived sessions; called when the drawn rows run out. */
  onLoadMoreArchived?: () => void;
  archivedLoadingMore?: boolean;
  /** Loading archived sessions failed; offer a retry, not an endless skeleton or empty list. */
  archivedError?: boolean;
  onRetryArchived?: () => void;
  // Hide the new-session button (e.g. when the parent already provides one)
  showNewButton?: boolean;
  /** Draw only this many active sessions until asked for the rest; the open one always shows. */
  activeLimit?: number;
  /** Controlled expansion for `activeLimit`; omit to keep the toggle local to this list. */
  showAllActive?: boolean;
  onShowAllActiveChange?: (expanded: boolean) => void;
}

export default function SessionList({
  variant,
  sessions,
  activeSessionId,
  onSelectSession,
  onNewSession,
  newButtonLabel = variant === "global" ? "+ New Session" : "+ New Chat",
  showEmptyState = variant === "compact",
  isUnread,
  onArchiveSession,
  archivingIds,
  tasks,
  onLinkToTask,
  taskContext,
  coordinatorId,
  onChooseCoordinator,
  onUnlinkFromTask,
  onDeleteSession,
  onForkSession,
  onReloadSession,
  onMarkUnread,
  onMarkAllRead,
  hasDraft,
  exitingIds,
  className,
  onBulkAction,
  onRequestArchived,
  archivedLoaded,
  archivedLoading = false,
  archivedTotal,
  onLoadMoreArchived,
  archivedLoadingMore = false,
  archivedError = false,
  onRetryArchived,
  showNewButton = true,
  activeLimit,
  showAllActive: controlledShowAllActive,
  onShowAllActiveChange,
}: SessionListProps) {
  const s = styles[variant];
  const [showArchived, setShowArchived] = useState(false);
  const [uncontrolledShowAllActive, setUncontrolledShowAllActive] = useState(false);
  const showAllActive = controlledShowAllActive ?? uncontrolledShowAllActive;
  const setShowAllActive = (next: boolean) => {
    if (controlledShowAllActive === undefined) setUncontrolledShowAllActive(next);
    onShowAllActiveChange?.(next);
  };
  const [archivedRenderLimit, setArchivedRenderLimit] = useState(ARCHIVED_SESSION_RENDER_PAGE);
  const { bind: bindLongPress, menu: ctxMenu, closeMenu, isTarget } = useLongPressMenu<string>();
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const anchorRef = useRef<string | null>(null);
  const [triggerSheetSessionId, setTriggerSheetSessionId] = useState<string | null>(null);
  const [triggerSheetRestoreFocus, setTriggerSheetRestoreFocus] = useState<HTMLElement | null>(null);
  const sessionButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const helmPins = useHelmPins();
  const navigate = useNavigate();
  const location = useLocation();

  const activeSessions = sessions.filter((sess) => !sess.archived && !archivingIds?.has(sess.sessionId));
  const archivedSessions = sessions.filter((sess) => sess.archived);
  // Select mode draws every active session so a bulk action never hits rows the user cannot see.
  const collapsedActiveSessions = activeLimit !== undefined && !selectMode && activeSessions.length > activeLimit
    ? activeSessions.filter((sess, index) => index < activeLimit || sess.sessionId === activeSessionId || sess.sessionId === coordinatorId)
    : activeSessions;
  const collapsedHiddenCount = activeSessions.length - collapsedActiveSessions.length;
  const canToggleActiveLimit = collapsedHiddenCount > 0;
  const visibleActiveSessions = canToggleActiveLimit && !showAllActive
    ? collapsedActiveSessions
    : activeSessions;
  const archivedCount = Math.max(archivedTotal ?? 0, archivedSessions.length);
  const archivedRemaining = Math.max(0, archivedCount - Math.min(archivedRenderLimit, archivedSessions.length));
  const unreadCount = activeSessions.filter(
    (session) => !session.archived && isUnread?.(session.sessionId, getSessionActivityTime(session)),
  ).length;
  const showQuickChatHeader = !!onMarkAllRead;

  useEffect(() => {
    const validSessions = selectMode ? activeSessions : sessions;
    const validIds = new Set(validSessions.map((session) => session.sessionId));
    if (anchorRef.current && !validIds.has(anchorRef.current)) {
      anchorRef.current = null;
    }
    setSelectedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [activeSessions, selectMode, sessions]);

  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const exitSelectMode = useCallback(() => {
    setSelectMode(false);
    setSelectedIds(new Set());
    anchorRef.current = null;
  }, []);

  const startSelection = useCallback((id: string) => {
    setSelectMode(true);
    setSelectedIds(new Set([id]));
    anchorRef.current = id;
  }, []);

  const listRef = useRef<HTMLDivElement>(null);
  const consumedSelection = useRef<string | null>(null);
  useLayoutEffect(() => {
    const id: unknown = location.state?.selectChatId;
    if (typeof id !== "string" || !onBulkAction || consumedSelection.current === location.key) return;
    // Both layouts can be mounted; only the visible list may consume the handoff.
    if (!listRef.current?.getClientRects().length || !activeSessions.some(s => s.sessionId === id)) return;
    // Selection renders before the router commits its replacement.
    consumedSelection.current = location.key;
    startSelection(id);
    listRef.current.scrollIntoView({ block: "start" });
    navigate(location.pathname, { replace: true });
  }, [activeSessions, location, navigate, onBulkAction, startSelection]);

  const handleBulkAction = useCallback((action: BatchAction, ids: string[]) => {
    onBulkAction?.(action, ids);
    exitSelectMode();
  }, [onBulkAction, exitSelectMode]);

  const renderItem = (session: Session) => {
    const id = session.sessionId;
    const isActive = id === activeSessionId;
    const unread = !isActive && isUnread?.(id, getSessionActivityTime(session));
    const isArch = session.archived;
    const isArchiving = archivingIds?.has(id);
    const isExiting = exitingIds?.has(id);
    const isSelected = selectedIds?.has(id);
    const needsUserInput = session.needsUserInput || (session.pendingUserInputCount ?? 0) > 0;
    const triggerLabel = formatTriggerSummaryLabel(session.triggerSummary);
    const logSize = describeSessionLogSize(session.eventLogSizeBytes);
    const triggerRunning = (session.triggerSummary?.runningCount ?? 0) > 0;
    const backgroundAgents = session.backgroundAgents;
    const showBackgroundAgents = hasSurfacedBackgroundAgents(backgroundAgents);
    const backgroundAgentsRunning = (backgroundAgents?.running ?? 0) > 0;
    const backgroundAgentsTitle = showBackgroundAgents
      ? `${(backgroundAgents!.running + backgroundAgents!.idle)} background agent${
          backgroundAgents!.running + backgroundAgents!.idle === 1 ? "" : "s"
        }${backgroundAgents!.running ? ` · ${backgroundAgents!.running} running` : ""}${
          backgroundAgents!.idle ? ` · ${backgroundAgents!.idle} idle` : ""
        }`
      : undefined;
    const runState = getSessionRunState(session);
    const autopilotRun = runState === "busy" && session.agentMode === "autopilot";
    const status = needsUserInput
      ? { kind: "needs-input" as const, label: "Needs your input" }
      : runState === "stalled"
        ? { kind: "warning" as const, label: "Stalled" }
        : autopilotRun
          ? { kind: "autopilot" as const, label: "Autopilot working" }
          : runState === "busy"
            ? { kind: "working" as const, label: "Working" }
            : unread
              ? { kind: "unread" as const, label: "New results" }
              : null;
    const { onClick: guardedClick, ...longPressBindings } = bindLongPress(id, () => onSelectSession(id));

    const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
      const canBulkSelect = !!onBulkAction && !session.archived;
      const isToggleKey = canBulkSelect && (e.metaKey || e.ctrlKey);
      const isRangeKey = canBulkSelect && e.shiftKey;

      if (isRangeKey) {
        e.preventDefault();
        setSelectMode(true);
        const anchorIndex = anchorRef.current
          ? activeSessions.findIndex((activeSession) => activeSession.sessionId === anchorRef.current)
          : -1;
        const currentIndex = activeSessions.findIndex((activeSession) => activeSession.sessionId === id);
        if (anchorIndex >= 0 && currentIndex >= 0) {
          const start = Math.min(anchorIndex, currentIndex);
          const end = Math.max(anchorIndex, currentIndex);
          const rangeIds = activeSessions.slice(start, end + 1).map((activeSession) => activeSession.sessionId);
          setSelectedIds((prev) => {
            if (isToggleKey) {
              const next = new Set(prev);
              for (const rangeId of rangeIds) next.add(rangeId);
              return next;
            }
            return new Set(rangeIds);
          });
          return;
        }
        setSelectedIds((prev) => {
          if (isToggleKey) {
            const next = new Set(prev);
            next.add(id);
            return next;
          }
          return new Set([id]);
        });
        anchorRef.current = id;
        return;
      }

      if (isToggleKey) {
        e.preventDefault();
        setSelectMode(true);
        toggleSelect(id);
        anchorRef.current = id;
        return;
      }

      if (selectMode && onBulkAction) {
        toggleSelect(id);
        anchorRef.current = id;
        return;
      }

      guardedClick();
      if (!session.archived) anchorRef.current = id;
    };

    return (
      <div key={id} className={`group relative min-w-0${isExiting ? " animate-session-exit" : ""}`}>
        <button
          ref={(element) => {
            if (element) {
              sessionButtonRefs.current.set(id, element);
            } else {
              sessionButtonRefs.current.delete(id);
            }
          }}
          {...(selectMode ? {} : longPressBindings)}
          onClick={handleClick}
          title={[
            session.summary || id,
            logSize ? (logSize.label ? `${logSize.label} · ${logSize.size}` : `${logSize.size} log`) : null,
          ].filter(Boolean).join(" · ")}
          className={`w-full min-w-0 overflow-hidden text-left px-3 ${s.itemPadding} rounded-md text-sm select-none no-callout transition-all duration-150 ${
            selectMode && isSelected
              ? "bg-bg-hover ring-1 ring-border"
              : ctxMenu?.id === id
                ? "bg-bg-hover ring-1 ring-border"
                : isActive
                  ? "bg-bg-hover"
                  : "hover:bg-bg-hover"
          } ${isTarget(id) ? "scale-[0.97] bg-bg-hover" : ""} ${isArch || isArchiving ? "opacity-50" : ""} ${
            triggerLabel && !selectMode ? "pb-12 md:pb-8" : ""
          }`}
        >
          <div className={`${unread ? s.titleClass.replace("font-medium", "font-semibold") : s.titleClass} flex items-center min-w-0`}>
            {selectMode ? (
              isSelected
                ? <SquareCheckBig size={14} className="text-accent shrink-0 mr-1.5" />
                : <Square size={14} className="text-text-muted shrink-0 mr-1.5" />
            ) : isArchiving ? (
              <Loader2 size={10} className={`${s.dotSize} animate-spin text-text-muted shrink-0`} />
            ) : showBackgroundAgents ? (
              <span title={backgroundAgentsTitle} className={`inline-flex ${s.dotSize} shrink-0 items-center justify-center`}>
                <Bot
                  size={12}
                  className={`text-agent shrink-0${backgroundAgentsRunning ? " animate-pulse" : ""}`}
                />
              </span>
            ) : (
              <span className={`inline-flex ${s.dotSize} shrink-0 items-center justify-center`}>
                {status && <StatusIcon kind={status.kind} label={status.label} />}
              </span>
            )}
            {session.triggeredBy === "schedule" && session.triggerActive && (
              <span title={`Started by trigger: ${session.triggerName ?? ""}`} className="inline-flex shrink-0 mr-0.5">
                <Zap size={10} className="text-text-faint" aria-hidden="true" />
              </span>
            )}
            <span className="truncate">
              {session.annexName && <span className="text-text-faint" title="Annex device">{session.annexName} · </span>}
              {session.summary || id.slice(0, 8)}
            </span>
            {!isArch && id === coordinatorId && <span className="ml-2 inline-flex shrink-0 items-center gap-1 text-xs font-medium text-accent">
              <Compass size={14} aria-hidden /> Coordinator
            </span>}
            {helmPins.ids.has(id) && (
              <span className="ml-1.5 shrink-0 text-text-secondary" title="Pinned to Helm multi-view">
                <ShipWheel size={13} aria-label="Pinned to Helm multi-view" />
              </span>
            )}
          </div>
          <div className={`${s.metaClass} ${selectMode ? "pl-5" : s.metaIndent} truncate`}>
            {isArchiving ? "Archiving…" : needsUserInput ? "Needs answer" : timeAgo(getSessionActivityTime(session))}
            {autopilotRun && !needsUserInput && !isArchiving && (
              <>
                {" · "}
                <span className="font-medium text-agent">Autopilot</span>
              </>
            )}
            {session.externallyInUse && (
              <>
                {" · "}
                <span
                  className="inline-flex items-center gap-0.5 align-middle font-medium text-info"
                  title="This session is open in another Copilot client"
                >
                  <Terminal size={9} className="shrink-0" aria-hidden="true" />
                  <span>Open elsewhere</span>
                </span>
              </>
            )}
            {logSize?.label && (
              <>
                {" · "}
                <span
                  className={logSize.level === "very-large"
                    ? "inline-flex items-center gap-0.5 align-middle font-medium text-warning"
                    : "font-medium text-text-secondary"}
                  title={logSize.hint ?? undefined}
                >
                  {logSize.level === "very-large" && (
                    <TriangleAlert size={9} className="shrink-0" aria-hidden="true" />
                  )}
                  <span className="tabular-nums">{logSize.label} · {logSize.size}</span>
                </span>
              </>
            )}
            {session.context?.branch && ` · ${session.context.branch}`}
            {session.workspace?.overridesTaskWorkspace && (
              <>
                {" · "}
                <span className="text-warning">Overrides task workspace</span>
              </>
            )}
            {session.hasPlan && " · "}
            {session.hasPlan && <ClipboardList size={10} className="inline" />}
            {hasDraft?.(id) && " · "}
            {hasDraft?.(id) && (
              <span title="Has draft">
                <Pencil size={10} className="inline text-warning" />
              </span>
            )}
          </div>
        </button>
        {triggerLabel && !selectMode && (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              setTriggerSheetRestoreFocus(
                sessionButtonRefs.current.get(id) ?? event.currentTarget,
              );
              setTriggerSheetSessionId(id);
            }}
            className={`absolute bottom-1.5 ${s.triggerIndent} inline-flex min-h-10 max-w-[calc(100%-2.5rem)] items-center gap-1 truncate rounded-md px-1.5 py-0.5 text-[10px] font-medium transition-colors md:min-h-0 ${
              triggerRunning
                ? "bg-info-surface text-info hover:bg-info/20"
                : "bg-bg-hover text-text-secondary hover:text-text-primary"
            } ${
              isArch || isArchiving ? "opacity-50" : ""
            }`}
            title={`${triggerLabel}. Open triggers.`}
          >
            {triggerRunning
              ? <Loader2 size={9} className="shrink-0 animate-spin" aria-hidden="true" />
              : <Zap size={10} className="shrink-0" aria-hidden="true" />}
            <span className="truncate">{triggerLabel}</span>
          </button>
        )}
      </div>
    );
  };

  return (
    <div ref={listRef} className={className ?? s.wrapper}>
      {selectMode ? (
        <div className="flex items-center gap-1 mb-1">
          <button
            type="button"
            onClick={exitSelectMode}
            className={`${DS.button.base} ${DS.button.size.sm} ${DS.button.variant.secondary}`}
          >
            Done
          </button>
        </div>
      ) : showQuickChatHeader ? (
        <div className="flex items-center gap-1 mb-1">
          {showNewButton && (
            <button
              type="button"
              onClick={onNewSession}
              className={`${DS.button.base} ${DS.button.size.md} ${DS.button.variant.secondary} flex-1`}
            >
              <NewLabel label={newButtonLabel} />
            </button>
          )}
          {unreadCount > 0 && (
            <button
              onClick={onMarkAllRead}
              className={`${DS.button.base} ${DS.button.icon.md} ${DS.button.variant.ghost}`}
              aria-label="Mark all as read"
              title="Mark all as read"
            >
              <CheckCheck size={14} />
            </button>
          )}
        </div>
      ) : showNewButton ? (
        <button type="button" onClick={onNewSession} className={s.newButton}>
          <NewLabel label={newButtonLabel} />
        </button>
      ) : null}
      {selectMode && onBulkAction && (
        <BulkActionBar
          activeSessions={activeSessions}
          selectedIds={selectedIds}
          onToggleSelect={toggleSelect}
          onBulkAction={handleBulkAction}
          isUnread={isUnread}
        />
      )}
      {showEmptyState && activeSessions.length === 0 && archivedSessions.length === 0 && archivedLoaded !== false && !archivedLoading ? (
        <div className="text-xs text-text-faint px-3 py-1">{variant === "compact" ? "No chats yet" : "No sessions yet"}</div>
      ) : (
        <>
          <div className={s.listGap}>
            {visibleActiveSessions.map(renderItem)}
          </div>
          {canToggleActiveLimit && (
            <button
              type="button"
              aria-expanded={showAllActive}
              onClick={() => setShowAllActive(!showAllActive)}
              className={`w-full px-3 py-1.5 text-left text-xs text-text-muted hover:text-text-secondary transition-colors ${DS.row.touch}`}
            >
              {showAllActive ? "Show fewer" : `Show ${collapsedHiddenCount} more`}
            </button>
          )}
          {!selectMode && (archivedSessions.length > 0 || archivedLoading || (onRequestArchived && !archivedLoaded)) && (
            <>
              <button
                type="button"
                aria-expanded={showArchived}
                onClick={() => {
                  const next = !showArchived;
                  setShowArchived(next);
                  if (!next) setArchivedRenderLimit(ARCHIVED_SESSION_RENDER_PAGE);
                  if (next && onRequestArchived && !archivedLoaded) onRequestArchived();
                }}
                className={`w-full px-3 py-1.5 text-xs text-text-muted hover:text-text-secondary transition-colors mt-2 flex items-center gap-1 ${DS.row.touch}`}
              >
                {showArchived ? <ChevronDown size={10} /> : <ChevronRight size={10} />} Archived{archivedLoaded !== false && !archivedLoading ? ` (${archivedCount})` : ""}
              </button>
              {showArchived && (
                <div className={s.listGap}>
                  {archivedError && archivedSessions.length === 0 ? (
                    <div role="alert" className="flex items-center gap-2 px-3 py-1 text-xs text-text-secondary">
                      <span>Archived sessions could not be loaded.</span>
                      {onRetryArchived && (
                        <Button size="sm" variant="ghost" onClick={onRetryArchived}>Retry</Button>
                      )}
                    </div>
                  ) : archivedSessions.length === 0 && (archivedLoading || !archivedLoaded) ? (
                    <LoadingSkeletonRegion
                      isLoading
                      label="Loading archived sessions"
                      className="px-1 py-1"
                    >
                      <div className="space-y-0.5">
                        {Array.from({ length: 3 }, (_, index) => (
                          <SkeletonRow
                            key={index}
                            leading={false}
                            className={`px-2 ${s.itemPadding}`}
                          />
                        ))}
                      </div>
                    </LoadingSkeletonRegion>
                  ) : (
                    <>
                      {archivedSessions.slice(0, archivedRenderLimit).map(renderItem)}
                      {archivedError && onRetryArchived && archivedRemaining > 0 && (
                        <div role="alert" className="flex items-center gap-2 px-3 py-1 text-xs text-text-secondary">
                          <span>More archived sessions could not be loaded.</span>
                          <Button size="sm" variant="ghost" onClick={onRetryArchived}>Retry</Button>
                        </div>
                      )}
                      {!archivedError && archivedRemaining > 0 && (
                        <button
                          type="button"
                          disabled={archivedLoadingMore}
                          onClick={() => {
                            const nextLimit = archivedRenderLimit + ARCHIVED_SESSION_RENDER_PAGE;
                            setArchivedRenderLimit(nextLimit);
                            if (onLoadMoreArchived && archivedSessions.length < nextLimit) onLoadMoreArchived();
                          }}
                          className={`w-full px-3 py-1.5 text-left text-xs text-text-muted hover:text-text-secondary transition-colors disabled:text-text-faint ${DS.row.touch}`}
                        >
                          {archivedLoadingMore
                            ? "Loading…"
                            : `Show ${Math.min(ARCHIVED_SESSION_RENDER_PAGE, archivedRemaining)} more · ${archivedRemaining} left`}
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}

      {/* Context menu */}
      <SessionContextMenu
        sessions={sessions} ctxMenu={ctxMenu} closeMenu={closeMenu} helmPins={helmPins}
        onStartSelection={onBulkAction && startSelection} isUnread={isUnread}
        tasks={tasks} taskContext={taskContext} coordinatorId={coordinatorId}
        onChooseCoordinator={onChooseCoordinator} onLinkToTask={onLinkToTask} onUnlinkFromTask={onUnlinkFromTask}
        onDeleteSession={onDeleteSession} onForkSession={onForkSession} onReloadSession={onReloadSession}
        onMarkUnread={onMarkUnread} onArchiveSession={onArchiveSession}
      />

      {triggerSheetSessionId && (
        <TriggerSheet
          session={
            sessions.find((session) => session.sessionId === triggerSheetSessionId)
              ?? { sessionId: triggerSheetSessionId }
          }
          restoreFocusTo={triggerSheetRestoreFocus}
          onClose={() => {
            setTriggerSheetSessionId(null);
            setTriggerSheetRestoreFocus(null);
          }}
        />
      )}
    </div>
  );
}
