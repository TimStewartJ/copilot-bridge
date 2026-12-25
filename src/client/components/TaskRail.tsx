import { useState, useMemo, useEffect, useRef } from "react";
import { type Task, type Session } from "../api";
import { Archive, Sparkles, MessageSquare, Plus, Settings, PanelLeftClose, PanelLeftOpen, BookOpen, LayoutDashboard, ListTodo, Pin, Search, ShipWheel, EyeOff, CalendarDays } from "lucide-react";
import SessionList from "./SessionList";
import {
  countUnreadTasks,
  describeTabAttention,
  summarizeChatTabAttention,
  summarizeTaskTabAttention,
  unreadTasksLabel,
  type TaskSessionSource,
} from "../hooks/useTaskIndicators";
import { useTaskAttention } from "../hooks/useTaskAttention";
import useDueSetAsideIds from "../hooks/useDueSetAsideIds";
import { isSetAsideTask } from "../task-helpers";
import { needsYouCount, setAsideAttention } from "../lib/task-state-ui";
import { getTaskKindLabel } from "../task-kind";
import { DS, cx } from "../design/tokens";
import { CountBadge, StatusIcon } from "../design/primitives";
import type { HomeMark } from "../lib/home-mark";
import CopilotQuotaMenu from "./CopilotQuotaMenu";
import PaneResizeHandle from "./shared/PaneResizeHandle";
import TaskTree, { type TaskTreeActions } from "./task-tree/TaskTree";
import { buildTaskTreeRows, rollUpGlyph, tasksOutsideTree } from "./task-tree/task-tree-model";
import { useCollapsedTasks } from "./task-tree/useCollapsedTasks";

interface TaskRailProps extends TaskTreeActions {
  tasks: Task[];
  activeTaskId: string | null;
  isQuickChatsActive: boolean;
  onGoHome: () => void;
  onOpenCalendar?: () => void;
  isCalendarActive?: boolean;
  onOpenSettings: () => void;
  onOpenDocs: () => void;
  onOpenHelm?: () => void;
  isHelmActive?: boolean;
  onOpenSearch?: () => void;
  isDocsActive: boolean;
  isDashboardActive: boolean;
  homeMark?: HomeMark | null;
  expanded: boolean;
  onToggleExpanded: () => void;
  /** Width of the expanded rail, and how to change it. */
  pane?: { width: number; minWidth: number; maxWidth: number; defaultWidth: number; onResize: (width: number) => void };
  sessions?: Session[];
  isUnread?: (sessionId: string, modifiedTime?: string) => boolean;
  readStateReady?: boolean;
  readStateError?: string;
  sessionSource?: TaskSessionSource;
  // Inline quick chats
  orphanSessions?: Session[];
  activeSessionId?: string | null;
  onSelectSession?: (sessionId: string) => void;
  onNewQuickChat?: () => void;
  onArchiveSession?: (sessionId: string, archived: boolean) => void;
  onDeleteSession?: (sessionId: string) => void;
  onForkSession?: (sessionId: string) => void;
  onReloadSession?: (sessionId: string) => void;
  onLinkToTask?: (sessionId: string, taskId: string) => void;
  onMarkUnread?: (sessionId: string) => void;
  onMarkAllQuickChatsRead?: () => void;
  onRequestArchived?: () => void;
  archivedLoaded?: boolean;
  archivedLoading?: boolean;
  archivingIds?: Set<string>;
  exitingIds?: Set<string>;
  hasDraft?: (sessionId: string) => boolean;
  onBulkAction?: (action: import("../api").BatchAction, sessionIds: string[]) => void;
  onRailTabChange?: (tab: "tasks" | "chats") => void;
}

const STATUS_BG: Record<Task["status"], string> = {
  active: "bg-surface-selected",
  archived: "bg-surface-inset",
};

function getTaskTitle(task: Task): string {
  const suffixes = [];
  if (task.kind === "ongoing") suffixes.push(getTaskKindLabel(task.kind).toLowerCase());
  if (task.muted) suffixes.push("muted");
  return suffixes.length > 0 ? `${task.title} · ${suffixes.join(" · ")}` : task.title;
}


