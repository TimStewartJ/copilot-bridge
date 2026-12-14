import { useMemo, useRef, useState, type ReactNode } from "react";
import { Check } from "lucide-react";
import type { Task } from "../api";
import { EmptyHint, IdentitySwatch, Section, TextInput } from "../design/primitives";
import { cx, DS } from "../design/tokens";
import { useTaskGroupsQuery } from "../hooks/queries/useTaskGroups";
import useDueSetAsideIds from "../hooks/useDueSetAsideIds";
import { buildGroupSections, isSetAsideTask, sortTasksByStatusAndOrder } from "../task-helpers";

export default function ContextTaskPicker({ tasks, selectedTaskId, disabled, onSelect, overview }: {
  tasks: readonly Task[];
  selectedTaskId?: string | null;
  disabled?: boolean;
  onSelect: (id: string) => void;
  overview?: ReactNode;
}) {
  const { data: groups } = useTaskGroupsQuery();
  const dueIds = useDueSetAsideIds(tasks);
  const [search, setSearch] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const active = useMemo(() => tasks.filter((task) => task.status === "active"), [tasks]);
  const sections = useMemo(() => {
    const groupNames = new Map(groups?.map((group) => [group.id, group.name]));
    const query = search.trim().toLowerCase();
    const working: Task[] = [];
    const aside: Task[] = [];
    for (const task of active) {
      const shelved = isSetAsideTask(task) && !dueIds.has(task.id);
      const name = groupNames.get(task.groupId ?? "") ?? "Ungrouped";
      if (!query || task.title.toLowerCase().includes(query) || name.toLowerCase().includes(query)
        || (shelved && "set aside".includes(query))) {
        (shelved ? aside : working).push(task);
      }
    }
    const results = buildGroupSections(working, groups ?? [])
      .filter(({ tasks }) => tasks.length > 0)
      .map(({ group, tasks }) => ({ group, tasks, label: group?.name ?? "Ungrouped" }));
    if (aside.length) results.push({ group: null, tasks: sortTasksByStatusAndOrder(aside), label: "Set aside" });
    return results;
  }, [active, groups, dueIds, search]);

  return (
    <>
      {active.length > 0 && (
        <TextInput
          type="search"
          inputSize="sm"
          aria-label="Filter tasks"
          placeholder="Filter tasks or groups…"
          className="mb-1.5 shrink-0"
          value={search}
          disabled={disabled}
          onChange={(event) => {
            const list = listRef.current;
            if (list) {
              // Keep the bottom sheet's search box in place while the result count changes.
              if (!search && list.clientHeight) list.style.setProperty("--picker-height", `${list.clientHeight}px`);
              list.scrollTop = 0;
            }
            setSearch(event.target.value);
          }}
        />
      )}
      {overview}
      <div ref={listRef} role="group" aria-label="Tasks" className={cx(
        "max-h-[min(56dvh,30rem)] scroll-pt-7 space-y-2 overflow-y-auto",
        search && "max-md:h-[var(--picker-height)]",
        active.length > 2 ? "min-h-24" : "min-h-10",
      )}>
        {sections.length === 0 && (
          <EmptyHint className="px-3 py-2">{active.length ? "No matching tasks." : "No active tasks."}</EmptyHint>
        )}
        {sections.map(({ group, label, tasks }) => (
          <Section
            key={group?.id ?? label}
            labelClassName="sticky top-0 bg-surface-overlay px-3"
            label={
              <span className="flex items-center gap-2 [overflow-wrap:anywhere]">
                {group && <IdentitySwatch color={group.color} />}
                {label}
              </span>
            }
          >
            {tasks.map((task) => {
              const selected = task.id === selectedTaskId;
              return (
                <button
                  key={task.id}
                  type="button"
                  aria-current={selected ? "true" : undefined}
                  disabled={disabled || selected}
                  className={cx(DS.menu.item, selected && DS.row.selected)}
                  onClick={() => onSelect(task.id)}
                >
                  <span className={cx("min-w-0 flex-1 pl-4 [overflow-wrap:anywhere]", selected && "text-text-primary")}>
                    {task.title}
                  </span>
                  {selected && <Check size={16} aria-hidden="true" className="shrink-0 text-text-primary" />}
                </button>
              );
            })}
          </Section>
        ))}
      </div>
    </>
  );
}
