import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { Check, CornerDownLeft, Search, X } from "lucide-react";
import type { Task } from "../api";
import { EmptyHint, IconButton, IdentitySwatch, Section } from "../design/primitives";
import { cx, DS } from "../design/tokens";
import { useTaskGroupsQuery } from "../hooks/queries/useTaskGroups";
import useDueSetAsideIds from "../hooks/useDueSetAsideIds";
import { buildGroupSections, isSetAsideTask, sortTasksByStatusAndOrder } from "../task-helpers";
import {
  isPickerCompositionKey,
  matchesTaskSearch,
  parseTaskSearchTerms,
  resolveActiveTaskId,
  scrollRowIntoListView,
  splitHighlightSpans,
  stepActiveTaskId,
} from "./task-picker-nav";

const STICKY_HEADER_CLEARANCE_PX = 28;

function HighlightedTitle({ title, terms }: { title: string; terms: readonly string[] }) {
  if (terms.length === 0) return <>{title}</>;
  const spans = splitHighlightSpans(title, terms);
  return (
    <>
      {spans.map((span, index) => (span.match
        ? <span key={index} className="font-semibold text-text-primary">{span.text}</span>
        : <span key={index}>{span.text}</span>))}
    </>
  );
}

export default function ContextTaskPicker({
  tasks,
  selectedTaskId,
  disabled,
  autoSelectFirst = false,
  autoFocus = false,
  onSelect,
  overview,
}: {
  tasks: readonly Task[];
  selectedTaskId?: string | null;
  disabled?: boolean;
  /** Arm the first selectable row even before typing; use only on dedicated task pickers. */
  autoSelectFirst?: boolean;
  /** Focus the filter input on mount (for view switches inside an already-open Sheet). */
  autoFocus?: boolean;
  onSelect: (id: string) => void;
  overview?: ReactNode;
}) {
  const { data: groups } = useTaskGroupsQuery();
  const dueIds = useDueSetAsideIds(tasks);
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

  useLayoutEffect(() => {
    if (autoFocus && !disabled) inputRef.current?.focus();
  }, [autoFocus, disabled]);

  const active = useMemo(() => tasks.filter((task) => task.status === "active"), [tasks]);
  const terms = useMemo(() => parseTaskSearchTerms(search), [search]);
  const sections = useMemo(() => {
    const groupNames = new Map(groups?.map((group) => [group.id, group.name]));
    const working: Task[] = [];
    const aside: Task[] = [];
    for (const task of active) {
      const shelved = isSetAsideTask(task) && !dueIds.has(task.id);
      const name = groupNames.get(task.groupId ?? "") ?? "Ungrouped";
      if (matchesTaskSearch(terms, [task.title, name, shelved ? "set aside" : ""])) {
        (shelved ? aside : working).push(task);
      }
    }
    const results = buildGroupSections(working, groups ?? [])
      .filter(({ tasks }) => tasks.length > 0)
      .map(({ group, tasks }) => ({ group, tasks, label: group?.name ?? "Ungrouped" }));
    if (aside.length) results.push({ group: null, tasks: sortTasksByStatusAndOrder(aside), label: "Set aside" });
    return results;
  }, [active, groups, dueIds, terms]);

  const selectableIds = useMemo(
    () => sections.flatMap(({ tasks: groupTasks }) =>
      groupTasks.filter((task) => task.id !== selectedTaskId).map((task) => task.id)),
    [sections, selectedTaskId],
  );
  const activeTaskId = disabled
    ? null
    : resolveActiveTaskId(selectableIds, preferredId, terms.length > 0 || autoSelectFirst);

  useEffect(() => {
    if (!keyboardScrollRef.current) return;
    keyboardScrollRef.current = false;
    if (!activeTaskId) return;
    scrollRowIntoListView(listRef.current, rowRefs.current.get(activeTaskId) ?? null, STICKY_HEADER_CLEARANCE_PX);
  }, [activeTaskId]);

  const updateSearch = (next: string) => {
    const list = listRef.current;
    if (list) {
      // Keep the bottom sheet's search box in place while the result count changes.
      if (!search && list.clientHeight) list.style.setProperty("--picker-height", `${list.clientHeight}px`);
      list.scrollTop = 0;
    }
    setPreferredId(null);
    setSearch(next);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (disabled || isPickerCompositionKey(event, composing)) return;
    const hasModifier = event.metaKey || event.ctrlKey || event.altKey || event.shiftKey;
    if (hasModifier) return;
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
    if (event.pointerType !== "mouse" || disabled) return;
    const previous = lastPointerRef.current;
    if (previous && previous.x === event.clientX && previous.y === event.clientY) return;
    lastPointerRef.current = { x: event.clientX, y: event.clientY };
    if (preferredId !== taskId) setPreferredId(taskId);
  };

  return (
    <>
      {active.length > 0 && (
        <div className={cx(DS.field.group, "mb-2 shrink-0 flex-nowrap py-0 pl-2.5 pr-1")}>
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
            placeholder="Filter tasks or groups…"
            className={cx(DS.field.inline, "min-h-10 md:min-h-8")}
            value={search}
            disabled={disabled}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onChange={(event) => updateSearch(event.target.value)}
            onKeyDown={handleKeyDown}
          />
          {search && !disabled && (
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
      )}
      {overview}
      <div
        id={listId}
        ref={listRef}
        role="listbox"
        aria-label="Tasks"
        className={cx(
          "max-h-[min(56dvh,30rem)] scroll-pt-7 space-y-2 overflow-y-auto",
          search && "max-md:h-[var(--picker-height)]",
          active.length > 2 ? "min-h-24" : "min-h-10",
        )}
      >
        {sections.length === 0 && (
          <EmptyHint className="px-3 py-2">{active.length ? "No matching tasks." : "No active tasks."}</EmptyHint>
        )}
        {sections.map(({ group, label, tasks: groupTasks }) => (
          <Section
            key={group?.id ?? label}
            role="group"
            labelClassName="sticky top-0 bg-surface-overlay px-3"
            label={
              <span className="flex items-center gap-2 [overflow-wrap:anywhere]">
                {group && <IdentitySwatch color={group.color} />}
                {label}
              </span>
            }
          >
            {groupTasks.map((task) => {
              const selected = task.id === selectedTaskId;
              const isActive = !selected && task.id === activeTaskId;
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
                  aria-current={selected ? "true" : undefined}
                  disabled={disabled || selected}
                  className={cx(
                    DS.menu.item,
                    (isActive || (selected && !activeTaskId)) && DS.row.selected,
                    Boolean(activeTaskId) && !isActive && "aria-[selected=false]:hover:bg-transparent!",
                  )}
                  onPointerMove={!selected ? (event) => handleRowPointerMove(task.id, event) : undefined}
                  onClick={() => onSelect(task.id)}
                >
                  <span className={cx("min-w-0 flex-1 pl-4 [overflow-wrap:anywhere]", (selected || isActive) && "text-text-primary")}>
                    <HighlightedTitle title={task.title} terms={terms} />
                  </span>
                  {selected && <Check size={16} aria-hidden="true" className="shrink-0 text-text-primary" />}
                  {isActive && <CornerDownLeft size={13} aria-hidden="true" className="shrink-0 text-text-faint" />}
                </button>
              );
            })}
          </Section>
        ))}
      </div>
    </>
  );
}
