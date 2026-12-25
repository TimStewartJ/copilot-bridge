import type { Session, Task } from "../api";
import { useTaskAttention } from "../hooks/useTaskAttention";
import type { TaskSessionSource } from "../hooks/useTaskIndicators";
import TaskTree, { type TaskTreeActions } from "./task-tree/TaskTree";

interface TaskListProps extends TaskTreeActions {
  tasks: Task[];
  activeTaskId: string | null;
  activeSessionId?: string | null;
  sessions?: Session[];
  isUnread?: (sessionId: string, modifiedTime?: string) => boolean;
  readStateReady?: boolean;
  readStateError?: string;
  sessionSource?: TaskSessionSource;
}

/** The phone's task list; the page around it scrolls. */
export default function TaskList({ readStateReady, readStateError, sessionSource, ...props }: TaskListProps) {
  const { tasks, sessions = [], isUnread, activeSessionId } = props;
  const attention = useTaskAttention(tasks, sessions, isUnread, activeSessionId, readStateReady, readStateError, sessionSource);
  return (
    <div className="p-2">
      <TaskTree {...props} attention={attention} density="touch" />
    </div>
  );
}
