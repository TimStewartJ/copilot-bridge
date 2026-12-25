import { Fragment } from "react";
import { ChevronRight, Plus } from "lucide-react";
import type { Task } from "../api";
import { compareSiblings } from "../../shared/task-tree";
import { Button, DisclosureRow, Section, StatusIcon } from "../design/primitives";
import { DS, cx } from "../design/tokens";
import { useTaskAttentionPresentation } from "../hooks/useTaskAttention";
import { useTaskOverviewQuery } from "../hooks/queries/useTaskOverview";

/** Where a task sits, outermost first; each step opens that task. */
export function TaskPath({ ancestors, onSelectTask, className }: {
  ancestors: readonly Task[];
  onSelectTask?: (taskId: string) => void;
  className?: string;
}) {
  if (ancestors.length === 0) return null;
  return (
    <nav aria-label="Parent tasks" className={cx("flex min-w-0 flex-wrap items-center gap-x-0.5 text-xs text-text-secondary", className)}>
      {ancestors.map((task) => (
        <Fragment key={task.id}>
          <button
            type="button"
            disabled={!onSelectTask}
            onClick={() => onSelectTask?.(task.id)}
            className={cx(DS.focus, "max-w-full truncate rounded py-0.5 enabled:hover:text-text-primary enabled:hover:underline enabled:hover:underline-offset-2")}
          >
            {task.title}
          </button>
          <ChevronRight size={11} aria-hidden="true" className="shrink-0 text-text-faint" />
        </Fragment>
      ))}
    </nav>
  );
}

interface SubtasksProps {
  onSelectTask?: (taskId: string) => void;
  onNewSubtask?: () => void;
  level?: "group" | "page";
}

interface SubtasksProps {
  onSelectTask?: (taskId: string) => void;
  onNewSubtask?: () => void;
  level?: "group" | "page";
}

/** The tasks directly under this one, archived ones folded; nothing when there are none. */
export function SubtasksSection({ taskId, tasks, ...props }: SubtasksProps & { taskId: string; tasks: readonly Task[] }) {
  const subtasks = tasks.filter((task) => task.parentId === taskId).sort(compareSiblings);
  return subtasks.length > 0 ? <Subtasks subtasks={subtasks} {...props} /> : null;
}

function Subtasks({ subtasks, onSelectTask, onNewSubtask, level }: SubtasksProps & { subtasks: Task[] }) {
  const overview = useTaskOverviewQuery();
  const { taskGlyphs, activityDescriptions } = useTaskAttentionPresentation(subtasks, undefined, overview);
  const open = subtasks.filter((task) => task.status === "active");
  const archived = subtasks.filter((task) => task.status === "archived");
  const renderList = (tasks: Task[]) => (
    <ul>
      {tasks.map((task) => {
        const glyph = task.status === "active" ? taskGlyphs.get(task.id) : null;
        return (
          <li key={task.id}>
            <button
              type="button"
              disabled={!onSelectTask}
              onClick={() => onSelectTask?.(task.id)}
              title={activityDescriptions.get(task.id) || undefined}
              className={cx(DS.row.base, DS.row.touch, onSelectTask && DS.row.interactive)}
            >
              <span className={cx("min-w-0 flex-1 truncate", task.status === "active" ? "text-text-primary" : "text-text-secondary")}>{task.title}</span>
              {glyph && <span className={DS.row.iconSlot}><StatusIcon kind={glyph} /></span>}
            </button>
          </li>
        );
      })}
    </ul>
  );
  return (
    <Section
      surface
      level={level}
      label="Subtasks"
      count={open.length}
      action={onNewSubtask && (
        <Button size="sm" variant="ghost" className="-mr-2" icon={<Plus size={13} aria-hidden="true" />} onClick={onNewSubtask}>
          New subtask
        </Button>
      )}
    >
      {open.length > 0 && renderList(open)}
      {archived.length > 0 && <DisclosureRow label={`${archived.length} archived`}>{renderList(archived)}</DisclosureRow>}
    </Section>
  );
}
