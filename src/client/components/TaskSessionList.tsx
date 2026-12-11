import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "../queryClient";
import type { BatchAction, Session, Task } from "../api";
import { unlinkResource } from "../api";
import { sortTaskSessions } from "../task-panel-preview";
import { getTaskPanelDisclosureExpanded, setTaskPanelDisclosureExpanded } from "../task-panel-disclosure-state";
import SessionList from "./SessionList";
import { useTaskArchivedSessionsQuery } from "../hooks/queries/useTaskArchivedSessions";

interface TaskSessionListProps {
  task: Task;
  coordinatorId?: string;
  teamRun?: import("../../shared/team-run").TeamRun;
  onChooseCoordinator?: (id: string) => void;
  linkedSessions: Session[];
  activeSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  onNewSession: (taskId: string) => void;
  showEmptyState?: boolean;
  isUnread?: (sessionId: string, modifiedTime?: string) => boolean;
  onArchiveSession?: (id: string, archived: boolean) => void;
  archivingIds?: Set<string>;
  exitingIds?: Set<string>;
  onUnlinkFromTask?: (sessionId: string, taskId: string) => void;
  onTasksChanged?: () => void;
  onDeleteSession?: (sessionId: string) => void;
  onForkSession?: (sessionId: string) => void;
  onReloadSession?: (sessionId: string) => void;
  onMarkUnread?: (sessionId: string) => void;
  onBulkAction?: (action: BatchAction, sessionIds: string[]) => void;
  hasDraft?: (sessionId: string) => boolean;
  className?: string;
  /** False hides the embedded new-chat button (e.g. when the parent already provides one). */
  showNewButton?: boolean;
  activeLimit?: number;
}

export default function TaskSessionList({
  task,
  coordinatorId,
  teamRun,
  onChooseCoordinator,
  linkedSessions,
  activeSessionId,
  onSelectSession,
  onNewSession,
  showEmptyState = true,
  isUnread,
  onArchiveSession,
  archivingIds,
  exitingIds,
  onUnlinkFromTask,
  onTasksChanged,
  onDeleteSession,
  onForkSession,
  onReloadSession,
  onMarkUnread,
  onBulkAction,
  hasDraft,
  className,
  showNewButton = true,
  activeLimit,
}: TaskSessionListProps) {
  const queryClient = useQueryClient();
  const [archivedRequestedTaskId, setArchivedRequestedTaskId] = useState<string | null>(null);
  const [chatExpansion, setChatExpansion] = useState(() => ({
    taskId: task.id,
    expanded: getTaskPanelDisclosureExpanded(task.id, "chats"),
  }));
  const showAllActive = chatExpansion.taskId === task.id
    ? chatExpansion.expanded
    : getTaskPanelDisclosureExpanded(task.id, "chats");
  const archivedRequested = archivedRequestedTaskId === task.id;
  const archivedQuery = useTaskArchivedSessionsQuery(task.id, archivedRequested);
  const archivedPages = archivedQuery.data?.pages;
  const archivedTotal = archivedPages?.[archivedPages.length - 1]?.total;
  // Active sessions come from the shared list; archived ones are paged from the task, not globally.
  const sortedSessions = useMemo(() => {
    const active = linkedSessions.filter((session) => !session.archived);
    const activeIds = new Set(active.map((session) => session.sessionId));
    const seenArchivedIds = new Set<string>();
    const archived = (archivedPages ?? [])
      .flatMap((page) => page.sessions)
      .filter((session) => {
        if (activeIds.has(session.sessionId) || seenArchivedIds.has(session.sessionId)) return false;
        seenArchivedIds.add(session.sessionId);
        return true;
      })
      .map((session) => ({ ...session, archived: true }));
    return [...sortTaskSessions(active), ...archived];
  }, [archivedPages, linkedSessions]);
  // A link change elsewhere alters the archived pages (server pages current links), so reload them.
  const linksRevision = task.sessionLinksRevision;
  const previousLinksRevisionRef = useRef(linksRevision);
  useEffect(() => {
    const previous = previousLinksRevisionRef.current;
    previousLinksRevisionRef.current = linksRevision;
    if (!archivedRequested || linksRevision === previous) return;
    void queryClient.resetQueries({ queryKey: queryKeys.taskArchivedSessions(task.id) });
  }, [archivedRequested, linksRevision, queryClient, task.id]);
  const archivedLoaded = archivedRequested && archivedQuery.isSuccess;
  const hasArchivedCandidates = task.sessionCount > linkedSessions.filter((session) => !session.archived).length;

  return (
    <SessionList
      key={task.id}
      variant="compact"
      sessions={sortedSessions}
      activeSessionId={activeSessionId}
      onSelectSession={onSelectSession}
      onNewSession={() => onNewSession(task.id)}
      newButtonLabel="+ New Chat"
      showEmptyState={showEmptyState}
      isUnread={isUnread}
      onArchiveSession={onArchiveSession}
      archivingIds={archivingIds}
      exitingIds={exitingIds}
      taskContext={task}
      coordinatorId={coordinatorId}
      teamRun={coordinatorId === teamRun?.coordinatorId ? teamRun : undefined}
      onChooseCoordinator={onChooseCoordinator}
      onUnlinkFromTask={
        onUnlinkFromTask
          ?? (async (sessionId, taskId) => {
            await unlinkResource(taskId, {
              type: "session",
              sessionId,
            });
            void queryClient.invalidateQueries({ queryKey: queryKeys.taskArchivedSessions(taskId) });
            onTasksChanged?.();
          })
      }
      onDeleteSession={onDeleteSession}
      onForkSession={onForkSession}
      onReloadSession={onReloadSession}
      onMarkUnread={onMarkUnread}
      onBulkAction={onBulkAction}
      hasDraft={hasDraft}
      onRequestArchived={hasArchivedCandidates || archivedRequested ? () => setArchivedRequestedTaskId(task.id) : undefined}
      archivedLoaded={hasArchivedCandidates || archivedRequested ? archivedLoaded : true}
      archivedLoading={archivedRequested && archivedQuery.isPending}
      archivedTotal={archivedTotal}
      onLoadMoreArchived={archivedQuery.hasNextPage ? () => { void archivedQuery.fetchNextPage(); } : undefined}
      archivedLoadingMore={archivedQuery.isFetchingNextPage}
      archivedError={archivedRequested && (archivedQuery.isError || archivedQuery.isFetchNextPageError)}
      onRetryArchived={() => {
        if (archivedQuery.isFetchNextPageError) void archivedQuery.fetchNextPage();
        else void archivedQuery.refetch();
      }}
      showNewButton={showNewButton}
      activeLimit={activeLimit}
      showAllActive={activeLimit !== undefined ? showAllActive : undefined}
      onShowAllActiveChange={activeLimit !== undefined ? (expanded) => {
        setTaskPanelDisclosureExpanded(task.id, "chats", expanded);
        setChatExpansion({ taskId: task.id, expanded });
      } : undefined}
      className={className}
    />
  );
}
