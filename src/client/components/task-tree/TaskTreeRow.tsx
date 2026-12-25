import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { useDraggable, useDroppable } from "@dnd-kit/core";
import { ChevronRight, GripVertical, MoreHorizontal, Plus } from "lucide-react";
import { DS, cx, type DsStatusKind } from "../../design/tokens";
import { IconButton, StatusIcon } from "../../design/primitives";
import type { LongPressBindings } from "../../hooks/useLongPressMenu";
import { splitHighlightSpans } from "../task-picker-nav";
import type { TaskDropZone, TaskTreeRow as Row } from "./task-tree-model";

/** Deeper levels stop moving right, so a title always keeps some room. */
const MAX_INDENT = 8;

export type TaskTreeDensity = "rail" | "touch";

export interface TaskTreeRowProps {
  row: Row;
  density: TaskTreeDensity;
  selected: boolean;
  /** The row Tab lands on; arrow keys move from there. */
  tabStop: boolean;
  menuOpen: boolean;
  pressed: boolean;
  glyph: DsStatusKind | null;
  /** What the glyph says, for assistive technology. */
  glyphLabel?: string;
  unread: boolean;
  title?: string;
  /** Where the task sits, for a row outside its place in the tree. */
  path?: string;
  /** A state the row's place does not show, such as Archived inside the tree. */
  standing?: string;
  age?: string;
  terms?: readonly string[];
  /** Mouse drag on the row moves it. */
  draggable: boolean;
  /** Phone mode with drag handles; the row does not open the task. */
  arranging: boolean;
  dropZone: TaskDropZone | null;
  renaming: boolean;
  /** `refocus` when the keyboard ended it, so focus returns to the row. */
  onRename: (title: string | null, refocus: boolean) => void;
  bindings: LongPressBindings;
  onToggle: () => void;
  /** Returns the request, so the button can show its progress. */
  onAddSubtask: () => unknown;
  onOpenMenu: (event: MouseEvent<HTMLElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  onHandleKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

function RenameField({ title, onRename }: { title: string; onRename: TaskTreeRowProps["onRename"] }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(title);
  const settled = useRef(false);
  const settle = (next: string | null, refocus: boolean) => {
    if (settled.current) return;
    settled.current = true;
    onRename(next, refocus);
  };
  useEffect(() => { inputRef.current?.select(); }, []);
  return (
    <input
      ref={inputRef}
      autoFocus
      value={value}
      aria-label={`Rename ${title}`}
      className={cx(DS.field.inline, "min-h-0! w-full rounded px-1 ring-1 ring-control-edge")}
      onChange={(event) => setValue(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onBlur={() => settle(value, false)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") settle(value, true);
        if (event.key === "Escape") settle(null, true);
      }}
    />
  );
}

export default function TaskTreeRow({
  row, density, selected, tabStop, menuOpen, pressed, glyph, glyphLabel, unread, title, path, standing, age, terms = [],
  draggable, arranging, dropZone, renaming, onRename, bindings, onToggle, onAddSubtask, onOpenMenu, onKeyDown, onHandleKeyDown,
}: TaskTreeRowProps) {
  const { task, depth, context, hasChildren, expanded, hidden } = row;
  const touch = density === "touch";
  const drag = useDraggable({ id: task.id, disabled: !draggable && !arranging });
  const drop = useDroppable({ id: task.id, disabled: !draggable && !arranging });
  const setRef = (node: HTMLElement | null) => {
    drag.setNodeRef(node);
    drop.setNodeRef(node);
  };
  const startDrag = drag.listeners?.onPointerDown as ((event: PointerEvent<HTMLElement>) => void) | undefined;
  const spans = splitHighlightSpans(task.title, terms);

  return (
    <div
      ref={setRef}
      role="treeitem"
      aria-level={depth + 1}
      aria-expanded={hasChildren ? expanded : undefined}
      aria-selected={selected}
      aria-label={[task.title, glyph ? glyphLabel : undefined, standing].filter(Boolean).join(", ")}
      tabIndex={tabStop ? 0 : -1}
      data-task-id={task.id}
      data-unread-task-id={unread ? task.id : undefined}
      data-task-status={glyph ?? undefined}
      title={title}
      {...(arranging ? {} : bindings)}
      onKeyDown={onKeyDown}
      onPointerDown={draggable && !renaming && startDrag ? (event) => {
        // A finger scrolls the list; it moves tasks by their handles.
        if (event.pointerType !== "touch") startDrag(event);
      } : undefined}
      className={cx(
        DS.focus,
        "group/row no-callout relative flex min-w-0 cursor-pointer select-none items-center rounded-md pr-1.5 text-[13px]",
        touch ? "min-h-11 text-sm" : "h-7",
        selected ? DS.row.selected : menuOpen || pressed ? "bg-bg-hover" : !arranging && "hover:bg-bg-hover/60",
        dropZone === "inside" && "bg-bg-hover ring-1 ring-inset ring-text-secondary",
        drag.isDragging && "opacity-40",
      )}
    >
      {Array.from({ length: Math.min(depth, MAX_INDENT) }, (_, level) => (
        <span key={level} aria-hidden="true" className={cx("shrink-0 self-stretch border-l border-border", touch ? "ml-3 w-1.5" : "ml-2.5 w-1")} />
      ))}
      {hasChildren ? (
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          data-task-toggle={task.id}
          onClick={(event) => { event.stopPropagation(); onToggle(); }}
          onPointerDown={(event) => event.stopPropagation()}
          className={cx("flex shrink-0 items-center justify-center self-stretch text-text-faint hover:text-text-primary", touch ? "w-6" : "w-5")}
        >
          <ChevronRight size={touch ? 14 : 12} className={cx(DS.row.chevron, expanded && DS.row.chevronOpen)} />
        </button>
      ) : <span aria-hidden="true" className={cx("shrink-0", touch ? "w-6" : "w-5")} />}

      {renaming ? <RenameField title={task.title} onRename={onRename} /> : (
        <span className={cx(
          "min-w-0 truncate",
          unread || glyph === "needs-input" ? "font-semibold" : hasChildren && "font-medium",
          context ? "text-text-faint" : "text-text-primary",
        )}>
          {spans.map((span, index) => span.match
            ? <mark key={index} className="bg-transparent font-semibold text-inherit underline decoration-text-faint underline-offset-2">{span.text}</mark>
            : <span key={index}>{span.text}</span>)}
        </span>
      )}
      {hidden.length > 0 && !renaming && (
        <span aria-label={`${hidden.length} folded`} className="ml-1.5 shrink-0 text-[11px] tabular-nums text-text-faint">{hidden.length}</span>
      )}
      {path && <span className="ml-2 max-w-[38%] shrink-0 truncate text-[11px] text-text-faint">{path}</span>}

      <span className={cx("ml-auto flex shrink-0 items-center gap-1.5 pl-2 text-[11px] tabular-nums text-text-faint",
        !touch && !arranging && !renaming && "group-hover/row:invisible")}>
        {touch && age && <span>{age}</span>}
        <span className="flex w-3.5 justify-center">
          {/* Quieter than the rest: many tasks only need a look, and none of them is going on. */}
          {glyph && <StatusIcon kind={glyph} decorative className={glyph === "review" ? "opacity-45" : undefined} />}
        </span>
      </span>

      {!touch && !arranging && !renaming && (
        <span className="absolute inset-y-0 right-0.5 hidden items-center group-hover/row:flex">
          {task.status === "active" && (
            <IconButton label={`New subtask in ${task.title}`} size="sm" tabIndex={-1} className="h-6! w-6!"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => { event.stopPropagation(); return onAddSubtask(); }}>
              <Plus size={13} aria-hidden="true" />
            </IconButton>
          )}
          <IconButton label={`Actions for ${task.title}`} size="sm" tabIndex={-1} className="h-6! w-6!"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => { event.stopPropagation(); onOpenMenu(event); }}>
            <MoreHorizontal size={13} aria-hidden="true" />
          </IconButton>
        </span>
      )}
      {arranging && (
        <IconButton
          {...drag.listeners}
          label={`Move ${task.title}`}
          title="Drag, or use the arrow keys"
          data-task-move-handle={task.id}
          onKeyDown={onHandleKeyDown}
          className="touch-none cursor-grab text-text-muted active:cursor-grabbing"
        >
          <GripVertical size={16} aria-hidden="true" />
        </IconButton>
      )}
      {dropZone && dropZone !== "inside" && (
        <span
          aria-hidden="true"
          data-drop-line={dropZone}
          style={{ left: `${Math.min(depth, MAX_INDENT) * (touch ? 18 : 14) + 6}px` }}
          className={cx("pointer-events-none absolute right-1 z-10 h-0.5 rounded-full bg-text-primary", dropZone === "before" ? "-top-px" : "-bottom-px")}
        />
      )}
    </div>
  );
}
