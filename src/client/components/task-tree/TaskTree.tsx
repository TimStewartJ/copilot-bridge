import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import {
  DndContext, DragOverlay, PointerSensor, useDroppable, useSensor, useSensors, type CollisionDetection, type DragMoveEvent,
} from "@dnd-kit/core";
import { Activity, Archive, ChevronRight, EyeOff, Plus, Search, X } from "lucide-react";
import type { Session, Task, TaskPatch } from "../../api";
import { formatTaskPath, taskAncestors } from "../../../shared/task-tree";
import { EmptyHint, IconButton, StatusIcon } from "../../design/primitives";
import { DS, cx } from "../../design/tokens";
import useDueSetAsideIds from "../../hooks/useDueSetAsideIds";
import useLongPressMenu from "../../hooks/useLongPressMenu";
import type { useTaskAttention } from "../../hooks/useTaskAttention";
import { countUnreadTasks, unreadTasksLabel } from "../../hooks/useTaskIndicators";
import { needsYouCount, setAsideAttention } from "../../lib/task-state-ui";
import { isSetAsideTask } from "../../task-helpers";
import { shouldShowTaskRowUnreadDot } from "../../task-row-signals";
import { timeAgo } from "../../time";
import { TaskContextMenu, TaskReorderBar, UnreadTaskEdgePill, useTaskReorderMode, useUnreadTaskEdges } from "../task-list";
import { parseTaskSearchTerms } from "../task-picker-nav";
import MoveTaskDialog from "./MoveTaskDialog";
import {
  buildTaskTreeRows, dropZoneAt, isGoingOn, latestInBranch, matchesTaskTreeFilter, resolveTaskDrop, rollUpGlyph, stepTaskMove, tasksOutsideTree,
  type TaskDropZone, type TaskMove, type TaskTreeRow,
} from "./task-tree-model";
import TaskTreeRowView, { type TaskTreeDensity } from "./TaskTreeRow";
import { setTasksCollapsed, useCollapsedTasks } from "./useCollapsedTasks";

export interface TaskTreeActions {
  onSelectTask: (taskId: string) => void;
  /** Starts a task, under `parentId` when given. */
  onNewTask: (parentId?: string) => void | Promise<void>;
  onUpdateTask?: (taskId: string, updates: TaskPatch) => void;
  onDeleteTask?: (taskId: string) => void;
  onMoveTask?: (taskId: string, move: TaskMove) => void;
  markRead?: (sessionId: string) => void;
}

interface TaskTreeProps extends TaskTreeActions {
  tasks: Task[];
  activeTaskId: string | null;
  activeSessionId?: string | null;
  sessions?: Session[];
  isUnread?: (sessionId: string, modifiedTime?: string) => boolean;
  attention: ReturnType<typeof useTaskAttention>;
  density: TaskTreeDensity;
  /** The element that scrolls, when the caller owns it. */
  scrollContainerRef?: RefObject<HTMLElement | null>;
}

const END_OF_TREE = "task-tree-end";
/** How far sideways the pointer may stray before a drop is called off. */
const DROP_MARGIN_PX = 48;

/** The row at the pointer's height, with the part of it the pointer is over. */
const detectRow: CollisionDetection = ({ pointerCoordinates: pointer, droppableContainers, droppableRects }) => {
  if (!pointer) return [];
  for (const { id } of droppableContainers) {
    const rect = droppableRects.get(id);
    if (!rect || pointer.x < rect.left - DROP_MARGIN_PX || pointer.x > rect.right + DROP_MARGIN_PX) continue;
    if (pointer.y >= rect.top && pointer.y < rect.bottom) {
      return [{ id, data: { zone: dropZoneAt(pointer.y - rect.top, rect.height) } }];
    }
  }
  return [];
};

/** While dragging, the space below the last row puts a task last at the top level. */
function EndDropArea({ active, over }: { active: boolean; over: boolean }) {
  const { setNodeRef } = useDroppable({ id: END_OF_TREE });
  return (
    <div ref={setNodeRef} aria-hidden="true" className="relative h-4">
      {active && over && <span className="absolute left-1.5 right-1 top-0 h-0.5 rounded-full bg-text-primary" />}
    </div>
  );
}

