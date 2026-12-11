import { useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { Session } from "../api";
import SessionContextMenu, { type SessionMenuActions } from "../components/SessionContextMenu";
import { useUnlinkTaskChat } from "../components/TaskSessionList";
import { ChooseCoordinator } from "../components/task-sections/ChooseCoordinator";
import { coordinatorFor } from "../components/task-sections/TeamCard";
import { DS, cx } from "../design/tokens";
import { useTaskTeam } from "../hooks/queries/useTaskTeam";
import useLongPressMenu from "../hooks/useLongPressMenu";
import { getSessionPath } from "../lib/session-path";
import { findTaskForSession } from "../lib/task-session-links";
import { paneSource, type HelmPane } from "./helm-panes";
import type { useHelmPins } from "./helm-pins";

export interface PinnedChatActions extends Required<Pick<SessionMenuActions,
  "tasks" | "isUnread" | "onArchiveSession" | "onDeleteSession" | "onReloadSession" | "onMarkUnread" | "onLinkToTask"
>> {
  sessions: Session[];
  onForkChat(sessionId: string, taskId?: string): Promise<void>;
  onSelectChats(session: Session, taskId?: string): void;
  onTasksChanged(): void;
}

export function usePinnedChatHeaders(
  actions: PinnedChatActions,
  pins: ReturnType<typeof useHelmPins>,
  panes: HelmPane[],
  visible: readonly string[],
  exiting: ReadonlySet<string>,
) {
  const navigate = useNavigate();
  const { menu, bind, closeMenu, isTarget } = useLongPressMenu<string>();
  const [preferred, setPreferred] = useState<string>();
  const unlink = useUnlinkTaskChat(actions.onTasksChanged);
  const sessions = panes.flatMap(pane => pane.kind === "chat" ? [pane.session] : []);
  const id = preferred ?? menu?.id;
  const session = sessions.find(chat => chat.sessionId === id);
  const taskFor = (chat: Session) => findTaskForSession(actions.tasks, chat.sessionId, chat);
  const task = session && taskFor(session);
  const team = useTaskTeam(task?.status === "active" ? task.id : "").data;
  if (menu && (!session || !visible.includes(menu.id) || exiting.has(menu.id))) closeMenu();
  if (preferred && (!task || task.status !== "active")) setPreferred(undefined);

  function title(pane: HelmPane | null, children: ReactNode, tooltip?: string) {
    const layout = "flex min-w-0 flex-1 items-center gap-[inherit]";
    if (pane?.kind !== "chat") return <div className={layout} title={tooltip}>{children}</div>;
    const { sessionId } = pane;
    const taskId = taskFor(pane.session)?.id ?? pane.session.linkedTaskIds?.[0];
    const label = `Open ${pane.title} · ${paneSource(pane)}`;
    return (
      <Link
        to={getSessionPath({ sessionId, taskId })}
        aria-label={label}
        title={tooltip ? `Open ${tooltip}` : label}
        data-chat-header=""
        data-no-swipe=""
        className={cx(layout, DS.focus, DS.row.touch, DS.row.interactive, "select-none no-callout self-stretch rounded text-left hover:underline", (isTarget(sessionId) || menu?.id === sessionId) && "bg-bg-hover")}
        {...bind(sessionId, () => {})}
      >{children}</Link>
    );
  }

  // Fixed menus belong outside the grid's size containers and must survive pane changes.
  const overlay = (
    <div data-no-swipe="" className="contents">
      <SessionContextMenu
        {...actions} sessions={sessions} helmPins={pins} ctxMenu={menu} closeMenu={closeMenu}
        taskContext={task} onUnlinkFromTask={unlink}
        onLinkToTask={session?.linkedTaskIds?.length ? undefined : actions.onLinkToTask}
        onForkSession={sid => actions.onForkChat(sid, task?.id ?? session?.linkedTaskIds?.[0])}
        onStartSelection={session && (() => actions.onSelectChats(session, task?.id ?? session.linkedTaskIds?.[0]))}
        coordinatorId={coordinatorFor(team, task?.status === "active")}
        onChooseCoordinator={team && task?.status === "active" ? setPreferred : undefined}
      />
      {preferred && team && task && session && (
        <ChooseCoordinator taskId={task.id} preferred={preferred} team={team}
          sessions={[session, ...actions.sessions.filter(chat => chat.sessionId !== preferred)]}
          onClose={() => setPreferred(undefined)}
          onSelect={sessionId => navigate(getSessionPath({ sessionId, taskId: task.id }))} />
      )}
    </div>
  );
  return { title, overlay, open: !!menu || !!preferred };
}
