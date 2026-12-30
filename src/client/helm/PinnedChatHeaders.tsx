import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight } from "lucide-react";
import type { Session } from "../api";
import SessionContextMenu, { type SessionMenuActions, type SessionMenuHide } from "../components/SessionContextMenu";
import { useUnlinkTaskChat } from "../components/TaskSessionList";
import { DS, cx } from "../design/tokens";
import useLongPressMenu from "../hooks/useLongPressMenu";
import { getSessionPath } from "../lib/session-path";
import { findTaskForSession } from "../lib/task-session-links";
import { isPaneEmpty, paneSource, paneTitle, type HelmPane } from "./helm-panes";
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
  previewId: string | null,
  exiting: ReadonlySet<string>,
  preview: (id: string) => void,
  hide: SessionMenuHide,
) {
  const { menu, bind, closeMenu, isTarget } = useLongPressMenu<string>();
  const unlink = useUnlinkTaskChat(actions.onTasksChanged);
  const sessions = panes.flatMap(pane => pane.kind === "chat" ? [pane.session] : []);
  const session = sessions.find(chat => chat.sessionId === menu?.id);
  const task = session && findTaskForSession(actions.tasks, session.sessionId, session);
  if (menu && (!panes.some(pane => pane.sessionId === menu.id) || (previewId && previewId !== menu.id) || exiting.has(menu.id))) closeMenu();

  function title(pane: HelmPane | null, children: ReactNode, expanded = false, tooltip?: string) {
    const layout = "flex min-w-0 flex-1 items-center gap-[inherit]";
    if (!pane) return <div className={layout}>{children}</div>;
    const { sessionId } = pane;
    const action = expanded ? "Open" : "Preview";
    const label = `${action} ${paneTitle(pane)} · ${paneSource(pane)}`;
    const onClick = () => { if (!expanded) preview(sessionId); };
    const props = {
      "aria-label": label,
      title: tooltip ? `${action} ${tooltip}` : label,
      "data-chat-header": sessionId,
      "data-no-swipe": "",
      className: cx(layout, DS.focus, DS.row.touch, DS.row.interactive, "select-none no-callout self-stretch rounded text-left hover:underline", (isTarget(sessionId) || menu?.id === sessionId) && "bg-bg-hover"),
      ...bind(sessionId, onClick),
    };
    if (!expanded) return <button type="button" aria-haspopup="dialog" {...props}>{children}</button>;
    const chat = pane.kind === "chat" ? pane.session : actions.sessions.find(row => row.sessionId === sessionId);
    const taskId = findTaskForSession(actions.tasks, sessionId, chat)?.id ?? chat?.linkedTaskIds?.[0];
    return <Link to={getSessionPath({ sessionId, taskId })} {...props}>
      {children}<ArrowUpRight size={15} className="shrink-0 text-text-muted" aria-hidden />
    </Link>;
  }

  // Fixed menus belong outside the grid's size containers and must survive pane changes.
  const overlay = (
    <div data-no-swipe="" className="contents">
      <SessionContextMenu
        {...actions} sessions={sessions} helmPins={pins} ctxMenu={menu} closeMenu={closeMenu}
        onHide={hide}
        onArchiveSession={isPaneEmpty(panes.find(pane => pane.sessionId === menu?.id)) ? undefined : actions.onArchiveSession}
        taskContext={task} onUnlinkFromTask={unlink}
        onLinkToTask={actions.onLinkToTask}
        onForkSession={sid => actions.onForkChat(sid, task?.id ?? session?.linkedTaskIds?.[0])}
        onStartSelection={session && (() => actions.onSelectChats(session, task?.id ?? session.linkedTaskIds?.[0]))}
      />
    </div>
  );
  return { title, bind, overlay, open: !!menu };
}
