import { useState, useMemo, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { type EnrichedTaskData, type Task, type Session, type TaskPatch } from "../../api";
import { getUnreadActivityTime } from "../../../shared/session-activity.js";
import { Bell, BellOff, Eye, Play, CheckCircle, Archive, ArchiveRestore, Trash2, CalendarDays, X, ArrowUpDown, FolderTree, Pencil, Plus } from "lucide-react";
import { queryKeys } from "../../queryClient";
import { useTaskChecklistItemsQuery } from "../../hooks/queries/useChecklistItems";
import {
  getTaskCompletionCounts,
  getTaskCompletionState,
  shouldShowTaskArchiveToggle,
} from "../../task-completion-helpers";
import ContextMenu, { CtxCopyId, CtxItem, CtxDivider } from "../ContextMenu";
import { countTaskUnread } from "../../hooks/useTaskIndicators";
import { getTaskKindLabel, getTaskKindUpdate, isOngoingTask } from "../../task-kind";
import TaskDeferralDialog from "../TaskDeferralDialog";
import { revisitInDays } from "../../lib/task-revisit";

type TaskMenuUpdates = {
  kind?: TaskPatch["kind"];
  doneWhen?: TaskPatch["doneWhen"];
  muted?: TaskPatch["muted"];
  status?: TaskPatch["status"];
  nextTouchAt?: TaskPatch["nextTouchAt"];
  completionAction?: TaskPatch["completionAction"];
};

interface TaskContextMenuActions {
  markRead?: (sessionId: string, readThroughActivityAt?: string) => void;
  onUpdateTask?: (taskId: string, updates: TaskMenuUpdates) => void;
  onDeleteTask?: (taskId: string) => void;
  onAddSubtask?: () => void;
  onRename?: () => void;
  /** Opens the picker for the task this one goes under. */
  onMoveTo?: () => void;
  /** Shows drag handles. Passed only when the list can be arranged. */
  onStartReorder?: () => void;
}

interface TaskContextMenuProps {
  task: Task;
  position: { x: number; y: number };
  sessionMap: Map<string, Session>;
  isUnread?: (sessionId: string, modifiedTime?: string) => boolean;
  activeSessionId?: string | null;
  actions: TaskContextMenuActions;
  onClose: () => void;
  /** Items for the screen that opened the menu, shown first. Each receives the menu's close. */
  renderLeadingItems?: (closeMenu: () => void) => ReactNode;
}

export default function TaskContextMenu({
  task,
  position,
  sessionMap,
  isUnread,
  activeSessionId,
  actions,
  onClose: closeMenu,
  renderLeadingItems,
}: TaskContextMenuProps) {
  const { markRead, onUpdateTask, onDeleteTask, onAddSubtask, onRename, onMoveTo, onStartReorder } = actions;
  const queryClient = useQueryClient();
  const checklistItemsQuery = useTaskChecklistItemsQuery(task.id);

  const [deferralOpen, setDeferralOpen] = useState(false);

  const unreadCount = useMemo(() => {
    if (!isUnread) return 0;
    return countTaskUnread(task, sessionMap, isUnread, activeSessionId);
  }, [task, sessionMap, isUnread, activeSessionId]);
  const completionState = useMemo(() => {
    const checklistItems = checklistItemsQuery.data ?? [];
    const enriched = queryClient.getQueryData<EnrichedTaskData>(queryKeys.taskEnriched(task.id));
    const linkedSessions = task.activeSessionIds
      .map((sessionId) => sessionMap.get(sessionId))
      .filter((session): session is Session => Boolean(session));

    const counts = getTaskCompletionCounts({
      checklistItems,
      linkedSessions,
      pullRequests: enriched?.pullRequests?.length
        ? enriched.pullRequests
        : task.pullRequests.map(() => ({ status: null })),
    });

    return getTaskCompletionState(task, counts, {
      checklistLoaded: checklistItemsQuery.data !== undefined,
    });
  }, [checklistItemsQuery.data, queryClient, sessionMap, task]);
  const showArchiveToggle = shouldShowTaskArchiveToggle(task, completionState);
  const nextKind = isOngoingTask(task) ? "task" : "ongoing";
  const kindUpdate = onUpdateTask ? getTaskKindUpdate(task, nextKind) : null;
  const kindChangeClearsDefinition = kindUpdate?.kind === "ongoing" && Boolean(task.doneWhen?.trim());

  if (deferralOpen) return <TaskDeferralDialog task={task} onClose={closeMenu} />;

  return (
    <ContextMenu position={position} onClose={closeMenu}>
      {renderLeadingItems && (
        <>
          {renderLeadingItems(closeMenu)}
          <CtxDivider />
        </>
      )}
      {(onAddSubtask || onRename || onMoveTo || onStartReorder) && (
        <>
          {onAddSubtask && <CtxItem icon={<Plus size={14} />} label="New subtask" onClick={() => { closeMenu(); onAddSubtask(); }} />}
          {onRename && <CtxItem icon={<Pencil size={14} />} label="Rename" onClick={() => { closeMenu(); onRename(); }} />}
          {onMoveTo && <CtxItem icon={<FolderTree size={14} />} label="Move under…" onClick={() => { closeMenu(); onMoveTo(); }} />}
          {onStartReorder && <CtxItem icon={<ArrowUpDown size={14} />} label="Arrange tasks" onClick={() => { closeMenu(); onStartReorder(); }} />}
          <CtxDivider />
        </>
      )}
      {/* Mark all as read */}
      {markRead && (
        <CtxItem
          icon={<Eye size={14} />}
          label={`Mark all as read${unreadCount > 0 ? ` (${unreadCount})` : ""}`}
          disabled={unreadCount === 0}
          onClick={() => {
            for (const sid of task.activeSessionIds) {
              const session = sessionMap.get(sid);
              if (session && !session.archived && isUnread?.(sid, getUnreadActivityTime(session))) {
                markRead(sid, getUnreadActivityTime(session));
              }
            }
            closeMenu();
          }}
        />
      )}
      {onUpdateTask && (
        <CtxItem
          icon={task.muted ? <Bell size={14} /> : <BellOff size={14} />}
          label={task.muted ? "Unmute unread indicators" : "Mute unread indicators"}
          onClick={() => { onUpdateTask(task.id, { muted: !task.muted }); closeMenu(); }}
        />
      )}

      <CtxCopyId id={task.id} label="Copy Task ID" onClose={closeMenu} />

      <CtxDivider />

      {/* Status changes */}
      {kindUpdate && (
        <CtxItem
          label={`Change kind to ${getTaskKindLabel(kindUpdate.kind).toLowerCase()}${kindChangeClearsDefinition ? "…" : ""}`}
          title={kindChangeClearsDefinition ? "This clears the current Done when definition." : undefined}
          onClick={() => {
            if (
              kindChangeClearsDefinition
              && !window.confirm("Make this ongoing? Its Done when will be cleared.")
            ) return;
            onUpdateTask?.(task.id, kindUpdate);
            closeMenu();
          }}
        />
      )}
      {onUpdateTask && task.status !== "active" && completionState.ctaState !== "completed" && (
        <CtxItem
          icon={<Play size={14} />}
          label="Set Active"
          onClick={() => { onUpdateTask(task.id, { status: "active" }); closeMenu(); }}
        />
      )}
      {onUpdateTask && !isOngoingTask(task) && (task.status !== "archived" || completionState.ctaState === "completed") && (
        <CtxItem
          icon={<CheckCircle size={14} />}
          label={completionState.ctaLabel}
          disabled={!completionState.ctaNextStatus && !completionState.ctaCompletionAction}
          title={completionState.ctaDescription}
          onClick={() => {
            if (completionState.ctaCompletionAction) {
              onUpdateTask(task.id, { completionAction: completionState.ctaCompletionAction });
              closeMenu();
              return;
            }
            const nextStatus = completionState.ctaNextStatus;
            if (!nextStatus) return;
            onUpdateTask(task.id, { status: nextStatus });
            closeMenu();
          }}
        />
      )}
      {onUpdateTask && showArchiveToggle && (
        <CtxItem
          icon={task.status === "archived" ? <ArchiveRestore size={14} /> : <Archive size={14} />}
          label={task.status === "archived" ? "Unarchive" : "Archive"}
          onClick={() => {
            onUpdateTask(task.id, { status: task.status === "archived" ? "active" : "archived" });
            closeMenu();
          }}
        />
      )}
      {onUpdateTask && task.status === "active" && (
        <>
          <CtxDivider />
          <CtxItem
            icon={<CalendarDays size={14} />}
            label={task.deferred ? "Resume task…" : "Defer task…"}
            onClick={() => setDeferralOpen(true)}
          />
          <CtxItem
            icon={<CalendarDays size={14} />}
            label="Revisit tomorrow"
            onClick={() => { onUpdateTask(task.id, { nextTouchAt: revisitInDays(1) }); closeMenu(); }}
          />
          <CtxItem
            icon={<CalendarDays size={14} />}
            label="Revisit next week"
            onClick={() => { onUpdateTask(task.id, { nextTouchAt: revisitInDays(7) }); closeMenu(); }}
          />
          <CtxItem
            icon={<X size={14} />}
            label="Clear revisit date"
            disabled={!task.nextTouchAt}
            onClick={() => { onUpdateTask(task.id, { nextTouchAt: null }); closeMenu(); }}
          />
        </>
      )}

      {/* Delete */}
      {onDeleteTask && (
        <>
          <CtxDivider />
          <CtxItem
            icon={<Trash2 size={14} />}
            label="Delete"
            tone="danger"
            onClick={() => { onDeleteTask(task.id); closeMenu(); }}
          />
        </>
      )}
    </ContextMenu>
  );
}