export default function TaskRail({
  tasks,
  activeTaskId,
  onSelectTask,
  onNewTask,
  isQuickChatsActive,
  onGoHome,
  onOpenCalendar,
  isCalendarActive = false,
  onOpenSettings,
  onOpenDocs,
  onOpenHelm,
  isHelmActive = false,
  onOpenSearch,
  isDocsActive,
  isDashboardActive,
  homeMark = null,
  expanded,
  onToggleExpanded,
  pane,
  sessions = [],
  isUnread,
  readStateReady,
  readStateError,
  sessionSource,
  markRead,
  onUpdateTask,
  onDeleteTask,
  onMoveTask,
  orphanSessions = [],
  activeSessionId,
  onSelectSession,
  onNewQuickChat,
  onArchiveSession,
  onDeleteSession,
  onForkSession,
  onReloadSession,
  onLinkToTask,
  onMarkUnread,
  onMarkAllQuickChatsRead,
  onRequestArchived,
  archivedLoaded,
  archivedLoading,
  archivingIds,
  exitingIds,
  hasDraft,
  onBulkAction,
  onRailTabChange,
}: TaskRailProps) {
  const navBtn = (active: boolean) =>
    active ? DS.row.selected : "text-text-muted hover:bg-bg-hover/60 hover:text-text-primary";

  const attention = useTaskAttention(tasks, sessions, isUnread, activeSessionId, readStateReady, readStateError, sessionSource);

  const { overview, taskIndicators, taskSignals, taskGlyphs, activityDescriptions } = attention;
  const collapsedTasks = useCollapsedTasks();

  // Set-aside tasks sit behind one button, except one with a due revisit, until it is answered.
  const dueSetAsideIds = useDueSetAsideIds(tasks);
  const isListed = (task: Task) => task.status === "active" && (!isSetAsideTask(task) || dueSetAsideIds.has(task.id));
  const iconRows = expanded ? [] : buildTaskTreeRows(tasks, { isShown: isListed, collapsed: collapsedTasks });
  const outsideTree = tasksOutsideTree(tasks, isListed);
  const setAsideTasks = outsideTree.filter(isSetAsideTask);
  const setAsideIds = new Set(setAsideTasks.map((task) => task.id));
  // A set-aside task that asks something or has a due revisit must not vanish when collapsed.
  const setAsideNeeds = setAsideAttention(overview.data?.tasks, setAsideIds);
  const setAsideUnread = countUnreadTasks(setAsideTasks, taskIndicators);
  const [showSetAside, setShowSetAside] = useState(false);
  const archivedTasks = outsideTree.filter((task) => task.status === "archived");
  const archivedUnread = countUnreadTasks(archivedTasks, taskIndicators);
  const archivedInputCount = archivedTasks.filter((task) => taskSignals.get(task.id)?.kind === "needs-input").length;
  const [showArchived, setShowArchived] = useState(false);
  const activeIsSetAside = activeTaskId !== null && setAsideIds.has(activeTaskId);
  useEffect(() => {
    if (activeIsSetAside) setShowSetAside(true);
  }, [activeIsSetAside]);

  // Tab state for expanded rail
  const [railTab, setRailTab] = useState<"tasks" | "chats">("tasks");

  // Sync tab with route: if a quick chat is active → chats tab; if a task is active → tasks tab
  useEffect(() => {
    if (isQuickChatsActive || (activeSessionId && !activeTaskId)) {
      setRailTab("chats");
    } else if (activeTaskId) {
      setRailTab("tasks");
    }
  }, [isQuickChatsActive, activeSessionId, activeTaskId]);

  const taskTabAttention = useMemo(() => {
    return summarizeTaskTabAttention(tasks, taskIndicators);
  }, [tasks, taskIndicators]);

  const chatTabAttention = useMemo(
    () => summarizeChatTabAttention(orphanSessions, isUnread, activeSessionId),
    [orphanSessions, isUnread, activeSessionId],
  );
  const taskTabAttentionDescription = describeTabAttention(taskTabAttention, "task", "tasks");
  const chatTabAttentionDescription = describeTabAttention(chatTabAttention, "chat", "chats");

  const expandedTaskListRef = useRef<HTMLDivElement>(null);

  // ── Collapsed (icon-only) mode ─────────────────────────────────
  if (!expanded) {
    return (
      <div className={cx(DS.surface.pane, "hidden h-full w-14 shrink-0 flex-col border-r border-surface-edge md:flex")}>
        {/* Brand / Home */}
        <div className="flex items-center justify-center py-3">
          <button
            type="button"
            onClick={onGoHome}
            className="p-1.5 rounded-lg text-accent hover:bg-bg-hover transition-colors"
            title="Home"
          >
            <Sparkles size={20} />
          </button>
        </div>

        {/* Task items */}
        <div className="flex-1 overflow-y-auto overflow-x-hidden flex flex-col items-center gap-2 py-2 scrollbar-thin">
          {iconRows.map(({ task, hidden }) => {
            const isActive = task.id === activeTaskId;
            const own = taskGlyphs.get(task.id);
            const glyph = rollUpGlyph(own, hidden.map((child) => taskGlyphs.get(child.id)));
            const status = taskSignals.get(task.id);
            return (
              <button
                key={task.id}
                onClick={() => onSelectTask(task.id)}
                title={[getTaskTitle(task), status?.detail ?? activityDescriptions.get(task.id)].filter(Boolean).join(" · ")}
                aria-label={[getTaskTitle(task), status?.label].filter(Boolean).join(", ")}
                className={`relative w-9 h-9 rounded-lg flex items-center justify-center text-xs font-semibold shrink-0 transition-colors cursor-pointer ${STATUS_BG[task.status]} ${isActive ? "ring-2 ring-text-secondary" : ""} text-text-primary hover:brightness-110`}
              >
                {task.title.slice(0, 2).toUpperCase()}
                {task.kind === "ongoing" && (
                  <Pin size={7} className="absolute bottom-0.5 left-0.5 text-accent rotate-45" />
                )}
                {glyph && (
                  <span className={DS.status.corner}>
                    <StatusIcon kind={glyph} label={glyph === own ? status?.label : undefined} />
                  </span>
                )}
              </button>
            );
          })}
          {setAsideTasks.length > 0 && (
            <>
              <button
                onClick={() => setShowSetAside((v) => !v)}
                title={`Set aside (${setAsideTasks.length})${setAsideNeeds.size ? ` • ${needsYouCount(setAsideNeeds.size)}` : ""}${setAsideUnread ? ` • ${unreadTasksLabel(setAsideUnread)}` : ""}`}
                aria-label={`Set aside (${setAsideTasks.length})${setAsideNeeds.size ? `, ${needsYouCount(setAsideNeeds.size)}` : ""}${setAsideUnread ? `, ${unreadTasksLabel(setAsideUnread)}` : ""}`}
                aria-expanded={showSetAside}
                className="relative w-9 h-9 rounded-lg flex items-center justify-center text-text-muted hover:bg-bg-hover hover:text-text-primary transition-colors cursor-pointer"
              >
                <EyeOff size={16} />
                {(setAsideNeeds.size > 0 || setAsideUnread > 0) && (
                  <span className={DS.status.corner}>
                    <StatusIcon kind={setAsideNeeds.size > 0 ? "warning" : "unread"} decorative />
                  </span>
                )}
              </button>
              {showSetAside && setAsideTasks.map((task) => {
                const status = taskSignals.get(task.id);
                return (
                  <button
                    key={task.id}
                    onClick={() => onSelectTask(task.id)}
                    title={[getTaskTitle(task), status?.detail].filter(Boolean).join(" · ")}
                    aria-label={[getTaskTitle(task), status?.label].filter(Boolean).join(", ")}
                    className={`relative w-9 h-9 rounded-lg flex items-center justify-center text-xs font-semibold shrink-0 transition-colors cursor-pointer ${STATUS_BG[task.status]} ${task.id === activeTaskId ? "ring-2 ring-text-secondary" : ""} text-text-secondary hover:brightness-110`}
                  >
                    {task.title.slice(0, 2).toUpperCase()}
                    {status && (
                      <span className={DS.status.corner}>
                        <StatusIcon kind={status.status} label={status.detail ?? status.label} />
                      </span>
                    )}
                  </button>
                );
              })}
            </>
          )}
          {archivedTasks.length > 0 && (
            <>
              <button
                onClick={() => setShowArchived((v) => !v)}
                title={`Archived (${archivedTasks.length})${archivedInputCount ? ` • ${needsYouCount(archivedInputCount)}` : ""}${archivedUnread ? ` • ${unreadTasksLabel(archivedUnread)}` : ""}`}
                aria-label={`Archived (${archivedTasks.length})${archivedInputCount ? `, ${needsYouCount(archivedInputCount)}` : ""}${archivedUnread ? `, ${unreadTasksLabel(archivedUnread)}` : ""}`}
                aria-expanded={showArchived}
                className="relative w-9 h-9 rounded-lg flex items-center justify-center text-text-faint hover:bg-bg-hover hover:text-text-muted transition-colors cursor-pointer"
              >
                <Archive size={16} />
                {(archivedInputCount > 0 || archivedUnread > 0) && (
                  <span className={DS.status.corner}>
                    <StatusIcon kind={archivedInputCount > 0 ? "needs-input" : "unread"} decorative />
                  </span>
                )}
              </button>
              {showArchived && archivedTasks.map((task) => {
                const isActive = task.id === activeTaskId;
                const initials = task.title.slice(0, 2).toUpperCase();
                const status = taskSignals.get(task.id);
                return (
                  <button
                    key={task.id}
                    onClick={() => onSelectTask(task.id)}
                    title={[getTaskTitle(task), status?.detail ?? activityDescriptions.get(task.id)].filter(Boolean).join(" · ")}
                    aria-label={[getTaskTitle(task), status?.label].filter(Boolean).join(", ")}
                    data-task-id={task.id}
                    data-task-attention={status?.kind}
                    className={`relative w-9 h-9 rounded-lg flex items-center justify-center text-xs font-semibold shrink-0 transition-colors cursor-pointer ${STATUS_BG[task.status]} ${isActive ? "ring-2 ring-text-secondary" : ""} text-text-primary hover:brightness-110 ${status ? "" : "opacity-60"}`}
                  >
                    {initials}
                    {status && (
                      <span className={DS.status.corner}>
                        <StatusIcon kind={status.status} decorative />
                      </span>
                    )}
                  </button>
                );
              })}
            </>
          )}
        </div>

        {/* Dashboard + Chats + Docs + New Task */}
        <div className="flex flex-col items-center gap-2 py-2">
          <button
            type="button"
            onClick={onOpenSearch}
            disabled={!onOpenSearch}
            title="Search (Ctrl/Cmd+K)"
            aria-label="Search Bridge"
            className="w-9 h-9 rounded-lg flex items-center justify-center text-text-muted hover:bg-bg-hover hover:text-text-primary"
          >
            <Search size={18} />
          </button>
          <button
            type="button"
            onClick={onGoHome}
            title={homeMark ? `Home • ${homeMark.label}` : "Home"}
            aria-label={homeMark ? `Home, ${homeMark.label}` : "Home"}
            className={`relative w-9 h-9 rounded-lg flex items-center justify-center transition-colors cursor-pointer ${navBtn(isDashboardActive)}`}
          >
            <LayoutDashboard size={18} />
            {homeMark && (
              <span className={DS.status.corner}>
                <StatusIcon kind={homeMark.kind} decorative />
              </span>
            )}
          </button>
          {onOpenCalendar && (
            <button
              type="button"
              onClick={onOpenCalendar}
              title="Calendar"
              aria-label="Calendar"
              aria-current={isCalendarActive ? "page" : undefined}
              className={`relative w-9 h-9 rounded-lg flex items-center justify-center transition-colors cursor-pointer ${navBtn(isCalendarActive)}`}
            >
              <CalendarDays size={18} />
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setRailTab("chats");
              onRailTabChange?.("chats");
            }}
            title={chatTabAttentionDescription ? `Chats • ${chatTabAttentionDescription}` : "Chats"}
            aria-label={chatTabAttentionDescription ? `Chats, ${chatTabAttentionDescription}` : "Chats"}
            className={`relative w-9 h-9 rounded-lg flex items-center justify-center transition-colors cursor-pointer ${navBtn(isQuickChatsActive)}`}
          >
            <MessageSquare size={18} />
            {chatTabAttention.count > 0 && (
              <CountBadge
                count={chatTabAttention.count}
                tone={chatTabAttention.needsUserInputCount > 0 ? "accent" : "unread"}
                className="absolute -right-1 -top-1"
              />
            )}
          </button>
          <button
            type="button"
            onClick={onOpenDocs}
            title="Docs"
            aria-label="Docs"
            className={`w-9 h-9 rounded-lg flex items-center justify-center transition-colors cursor-pointer ${navBtn(isDocsActive)}`}
          >
            <BookOpen size={18} />
          </button>
          {onOpenHelm && (
            <button
              type="button"
              onClick={onOpenHelm}
              title="Helm"
              aria-label="Helm"
              aria-current={isHelmActive ? "page" : undefined}
              className={`w-9 h-9 rounded-lg flex items-center justify-center transition-colors cursor-pointer ${navBtn(isHelmActive)}`}
            >
              <ShipWheel size={18} />
            </button>
          )}
          <button
            type="button"
            onClick={() => onNewTask()}
            title="New Task"
            aria-label="New Task"
            className="p-1.5 rounded-lg text-text-muted hover:bg-bg-hover hover:text-text-primary transition-colors cursor-pointer"
          >
            <Plus size={16} />
          </button>
        </div>

        {/* Bottom: expand + quota + settings */}
        <div className="flex flex-col items-center gap-1 py-3 mt-auto">
          <button
            type="button"
            onClick={onToggleExpanded}
            title="Expand task list"
            aria-label="Expand task list"
            className="p-1.5 rounded-lg text-text-muted hover:bg-bg-hover hover:text-text-primary transition-colors cursor-pointer"
          >
            <PanelLeftOpen size={16} />
          </button>
          <CopilotQuotaMenu collapsed />
          <button
            type="button"
            onClick={onOpenSettings}
            title="Settings"
            aria-label="Settings"
            className="p-1.5 rounded-lg text-text-muted hover:bg-bg-hover hover:text-text-primary transition-colors cursor-pointer"
          >
            <Settings size={18} />
          </button>
        </div>
      </div>
    );
  }

  // ── Expanded mode ──────────────────────────────────────────────
  return (
    <div
      className={cx(DS.surface.pane, "relative hidden h-full shrink-0 flex-col border-r border-surface-edge md:flex")}
      style={{ width: pane?.width ?? 256 }}
    >
      {pane && <PaneResizeHandle label="Resize task list" {...pane} />}
      {/* Header */}
      <div className="px-3 py-3 border-b border-border flex items-center justify-between">
        <button
          onClick={onGoHome}
          className="text-sm font-medium text-text-primary hover:text-accent transition-colors flex items-center gap-1.5"
        >
          <Sparkles size={14} className="text-accent" />
          Copilot Bridge
        </button>
        <button
          onClick={onToggleExpanded}
          title="Collapse task list"
          className="p-1 rounded text-text-muted hover:bg-bg-hover hover:text-text-primary transition-colors"
        >
          <PanelLeftClose size={14} />
        </button>
      </div>

      {/* ── Tab bar ─────────────────────────────────────────── */}
      <div className="flex items-center border-b border-border">
        <button
          type="button"
          onClick={() => { setRailTab("tasks"); onRailTabChange?.("tasks"); }}
          aria-label={taskTabAttentionDescription ? `Tasks, ${taskTabAttentionDescription}` : "Tasks"}
          className={`flex-1 flex items-center justify-center gap-1.5 py-2 text-xs font-medium transition-colors relative ${
            railTab === "tasks"
              ? "text-text-primary"
              : "text-text-muted hover:text-text-primary"
          }`}
        >
          <ListTodo size={13} />
          Tasks
          {taskTabAttention.count > 0 && (
            <CountBadge count={taskTabAttention.count} tone={taskTabAttention.needsUserInputCount > 0 ? "accent" : "unread"} />
          )}
          {railTab === "tasks" && (
            <span className="absolute bottom-0 left-3 right-3 h-px bg-text-primary" />
          )}
        </button>
        <button
          type="button"
          onClick={() => { setRailTab("chats"); onRailTabChange?.("chats"); }}
          aria-label={chatTabAttentionDescription ? `Chats, ${chatTabAttentionDescription}` : "Chats"}
          className={`flex-1 flex items-center justify-center gap-1.5 py-2 text-xs font-medium transition-colors relative ${
            railTab === "chats"
              ? "text-text-primary"
              : "text-text-muted hover:text-text-primary"
          }`}
        >
          <MessageSquare size={13} />
          Chats
          {chatTabAttention.count > 0 && (
            <CountBadge count={chatTabAttention.count} tone={chatTabAttention.needsUserInputCount > 0 ? "accent" : "unread"} />
          )}
          {railTab === "chats" && (
            <span className="absolute bottom-0 left-3 right-3 h-px bg-text-primary" />
          )}
        </button>
      </div>

      {/* ── Tab content (scrollable) ────────────────────────── */}
      <div ref={expandedTaskListRef} className="flex-1 overflow-y-auto">
        {/* Pad here, not the scroller: sticky bars stop at its padding and rows would show. */}
        <div className="px-2 py-2 space-y-0.5">
          {railTab === "tasks" ? (
            <TaskTree
              tasks={tasks}
              activeTaskId={activeTaskId}
              activeSessionId={activeSessionId}
              sessions={sessions}
              isUnread={isUnread}
              attention={attention}
              density="rail"
              scrollContainerRef={expandedTaskListRef}
              onSelectTask={onSelectTask}
              onNewTask={onNewTask}
              onUpdateTask={onUpdateTask}
              onDeleteTask={onDeleteTask}
              onMoveTask={onMoveTask}
              markRead={markRead}
            />
          ) : (
            <SessionList
              variant="compact"
              sessions={orphanSessions}
              activeSessionId={activeSessionId ?? null}
              onSelectSession={(sessionId) => onSelectSession?.(sessionId)}
              onNewSession={() => onNewQuickChat?.()}
              newButtonLabel="+ Quick Chat"
              isUnread={isUnread}
              onArchiveSession={onArchiveSession}
              archivingIds={archivingIds}
              exitingIds={exitingIds}
              tasks={tasks}
              onLinkToTask={onLinkToTask}
              onDeleteSession={onDeleteSession}
              onForkSession={onForkSession}
              onReloadSession={onReloadSession}
              onMarkUnread={onMarkUnread}
              onMarkAllRead={onMarkAllQuickChatsRead}
              hasDraft={hasDraft}
              onBulkAction={onBulkAction}
              onRequestArchived={onRequestArchived}
              archivedLoaded={archivedLoaded}
              archivedLoading={archivedLoading}
            />
          )}
        </div>
      </div>

      {/* Dashboard */}
      <div className="px-2 pb-1">
        <button
          type="button"
          onClick={onOpenSearch}
          disabled={!onOpenSearch}
          className="w-full text-left px-3 py-2 rounded-md text-sm transition-colors flex items-center gap-2 text-text-muted hover:bg-bg-hover hover:text-text-primary"
        >
          <Search size={14} />
          Search
          <kbd className="ml-auto text-[10px] text-text-faint">Ctrl/⌘ K</kbd>
        </button>
      </div>

      {/* Dashboard */}
      <div className="px-2 pb-1">
        <button
          onClick={onGoHome}
          title={homeMark ? `Home • ${homeMark.label}` : "Home"}
          aria-label={homeMark ? `Home, ${homeMark.label}` : "Home"}
          className={`w-full text-left px-3 py-2 rounded-md text-sm transition-colors flex items-center gap-2 ${navBtn(isDashboardActive)}`}
        >
          <LayoutDashboard size={14} />
          Home
          {homeMark && (
            <StatusIcon kind={homeMark.kind} decorative size="md" className="ml-auto" />
          )}
        </button>
      </div>

      {onOpenCalendar && (
        <div className="px-2 pb-1">
          <button
            type="button"
            onClick={onOpenCalendar}
            aria-current={isCalendarActive ? "page" : undefined}
            className={`w-full text-left px-3 py-2 rounded-md text-sm transition-colors flex items-center gap-2 ${navBtn(isCalendarActive)}`}
          >
            <CalendarDays size={14} />
            Calendar
          </button>
        </div>
      )}

      {/* Docs */}
      <div className="px-2 pb-1">
        <button
          onClick={onOpenDocs}
          className={`w-full text-left px-3 py-2 rounded-md text-sm transition-colors flex items-center gap-2 ${navBtn(isDocsActive)}`}
        >
          <BookOpen size={14} />
          Docs
        </button>
      </div>

      {/* Helm: orchestration chat */}
      {onOpenHelm && (
        <div className="px-2 pb-1">
          <button
            type="button"
            onClick={onOpenHelm}
            aria-current={isHelmActive ? "page" : undefined}
            className={`w-full text-left px-3 py-2 rounded-md text-sm transition-colors flex items-center gap-2 ${navBtn(isHelmActive)}`}
          >
            <ShipWheel size={14} />
            Helm
          </button>
        </div>
      )}

      {/* Settings and quota */}
      <div className="space-y-1 border-t border-border px-2 py-2">
        <CopilotQuotaMenu />
        <button
          onClick={onOpenSettings}
          className="w-full text-left px-3 py-1.5 rounded-md text-xs text-text-muted hover:bg-bg-hover hover:text-text-primary transition-colors flex items-center gap-2"
        >
          <Settings size={14} />
          Settings
        </button>
      </div>
    </div>
  );
}
