import { useLayoutEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { AlarmClock, Archive, ArchiveRestore, Bot, ClipboardList, EyeOff, GitFork, HardDrive, Link, Pin, PinOff, RotateCw, SquareCheckBig, Trash2, Unlink } from "lucide-react";
import { fetchModels, isSessionActive, type ModelInfo, type Session, type SessionModelState, type Task } from "../api";
import { getUnreadActivityTime } from "../../shared/session-activity.js";
import { queryClient, queryKeys } from "../queryClient";
import { helmPinLabel, type useHelmPins } from "../helm/helm-pins";
import type useLongPressMenu from "../hooks/useLongPressMenu";
import SessionModelDialog from "./SessionModelDialog";
import TaskPickerDialog from "./TaskPickerDialog";
import ContextMenu, { CtxCopyId, CtxItem, CtxDivider, type ContextMenuPosition } from "./ContextMenu";
import { useSessionModelQuery } from "../hooks/queries/useSessionModel";
import { formatSessionModelLabel } from "../lib/session-model";
import { playbookViewLabel } from "../lib/playbooks";
import { findTaskForSession, isSessionLinkedToTask } from "../lib/task-session-links";
import { describeSessionLogSize } from "../lib/session-log-size";

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getSessionModelSourceLabel(source?: SessionModelState["source"]): string {
  switch (source) {
    case "live": return "Live session";
    case "events": return "Saved in session history";
    case "unknown": return "No saved model state";
    case "starting": return "Starting";
    default: return "Checking session model";
  }
}

export interface SessionMenuActions {
  isUnread?: (sessionId: string, modifiedTime?: string) => boolean;
  onArchiveSession?: (id: string, archived: boolean) => void;
  tasks?: Task[];
  onLinkToTask?: (sessionId: string, taskId: string) => void;
  taskContext?: Task;
  onUnlinkFromTask?: (sessionId: string, taskId: string) => void;
  onDeleteSession?: (sessionId: string) => void;
  onForkSession?: (sessionId: string) => Promise<void> | void;
  onReloadSession?: (sessionId: string) => void;
  onMarkUnread?: (sessionId: string) => void;
}

/** Opens the times to hide a chat from Multiview until, at the menu's own position. */
export type SessionMenuHide = (sessionId: string, position: ContextMenuPosition) => void;

export default function SessionContextMenu({
  onHide, sessions, ctxMenu, closeMenu, helmPins, onStartSelection, isUnread, tasks, taskContext,
  onLinkToTask, onUnlinkFromTask, onDeleteSession,
  onForkSession, onReloadSession, onMarkUnread, onArchiveSession,
}: SessionMenuActions & {
  sessions: Session[];
  ctxMenu: ReturnType<typeof useLongPressMenu<string>>["menu"];
  closeMenu(): void;
  helmPins: ReturnType<typeof useHelmPins>;
  onStartSelection?: (id: string) => void;
  onHide?: SessionMenuHide;
}) {
  const [showTaskPicker, setShowTaskPicker] = useState<string | null>(null);
  const [modelDialogSessionId, setModelDialogSessionId] = useState<string | null>(null);
  const [menuError, setMenuError] = useState<string | null>(null);
  useLayoutEffect(() => setMenuError(null), [ctxMenu?.id]);

  const ctxSession = ctxMenu ? sessions.find((ss) => ss.sessionId === ctxMenu.id) : null;
  const navigate = useNavigate();
  const location = useLocation();
  const menuRef = useRef(ctxMenu);
  menuRef.current = ctxMenu;
  useLayoutEffect(() => {
    closeMenu();
    return () => { menuRef.current = null; };
  }, [location.key, closeMenu]);
  const pinnedToHelm = !!ctxMenu && helmPins.ids.has(ctxMenu.id);
  // A Multiview pane whose chat did not load has no session, and must still be able to leave.
  const canPinFromMenu = ctxSession ? !ctxSession.isOptimistic : !!onHide;
  const ctxLogSize = describeSessionLogSize(ctxSession?.eventLogSizeBytes);

  // Find which task (if any) the context-menu'd session is linked to
  const ctxLinkedTask = ctxMenu && tasks
    ? findTaskForSession(tasks, ctxMenu.id, ctxSession)
    : null;
  const canSelectFromMenu = !!onStartSelection && !!ctxSession && !ctxSession.archived;
  const canReloadFromMenu = !!onReloadSession && !!ctxSession;
  const canForkFromMenu = !!onForkSession && !!ctxSession;
  const canArchiveFromMenu = !!onArchiveSession && !!ctxSession;
  const ctxUnreadTime = ctxSession && getUnreadActivityTime(ctxSession);
  const canMarkUnreadFromMenu = !!ctxSession
    && !!onMarkUnread
    && !!ctxUnreadTime
    && !isUnread?.(ctxSession.sessionId, ctxUnreadTime);
  const canLinkToTaskFromMenu = !!ctxSession && !!onLinkToTask && !!tasks;
  const canUnlinkFromTaskFromMenu = !!ctxSession && !!taskContext && !!onUnlinkFromTask;
  const canDeleteFromMenu = !!onDeleteSession && !!ctxSession;
  const hasEditSection =
    canForkFromMenu
    || canArchiveFromMenu
    || canMarkUnreadFromMenu
    || canLinkToTaskFromMenu
    || canUnlinkFromTaskFromMenu;

  const ctxModelQuery = useSessionModelQuery(ctxSession?.sessionId);
  // Names models for the context menu from whatever the app already loaded; it never fetches.
  const cachedModelsQuery = useQuery<ModelInfo[]>({
    queryKey: queryKeys.models,
    queryFn: fetchModels,
    enabled: false,
  }, queryClient);
  const modelDialogSession = modelDialogSessionId
    ? sessions.find((session) => session.sessionId === modelDialogSessionId)
    : null;

  return (
    <>
      {ctxMenu && (
        <ContextMenu position={ctxMenu} onClose={closeMenu}>
          {taskContext && tasks && ctxSession && tasks.some(task => task.id !== taskContext.id && isSessionLinkedToTask(task, ctxSession)) && (
            <div className="truncate px-3 py-1.5 text-xs text-text-secondary" title={taskContext.title}>On: {taskContext.title}</div>
          )}
          {canSelectFromMenu && (
            <CtxItem
              icon={<SquareCheckBig size={14} />}
              label="Select"
              onClick={() => {
                onStartSelection(ctxMenu.id);
                closeMenu();
              }}
            />
          )}
          <CtxCopyId id={ctxMenu.id} label="Copy Session ID" onClose={closeMenu} onError={setMenuError} />
          {canPinFromMenu && (
            <CtxItem
              icon={pinnedToHelm ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
              label={helmPinLabel(pinnedToHelm)}
              singleLine
              title="Applies to every device on this Bridge"
              disabled={helmPins.disabled}
              onClick={async () => {
                setMenuError(null);
                try {
                  await helmPins.setPin(ctxMenu.id, !pinnedToHelm);
                  if (menuRef.current !== ctxMenu) return;
                  closeMenu();
                  if (!pinnedToHelm) navigate(`/helm?c=${encodeURIComponent(ctxMenu.id)}`);
                } catch (error) {
                  if (menuRef.current === ctxMenu) setMenuError(getErrorMessage(error));
                }
              }}
            />
          )}
          {onHide && (
            <CtxItem icon={<AlarmClock size={14} aria-hidden="true" />} label="Hide until…" onClick={() => {
              closeMenu();
              onHide(ctxMenu.id, { x: ctxMenu.x, y: ctxMenu.y });
            }} />
          )}
          {(menuError || helmPins.error) && (
            <div className="mx-3 my-2 text-xs text-error" role="alert">
              {menuError ?? helmPins.error}
            </div>
          )}
          {canReloadFromMenu && (
            <CtxItem
              icon={<RotateCw size={14} />}
              label="Reload MCPs"
              disabled={isSessionActive(ctxSession)}
              onClick={() => {
                onReloadSession(ctxSession.sessionId);
                closeMenu();
              }}
            />
          )}
          {ctxSession && (
            <>
              <CtxDivider />
              <div className="px-3 py-2 flex items-start gap-2 text-xs">
                <Bot size={14} className="shrink-0 text-text-muted mt-0.5" />
                <div className="min-w-0">
                  <div className="text-text-faint">Session model</div>
                  <div
                    className={`truncate ${ctxModelQuery.error ? "text-error" : "text-text-secondary"}`}
                    title={ctxModelQuery.error ? getErrorMessage(ctxModelQuery.error) : undefined}
                  >
                    {ctxModelQuery.error
                      ? "Unable to load model"
                      : formatSessionModelLabel(ctxModelQuery.data, cachedModelsQuery.data)}
                  </div>
                  {playbookViewLabel(ctxModelQuery.data?.playbook) && (
                    <div className="truncate text-text-secondary">
                      Playbook: {playbookViewLabel(ctxModelQuery.data?.playbook)}
                    </div>
                  )}
                  <div className="text-[10px] text-text-faint">
                    {ctxModelQuery.isFetching && ctxModelQuery.data
                      ? "Refreshing..."
                      : getSessionModelSourceLabel(ctxModelQuery.data?.source)}
                  </div>
                </div>
              </div>
              <CtxItem
                icon={<Bot size={14} />}
                label="Change Model..."
                disabled={isSessionActive(ctxSession)}
                title={isSessionActive(ctxSession) ? "This session is busy" : "Change only this session's model"}
                onClick={() => {
                  setModelDialogSessionId(ctxSession.sessionId);
                  closeMenu();
                }}
              />
            </>
          )}
          {(hasEditSection || canDeleteFromMenu || ctxLogSize) && <CtxDivider />}
          {ctxLogSize && (
            <div className="flex items-start gap-2 px-3 py-2 text-xs">
              <HardDrive size={14} className="mt-0.5 shrink-0 text-text-muted" />
              <div className="min-w-0">
                <div className="text-text-faint">Chat log size</div>
                <div className="tabular-nums text-text-secondary">
                  {ctxLogSize.size}
                  {ctxLogSize.label && (
                    <>
                      {" · "}
                      <span className={ctxLogSize.level === "very-large" ? "font-medium text-warning" : "font-medium"}>
                        {ctxLogSize.label}
                      </span>
                    </>
                  )}
                </div>
                {ctxLogSize.hint && (
                  <div className="max-w-56 text-[10px] text-text-faint">{ctxLogSize.hint}</div>
                )}
              </div>
            </div>
          )}
          {canForkFromMenu && (
            <CtxItem
              icon={<GitFork size={14} />}
              label="Fork"
              disabled={isSessionActive(ctxSession)}
              title={isSessionActive(ctxSession) ? "This session is busy" : "Create a new branch from this session"}
              onClick={() => {
                setMenuError(null);
                void Promise.resolve(onForkSession(ctxSession.sessionId))
                  .then(() => { if (menuRef.current === ctxMenu) closeMenu(); })
                  .catch((error) => {
                    if (menuRef.current === ctxMenu) setMenuError(`Fork failed: ${getErrorMessage(error)}`);
                  });
              }}
            />
          )}
          {canArchiveFromMenu && (
            <CtxItem
              icon={ctxSession.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
              label={ctxSession.archived ? "Unarchive" : "Archive"}
              onClick={() => {
                onArchiveSession(ctxSession.sessionId, !ctxSession.archived);
                closeMenu();
              }}
            />
          )}
          {canMarkUnreadFromMenu && (
            <CtxItem
              icon={<EyeOff size={14} />}
              label="Mark Unread"
              onClick={() => {
                onMarkUnread(ctxSession.sessionId);
                closeMenu();
              }}
            />
          )}
          {/* Link or move session to a task */}
          {canLinkToTaskFromMenu && (
            <>
              {!taskContext && ctxLinkedTask && (
                <div className="px-3 py-1.5 text-text-faint flex items-center gap-2 text-xs">
                  <ClipboardList size={14} />
                  <span className="truncate">On: {ctxLinkedTask.title}</span>
                </div>
              )}
              <CtxItem
                icon={<Link size={14} />}
                label={taskContext || ctxLinkedTask ? "Move to Task…" : "Link to Task…"}
                onClick={() => {
                  const sid = ctxSession.sessionId;
                  closeMenu();
                  setShowTaskPicker(sid);
                }}
              />
            </>
          )}
          {/* Task-linked sessions: unlink from current task */}
          {canUnlinkFromTaskFromMenu && (
            <CtxItem
              icon={<Unlink size={14} />}
              label="Unlink from Task"
              tone="warning"
              onClick={() => {
                onUnlinkFromTask(ctxSession.sessionId, taskContext.id);
                closeMenu();
              }}
            />
          )}
          {/* Delete session */}
          {hasEditSection && canDeleteFromMenu && <CtxDivider />}
          {canDeleteFromMenu && (
            <>
              <CtxItem
                icon={<Trash2 size={14} />}
                label="Delete"
                tone="danger"
                disabled={isSessionActive(ctxSession)}
                onClick={() => {
                  onDeleteSession(ctxSession.sessionId);
                  closeMenu();
                }}
              />
            </>
          )}
        </ContextMenu>
      )}

      {modelDialogSessionId && (
        <SessionModelDialog
          sessionId={modelDialogSessionId}
          sessionSummary={modelDialogSession?.summary}
          busy={!!modelDialogSession && isSessionActive(modelDialogSession)}
          inTask={Boolean(taskContext || (tasks && findTaskForSession(tasks, modelDialogSessionId, modelDialogSession)))}
          helm={modelDialogSession?.helm}
          onClose={() => setModelDialogSessionId(null)}
        />
      )}

      {/* Task picker dialog (global variant) */}
      {showTaskPicker && tasks && onLinkToTask && (
        <TaskPickerDialog
          tasks={tasks}
          onSelect={(taskId) => {
            onLinkToTask(showTaskPicker, taskId);
            setShowTaskPicker(null);
          }}
          onClose={() => setShowTaskPicker(null)}
        />
      )}
    </>
  );
}