function SectionToggle({ open, onToggle, icon, label, children }: {
  open: boolean;
  onToggle: () => void;
  icon: ReactNode;
  label: string;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      className={cx(DS.focus, "flex min-h-10 w-full items-center gap-1.5 whitespace-nowrap rounded-md pl-1 pr-1.5 text-xs text-text-secondary hover:text-text-primary md:min-h-7")}
    >
      <ChevronRight size={12} className={cx(DS.row.chevron, open && DS.row.chevronOpen)} />
      {icon}
      {label}
      {children}
    </button>
  );
}

function SectionMark({ kind, label }: { kind: "warning" | "needs-input" | "unread"; label: string }) {
  const tone = kind === "warning" ? DS.tone.warning : kind === "needs-input" ? "text-accent" : "text-text-primary";
  return (
    <span className={cx("ml-1 inline-flex items-center gap-1 font-medium", tone)}>
      <StatusIcon kind={kind} decorative />
      {label}
    </span>
  );
}

/** Every task, nested to any depth: what is going on, and where to find the rest. */
export default function TaskTree({
  tasks, activeTaskId, activeSessionId, sessions = [], isUnread, attention, density, scrollContainerRef,
  onSelectTask, onNewTask, onUpdateTask, onDeleteTask, onMoveTask, markRead,
}: TaskTreeProps) {
  const { overview, taskIndicators, taskSignals, taskGlyphs, activityDescriptions } = attention;
  const scopeRef = useRef<HTMLDivElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const collapsed = useCollapsedTasks();
  const [query, setQuery] = useState("");
  const [liveOnly, setLiveOnly] = useState(false);
  const [showSetAside, setShowSetAside] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [movingId, setMovingId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ id: string; over: string | null; zone: TaskDropZone } | null>(null);
  const { bind, menu, openMenu, closeMenu, isTarget, resetClickGuard } = useLongPressMenu<string>();

  const byId = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const sessionMap = useMemo(() => new Map(sessions.map((session) => [session.sessionId, session])), [sessions]);
  const terms = useMemo(() => parseTaskSearchTerms(query), [query]);
  const filtering = terms.length > 0 || liveOnly;
  const dueSetAsideIds = useDueSetAsideIds(tasks);
  const isListed = useCallback(
    (task: Task) => task.status === "active" && (!isSetAsideTask(task) || dueSetAsideIds.has(task.id)),
    [dueSetAsideIds],
  );

  const rows = useMemo(() => buildTaskTreeRows(tasks, {
    isShown: filtering
      ? (task) => (!liveOnly || isGoingOn(taskGlyphs.get(task.id)))
        && matchesTaskTreeFilter(terms, task, taskAncestors(byId, task.id).map((ancestor) => ancestor.title))
      : isListed,
    collapsed,
    expandAll: filtering,
  }), [byId, collapsed, filtering, isListed, liveOnly, taskGlyphs, tasks, terms]);

  // Only the phone has room for an age.
  const ages = useMemo(
    () => density === "touch" ? latestInBranch(tasks, (task) => taskIndicators.get(task.id)?.lastActivity ?? task.updatedAt) : null,
    [density, taskIndicators, tasks],
  );

  const { setAside, archived } = useMemo(() => {
    const rest = tasksOutsideTree(tasks, isListed);
    // Sorted here too, so a task archived just now is first before the list is read again.
    const archivedTasks = rest.filter((task) => task.status === "archived").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { setAside: rest.filter(isSetAsideTask), archived: archivedTasks };
  }, [isListed, tasks]);
  const setAsideNeeds = useMemo(
    () => setAsideAttention(overview.data?.tasks, new Set(setAside.map((task) => task.id))),
    [overview.data, setAside],
  );
  const archivedNeeds = archived.filter((task) => taskSignals.get(task.id)?.kind === "needs-input").length;
  const setAsideUnread = countUnreadTasks(setAside, taskIndicators);
  const archivedUnread = countUnreadTasks(archived, taskIndicators);

  // Opening a task from elsewhere shows where it lives, once, so it can still be folded away.
  const revealedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeTaskId || revealedRef.current === activeTaskId || !byId.has(activeTaskId)) return;
    revealedRef.current = activeTaskId;
    setTasksCollapsed(taskAncestors(byId, activeTaskId).map((ancestor) => ancestor.id), false);
    if (setAside.some((task) => task.id === activeTaskId)) setShowSetAside(true);
    if (archived.some((task) => task.id === activeTaskId)) setShowArchived(true);
  }, [activeTaskId, archived, byId, setAside]);

  const canMove = Boolean(onMoveTask) && !filtering && tasks.length > 1;
  const arrange = useTaskReorderMode({
    enabled: canMove, dragging: drag !== null, onExit: resetClickGuard, returnFocusRef: addButtonRef,
  });

  const move = (taskId: string, target: TaskMove | null) => {
    if (!target || !onMoveTask) return;
    if (target.parentId) setTasksCollapsed([target.parentId], false);
    onMoveTask(taskId, target);
  };
  const addSubtask = (parentId: string) => {
    setTasksCollapsed([parentId], false);
    return onNewTask(parentId);
  };

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const readDrag = (event: DragMoveEvent) => {
    const hit = event.collisions?.[0];
    const zone: TaskDropZone = hit?.data?.zone ?? "inside";
    const over = hit ? String(hit.id) : null;
    setDrag((current) => current && (current.over !== over || current.zone !== zone) ? { ...current, over, zone } : current);
  };
  const dropTarget = useMemo<TaskMove | null>(() => {
    if (!drag?.over) return null;
    if (drag.over === END_OF_TREE) return { parentId: null, beforeId: null };
    const row = rows.find((candidate) => candidate.task.id === drag.over);
    return row ? resolveTaskDrop(tasks, drag.id, row, drag.zone) : null;
  }, [drag, rows, tasks]);
  const zoneFor = (row: TaskTreeRow): TaskDropZone | null => {
    if (!dropTarget || drag?.over !== row.task.id) return null;
    return dropTarget.parentId === row.task.id ? "inside" : drag.zone;
  };

  const focusRow = (element: Element | null | undefined) => {
    if (!(element instanceof HTMLElement)) return;
    setFocusId(element.dataset.taskId ?? null);
    element.focus();
  };
  const handleRowKey = (row: TaskTreeRow, event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    const { id } = row.task;
    if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      if (canMove) move(id, stepTaskMove(tasks, rows, id, event.key === "ArrowUp" ? -1 : 1));
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const items = Array.from(event.currentTarget.parentElement?.querySelectorAll('[role="treeitem"]') ?? []);
    const index = items.indexOf(event.currentTarget);
    const actions: Record<string, () => void> = {
      ArrowDown: () => focusRow(items[index + 1]),
      ArrowUp: () => focusRow(items[index - 1]),
      Home: () => focusRow(items[0]),
      End: () => focusRow(items[items.length - 1]),
      ArrowRight: () => {
        if (row.expanded) focusRow(items[index + 1]);
        else if (row.hasChildren) setTasksCollapsed([id], false);
      },
      ArrowLeft: () => {
        if (row.expanded && !filtering) setTasksCollapsed([id], true);
        else if (row.depth > 0) {
          focusRow(items.slice(0, index).reverse().find((item) => Number(item.getAttribute("aria-level")) === row.depth));
        }
      },
      Enter: () => onSelectTask(id),
      " ": () => onSelectTask(id),
      F2: () => { if (onUpdateTask) setRenamingId(id); },
    };
    const action = actions[event.key];
    if (!action) return;
    event.preventDefault();
    action();
  };

  const edgeKey = [
    showSetAside, showArchived, ...rows.map((row) => `${row.task.id}:${taskIndicators.get(row.task.id)?.unread ? 1 : 0}`),
  ].join("|");
  const edges = useUnreadTaskEdges({ scopeRef, scrollContainerRef, disabled: drag !== null, refreshKey: edgeKey });

  /** The one row Tab lands on: the last focused, else the open task, else the first. */
  const tabStopIn = (items: readonly Task[]) =>
    [focusId, activeTaskId].find((id) => items.some((task) => task.id === id)) ?? items[0]?.id;
  const treeTabStop = tabStopIn(rows.map((row) => row.task));

  const renderRow = (row: TaskTreeRow, placed: boolean, tabStopId: string | undefined) => {
    const { task } = row;
    const signal = taskSignals.get(task.id);
    const activity = signal?.detail ?? activityDescriptions.get(task.id);
    const own = taskGlyphs.get(task.id) ?? null;
    const glyph = rollUpGlyph(own, row.hidden.map((hidden) => taskGlyphs.get(hidden.id)));
    const source = glyph === own ? task : row.hidden.find((hidden) => taskGlyphs.get(hidden.id) === glyph);
    const markLabel = source && (taskSignals.get(source.id)?.label ?? activityDescriptions.get(source.id));
    const standing = task.status === "archived" ? "Archived" : task.muted ? "Muted" : task.deferred ? "Deferred" : undefined;
    return (
      <TaskTreeRowView
        key={task.id}
        row={row}
        density={density}
        selected={task.id === activeTaskId}
        tabStop={task.id === tabStopId}
        menuOpen={menu?.id === task.id}
        pressed={isTarget(task.id)}
        glyph={glyph}
        glyphLabel={source && source !== task ? `${markLabel} in ${source.title}` : markLabel}
        unread={shouldShowTaskRowUnreadDot(task, taskIndicators.get(task.id))}
        title={[task.title, activity].filter(Boolean).join("\n")}
        path={placed ? undefined : formatTaskPath(taskAncestors(byId, task.id)) || undefined}
        standing={standing}
        age={ages ? timeAgo(ages.get(task.id) ?? task.updatedAt).replace(" ago", "") : undefined}
        terms={terms}
        draggable={placed && canMove && !arrange.reordering}
        arranging={placed && arrange.reordering}
        dropZone={zoneFor(row)}
        renaming={renamingId === task.id}
        onRename={(title, refocus) => {
          setRenamingId(null);
          if (refocus) requestAnimationFrame(() => focusRow(scopeRef.current?.querySelector(`[data-task-id="${task.id}"]`)));
          const next = title?.trim();
          if (next && next !== task.title) onUpdateTask?.(task.id, { title: next });
        }}
        bindings={bind(task.id, () => onSelectTask(task.id))}
        onToggle={() => { if (!filtering) setTasksCollapsed([task.id], row.expanded); }}
        onAddSubtask={() => addSubtask(task.id)}
        onOpenMenu={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          openMenu(rect.left, rect.bottom + 4, task.id);
        }}
        onKeyDown={(event) => handleRowKey(row, event)}
        onHandleKeyDown={(event) => {
          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
          event.preventDefault();
          event.stopPropagation();
          move(task.id, stepTaskMove(tasks, rows, task.id, event.key === "ArrowUp" ? -1 : 1));
        }}
      />
    );
  };
  const renderFlat = (label: string, items: Task[]) => (
    <div role="tree" aria-label={label}>
      {items.map((task) => renderRow({ task, depth: 0, context: true, hasChildren: false, expanded: false, hidden: [] }, false, tabStopIn(items)))}
    </div>
  );

  const menuTask = menu ? byId.get(menu.id) : undefined;
  const movingTask = movingId ? byId.get(movingId) : undefined;
  const dragTask = drag ? byId.get(drag.id) : undefined;

  return (
    <div ref={scopeRef}>
      <div className="mb-1.5 flex items-center gap-0.5">
        <div className={cx(DS.field.group, "mr-1 flex-1 flex-nowrap gap-1.5 py-0! pl-2! pr-0.5! md:min-h-7")}>
          <Search size={13} aria-hidden="true" className="shrink-0 text-text-faint" />
          <input
            type="text"
            aria-label="Filter tasks"
            placeholder="Filter"
            autoComplete="off"
            spellCheck={false}
            value={query}
            className={cx(DS.field.inline, "md:min-h-7")}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.stopPropagation();
                setQuery("");
              } else if (event.key === "ArrowDown") {
                event.preventDefault();
                focusRow(scopeRef.current?.querySelector('[role="treeitem"]'));
              }
            }}
          />
          {query && (
            <IconButton label="Clear filter" size="sm" className="md:h-6 md:w-6" onClick={() => setQuery("")}>
              <X size={13} aria-hidden="true" />
            </IconButton>
          )}
        </div>
        <IconButton
          label="Only what is going on"
          size="sm"
          aria-pressed={liveOnly}
          className={liveOnly ? DS.row.selected : undefined}
          onClick={() => setLiveOnly((value) => !value)}
        >
          <Activity size={14} aria-hidden="true" />
        </IconButton>
        <IconButton ref={addButtonRef} label="New task" size="sm" onClick={() => onNewTask()}>
          <Plus size={15} aria-hidden="true" />
        </IconButton>
      </div>
      {arrange.reordering && <TaskReorderBar onDone={arrange.stop} />}
      <UnreadTaskEdgePill edge={edges.above} direction="above" onJump={edges.jumpToTask} />

      <DndContext
        sensors={sensors}
        collisionDetection={detectRow}
        onDragStart={(event) => setDrag({ id: String(event.active.id), over: null, zone: "inside" })}
        onDragMove={readDrag}
        onDragCancel={() => setDrag(null)}
        onDragEnd={() => {
          if (drag) move(drag.id, dropTarget);
          setDrag(null);
        }}
      >
        <div role="tree" aria-label="Tasks">{rows.map((row) => renderRow(row, true, treeTabStop))}</div>
        <EndDropArea active={drag !== null} over={drag?.over === END_OF_TREE} />
        <DragOverlay dropAnimation={null}>
          {/* Off to the side, so the row it would land on stays readable. */}
          {dragTask && <div className={cx(DS.surface.floating, "ml-20 mt-6 w-48 truncate px-2.5 py-1.5 text-[13px]")}>{dragTask.title}</div>}
        </DragOverlay>
      </DndContext>
      {rows.length === 0 && (
        <EmptyHint className="px-2 py-3">
          {terms.length > 0 ? "No matching tasks." : liveOnly ? "Nothing going on." : "No tasks yet."}
        </EmptyHint>
      )}

      {!filtering && setAside.length > 0 && (
        <SectionToggle
          open={showSetAside}
          onToggle={() => setShowSetAside((open) => !open)}
          icon={<EyeOff size={12} aria-hidden="true" />}
          label={`Set aside (${setAside.length})`}
        >
          {setAsideNeeds.size > 0 && <SectionMark kind="warning" label={needsYouCount(setAsideNeeds.size)} />}
          {setAsideUnread > 0 && <SectionMark kind="unread" label={unreadTasksLabel(setAsideUnread)} />}
        </SectionToggle>
      )}
      {!filtering && showSetAside && setAside.length > 0 && renderFlat("Set aside", setAside)}
      {!filtering && archived.length > 0 && (
        <SectionToggle
          open={showArchived}
          onToggle={() => setShowArchived((open) => !open)}
          icon={<Archive size={12} aria-hidden="true" />}
          label={`Archived (${archived.length})`}
        >
          {archivedNeeds > 0 && <SectionMark kind="needs-input" label={needsYouCount(archivedNeeds)} />}
          {archivedUnread > 0 && <SectionMark kind="unread" label={unreadTasksLabel(archivedUnread)} />}
        </SectionToggle>
      )}
      {!filtering && showArchived && archived.length > 0 && renderFlat("Archived", archived)}
      <UnreadTaskEdgePill edge={edges.below} direction="below" onJump={edges.jumpToTask} />

      {menu && menuTask && (
        <TaskContextMenu
          task={menuTask}
          position={menu}
          sessionMap={sessionMap}
          isUnread={isUnread}
          activeSessionId={activeSessionId}
          actions={{
            markRead,
            onUpdateTask,
            onDeleteTask,
            onAddSubtask: menuTask.status === "active" ? () => addSubtask(menuTask.id) : undefined,
            onRename: onUpdateTask ? () => setRenamingId(menuTask.id) : undefined,
            onMoveTo: onMoveTask ? () => setMovingId(menuTask.id) : undefined,
            onStartReorder: canMove && !arrange.reordering ? arrange.start : undefined,
          }}
          onClose={closeMenu}
        />
      )}
      {movingTask && (
        <MoveTaskDialog task={movingTask} tasks={tasks} onMove={(target) => move(movingTask.id, target)} onClose={() => setMovingId(null)} />
      )}
    </div>
  );
}
