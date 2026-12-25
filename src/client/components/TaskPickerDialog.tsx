import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { Task } from "../api";
import { CornerDownLeft, Search, X } from "lucide-react";
import { formatTaskPath, taskAncestors } from "../../shared/task-tree";
import TaskKindBadge from "./TaskKindBadge";
import { useModalDialog } from "./shared/useModalDialog";
import { EmptyHint, IconButton } from "../design/primitives";
import { DS, cx } from "../design/tokens";
import {
  isPickerCompositionKey,
  matchesTaskSearch,
  parseTaskSearchTerms,
  resolveActiveTaskId,
  scrollRowIntoListView,
  splitHighlightSpans,
  stepActiveTaskId,
} from "./task-picker-nav";

const STATUS_COLORS: Record<string, string> = {
  active: "bg-info-surface text-info",
  done: "bg-success/15 text-success",
  archived: "bg-text-muted/15 text-text-muted",
};

interface TaskPickerDialogProps {
  tasks: Task[];
  onSelect: (taskId: string) => void;
  onClose: () => void;
}

export default function TaskPickerDialog({
  tasks,
  onSelect,
  onClose,
}: TaskPickerDialogProps) {
  const [search, setSearch] = useState("");
  const [preferredId, setPreferredId] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const keyboardScrollRef = useRef(false);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const listId = useId();
  const optionId = (id: string) => `${listId}-opt-${id}`;
  const { titleId, dialogProps } = useModalDialog({ onDismiss: onClose });

  useLayoutEffect(() => {
    inputRef.current?.focus();
  }, []);

  const pickable = useMemo(() => tasks.filter((t) => t.status === "active"), [tasks]);
  const terms = useMemo(() => parseTaskSearchTerms(search), [search]);
  const paths = useMemo(() => {
    const byId = new Map(tasks.map((task) => [task.id, task]));
    return new Map(tasks.map((task) => [task.id, formatTaskPath(taskAncestors(byId, task.id))]));
  }, [tasks]);
  const filtered = useMemo(
    () => pickable.filter((t) => matchesTaskSearch(terms, [t.title, paths.get(t.id) ?? ""])),
    [paths, pickable, terms],
  );
  const selectableIds = useMemo(() => filtered.map((t) => t.id), [filtered]);
  const activeTaskId = resolveActiveTaskId(selectableIds, preferredId, terms.length > 0);

  useEffect(() => {
    if (!keyboardScrollRef.current) return;
    keyboardScrollRef.current = false;
    if (!activeTaskId) return;
    scrollRowIntoListView(listRef.current, rowRefs.current.get(activeTaskId) ?? null);
  }, [activeTaskId]);

  const updateSearch = (next: string) => {
    if (listRef.current) listRef.current.scrollTop = 0;
    setPreferredId(null);
    setSearch(next);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isPickerCompositionKey(event, composing)) return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (selectableIds.length === 0) return;
      event.preventDefault();
      const next = stepActiveTaskId(selectableIds, activeTaskId, event.key === "ArrowDown" ? 1 : -1);
      keyboardScrollRef.current = true;
      setPreferredId(next);
      return;
    }
    if (event.key === "Enter" && !event.repeat && activeTaskId) {
      event.preventDefault();
      onSelect(activeTaskId);
    }
  };

  const handleRowPointerMove = (taskId: string, event: PointerEvent<HTMLButtonElement>) => {
    if (event.pointerType !== "mouse") return;
    const previous = lastPointerRef.current;
    if (previous && previous.x === event.clientX && previous.y === event.clientY) return;
    lastPointerRef.current = { x: event.clientX, y: event.clientY };
    if (preferredId !== taskId) setPreferredId(taskId);
  };

  return (
    <div
      className="fixed inset-0 bg-black/60 flex items-center justify-center z-50"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        {...dialogProps}
        className={cx(DS.surface.dialog, "w-full max-w-[400px] mx-4 max-h-[60vh] flex flex-col")}
      >
        <div className="flex items-center justify-between p-4 border-b border-border">
          <h3 id={titleId} className="font-medium text-sm">Link to Task</h3>
          <button
            type="button"
            onClick={onClose}
            className={cx(DS.button.base, DS.button.size.sm, DS.button.variant.ghost)}
            aria-label="Close"
          >
            <X size={16} />
          </button>
        </div>

        <div className="p-3 border-b border-border">
          <div className={cx(DS.field.group, "flex-nowrap py-0 pl-2.5 pr-1")}>
            <Search size={14} aria-hidden="true" className="shrink-0 text-text-faint" />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-label="Filter tasks"
              aria-expanded={true}
              aria-autocomplete="list"
              aria-controls={listId}
              aria-activedescendant={activeTaskId ? optionId(activeTaskId) : undefined}
              autoComplete="off"
              spellCheck={false}
              enterKeyHint={activeTaskId ? "go" : "search"}
              value={search}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              onChange={(e) => updateSearch(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="Filter tasks…"
              className={cx(DS.field.inline, "min-h-10 md:min-h-9")}
            />
            {search && (
              <IconButton
                label="Clear filter"
                size="sm"
                className="text-text-faint hover:text-text-primary"
                onClick={() => {
                  updateSearch("");
                  inputRef.current?.focus();
                }}
              >
                <X size={14} aria-hidden="true" />
              </IconButton>
            )}
          </div>
        </div>

        <div id={listId} ref={listRef} role="listbox" aria-label="Tasks" className="flex-1 overflow-y-auto p-2 space-y-1">
          {filtered.length === 0 ? (
            <EmptyHint className="px-3 py-4 text-center">
              {pickable.length === 0 ? "No active tasks." : "No matching tasks."}
            </EmptyHint>
          ) : (
            filtered.map((task) => {
              const isActive = task.id === activeTaskId;
              const spans = terms.length > 0 ? splitHighlightSpans(task.title, terms) : null;
              return (
                <button
                  key={task.id}
                  id={optionId(task.id)}
                  ref={(node) => {
                    if (node) rowRefs.current.set(task.id, node);
                    else rowRefs.current.delete(task.id);
                  }}
                  type="button"
                  role="option"
                  aria-selected={isActive}
                  onPointerMove={(event) => handleRowPointerMove(task.id, event)}
                  onClick={() => onSelect(task.id)}
                  className={cx(
                    DS.row.stacked,
                    "py-2",
                    isActive && DS.row.selected,
                    Boolean(activeTaskId) && !isActive && "aria-[selected=false]:hover:bg-transparent!",
                  )}
                >
                  <div className="flex items-center gap-2">
                    <span className="font-medium truncate flex-1">
                      {spans
                        ? spans.map((span, index) => (span.match
                          ? <span key={index} className="font-semibold text-text-primary">{span.text}</span>
                          : <span key={index}>{span.text}</span>))
                        : task.title}
                    </span>
                    <TaskKindBadge kind={task.kind} iconOnly className="shrink-0" />
                    <span
                      className={cx(DS.badge.base, "shrink-0", STATUS_COLORS[task.status] ?? "")}
                    >
                      {task.status}
                    </span>
                    {isActive && <CornerDownLeft size={13} aria-hidden="true" className="shrink-0 text-text-faint" />}
                  </div>
                  <div className="text-[10px] text-text-faint">
                    {paths.get(task.id) && `${paths.get(task.id)} · `}
                    {task.sessionCount} session{task.sessionCount !== 1 ? "s" : ""}
                    {task.workItems.length > 0 &&
                      ` · ${task.workItems.length} work item${task.workItems.length !== 1 ? "s" : ""}`}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
