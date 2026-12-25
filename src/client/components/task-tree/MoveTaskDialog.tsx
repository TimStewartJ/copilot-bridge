import { useMemo } from "react";
import { CornerLeftUp } from "lucide-react";
import type { Task } from "../../api";
import Sheet from "../../design/Sheet";
import { DS } from "../../design/tokens";
import { taskSubtreeIds } from "../../../shared/task-tree";
import ContextTaskPicker from "../ContextTaskPicker";
import type { TaskMove } from "./task-tree-model";

/** Picks the task to put this one under; its own subtree is left out, since it cannot go there. */
export default function MoveTaskDialog({ task, tasks, onMove, onClose }: {
  task: Task;
  tasks: readonly Task[];
  onMove: (move: TaskMove) => void;
  onClose: () => void;
}) {
  const targets = useMemo(() => {
    const own = taskSubtreeIds(tasks, task.id);
    return tasks.filter((candidate) => !own.has(candidate.id));
  }, [task.id, tasks]);
  const choose = (parentId: string | null) => {
    onMove({ parentId });
    onClose();
  };
  return (
    <Sheet title="Move under" detail={task.title} focusFirstInput onClose={onClose} bodyClassName="px-3 pt-3">
      <ContextTaskPicker
        tasks={targets}
        selectedTaskId={task.parentId}
        onSelect={choose}
        overview={task.parentId ? (
          <button type="button" className={DS.menu.item} onClick={() => choose(null)}>
            <CornerLeftUp size={14} aria-hidden="true" className="shrink-0 text-text-faint" />
            Top level
          </button>
        ) : undefined}
      />
    </Sheet>
  );
}
