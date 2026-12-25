import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import type {
  BatchAction,
  Session,
  Task,
  TaskPatch,
} from "../api";
import { getSessionActivityTime } from "../api";
import { timeAgo } from "../time";
import { useTaskWorkspace } from "../hooks/useTaskWorkspace";
import { useTaskSessionStorageQuery } from "../hooks/queries/useTaskSessionStorage";
import {
  getTaskCompletionCounts,
  getTaskCompletionState,
  getTaskLifecycleDisplayState,
  getTaskStatusLabel,
} from "../task-completion-helpers";
import PullToRefresh, { type PullToRefreshScrollRestoration } from "./PullToRefresh";
import TaskGitStatusSummary from "./TaskGitStatusSummary";
import { TagPillList } from "./TagPill";
import { SubtasksSection, TaskPath } from "./TaskPlace";
import TaskKindBadge from "./TaskKindBadge";
import { formatRevisit } from "../lib/task-revisit";
import { LoadingSkeletonRegion, Skeleton, SkeletonText } from "./shared/Skeleton";
import { DS, cx } from "../design/tokens";
import { Badge, Button, Field, FieldList, FormRow, IconButton, Notice, Section, StatRow, TextInput } from "../design/primitives";
import {
  CheckCircle2,
  ClipboardCheck,
  FolderOpen,
  GitBranch,
  Info,
  Milestone,
  Pencil,
  StickyNote,
  Tags,
  TimerReset,
} from "lucide-react";

interface TaskDashboardProps {
  task: Task;
  tasks?: Task[];
  onSelectTask?: (taskId: string) => void;
  onNewTask?: (parentId?: string) => void;
  sessions: Session[];
  onNewSession: (taskId: string) => void;
  onUpdateTask: (taskId: string, updates: TaskPatch) => Promise<Task | null>;
  onTasksChanged?: () => void;
  isUnread?: (sessionId: string, modifiedTime?: string) => boolean;
  onSetTaskTags?: (taskId: string, tagIds: string[]) => void;
  onRefresh?: () => Promise<void>;
  onDeleteSession?: (sessionId: string) => void;
  onForkSession?: (sessionId: string) => void;
  onReloadSession?: (sessionId: string) => void;
  onArchiveSession?: (sessionId: string, archived: boolean) => void;
  archivingIds?: Set<string>;
  exitingIds?: Set<string>;
  onBulkAction?: (action: BatchAction, sessionIds: string[]) => void;
  onUnlinkFromTask?: (sessionId: string, taskId: string) => void;
  onMarkUnread?: (sessionId: string) => void;
  hasDraft?: (sessionId: string) => boolean;
  onRequestArchived?: () => void;
  archivedLoaded?: boolean;
  archivedLoading?: boolean;
  scrollRestoration?: PullToRefreshScrollRestoration;
}

type SignalTone = "success" | "warning" | "danger" | "info" | "muted";

interface ReadinessSignal {
  label: string;
  detail: string;
  tone: SignalTone;
}

interface ReadinessInsight {
  title: string;
  description?: string;
  tone: SignalTone;
  signals: ReadinessSignal[];
}

const NOTICE_TONE: Record<SignalTone, "success" | "warning" | "danger" | "info" | "neutral"> = {
  success: "success",
  warning: "warning",
  danger: "danger",
  info: "info",
  muted: "neutral",
};

const LIFECYCLE_TONE: Record<ReturnType<typeof getTaskLifecycleDisplayState>, "success" | "neutral" | "info"> = {
  completed: "success",
  archived: "neutral",
  active: "info",
};

export function TaskDashboardRouteSkeleton() {
  return (
    <LoadingSkeletonRegion
      isLoading
      label="Loading task overview"
      delayMs={160}
      className="flex-1 min-h-0"
    >
      <div className="h-full min-h-0 relative">
        <div className="absolute inset-0 overflow-y-auto">
          <div className={cx(DS.layout.pageColumn, "space-y-8")}>
            <header className="space-y-3">
              <div className="flex flex-wrap gap-2">
                <Skeleton width={72} height={14} shape="pill" />
                <Skeleton width={56} height={14} shape="pill" />
                <Skeleton width={110} height={14} shape="pill" />
              </div>
              <Skeleton width="58%" height={28} shape="pill" />
              <SkeletonText lines={1} widths={["64%"]} className="max-w-3xl" />
            </header>

            <StatRowSkeleton count={7} />

            <div className="grid grid-cols-1 gap-x-12 gap-y-8 lg:grid-cols-[1.05fr_0.95fr]">
              <section className="space-y-4">
                <Skeleton width={84} height={12} shape="pill" />
                <FieldListSkeleton rows={6} />
              </section>
              <section className="space-y-4">
                <Skeleton width={148} height={12} shape="pill" />
                <SkeletonText lines={2} widths={["88%", "64%"]} />
                <FieldListSkeleton rows={3} />
              </section>
            </div>
          </div>
        </div>
      </div>
    </LoadingSkeletonRegion>
  );
}

function StatRowSkeleton({ count }: { count: number }) {
  return (
    <div className="flex flex-wrap gap-x-8 gap-y-3">
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="space-y-1.5">
          <Skeleton width={44} height={18} shape="pill" />
          <Skeleton width={64} height={9} shape="pill" />
        </div>
      ))}
    </div>
  );
}

function FieldListSkeleton({ rows }: { rows: number }) {
  return (
    <div className={DS.surface.divided}>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="grid grid-cols-[8.5rem_minmax(0,1fr)] gap-4 py-3">
          <Skeleton width={72} height={10} shape="pill" />
          <Skeleton width={index % 2 === 0 ? "82%" : "56%"} height={10} shape="pill" />
        </div>
      ))}
    </div>
  );
}
export default function TaskDashboard({
  task,
  tasks = [],
  onSelectTask,
  onNewTask,
  sessions,
  onUpdateTask,
  onRefresh,
  scrollRestoration,
}: TaskDashboardProps) {
  const titleInputId = useId();
  const titleErrorId = `${titleInputId}-error`;
  const latestTitleTaskIdRef = useRef(task.id);
  latestTitleTaskIdRef.current = task.id;
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(task.title);
  const [savingTitle, setSavingTitle] = useState(false);
  const [titleError, setTitleError] = useState<string | null>(null);

  useEffect(() => {
    setEditingTitle(false);
    setTitleDraft(task.title);
    setSavingTitle(false);
    setTitleError(null);
  }, [task.id]);

  const cancelTitleEdit = () => {
    setEditingTitle(false);
    setTitleDraft(task.title);
    setTitleError(null);
  };

  const saveTitle = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (savingTitle) return;

    const title = titleDraft.trim();
    if (!title) {
      setTitleError("A task title is required.");
      return;
    }
    if (title === task.title) {
      cancelTitleEdit();
      return;
    }

    const requestedTaskId = task.id;
    setSavingTitle(true);
    setTitleError(null);
    try {
      const updatedTask = await onUpdateTask(requestedTaskId, { title });
      if (latestTitleTaskIdRef.current !== requestedTaskId) return;
      if (!updatedTask) {
        setTitleError("The title was not saved. Try again.");
        return;
      }
      setTitleDraft(updatedTask.title);
      setEditingTitle(false);
    } catch (error) {
      if (latestTitleTaskIdRef.current !== requestedTaskId) return;
      setTitleError(error instanceof Error && error.message
        ? `The title was not saved: ${error.message}`
        : "The title was not saved. Try again.");
    } finally {
      if (latestTitleTaskIdRef.current === requestedTaskId) setSavingTitle(false);
    }
  };

  const ws = useTaskWorkspace(task, tasks, sessions);
  const {
    enrichedWIs,
    enrichedPRs,
    triggers,
    taskGitStatus,
    checklistItems,
    checklistLoaded,
    linkedSessions,
    ancestors,
    inheritedTagIds,
    effectiveTags,
    relatedDocs,
    refresh,
  } = ws;
  const {
    data: sessionStorage,
    isLoading: sessionStorageLoading,
    refetch: refetchSessionStorage,
  } = useTaskSessionStorageQuery(
    task.id,
    task.sessionLinksRevision,
    task.sessionCount > 0,
  );

  const completionCounts = useMemo(() => getTaskCompletionCounts({
    checklistItems,
    linkedSessions,
    pullRequests: enrichedPRs.length > 0
      ? enrichedPRs
      : task.pullRequests.map(() => ({ status: null })),
  }), [checklistItems, linkedSessions, enrichedPRs, task.pullRequests]);

  const completionState = useMemo(
    () => getTaskCompletionState(task, completionCounts, { checklistLoaded }),
    [task, completionCounts, checklistLoaded],
  );

  const lastActivity = useMemo(() => getLatestActivity([
    task.updatedAt,
    task.completedAt,
    ...linkedSessions.map(getSessionActivityTime),
    ...checklistItems.flatMap((item) => [item.completedAt, item.createdAt]),
    ...triggers.triggers.flatMap((trigger) => [trigger.lastRunAt, trigger.updatedAt, trigger.createdAt]),
  ]), [checklistItems, linkedSessions, triggers.triggers, task.completedAt, task.updatedAt]);

  const readiness = useMemo(() => buildReadinessInsight({
    task,
    checklistLoaded,
    counts: completionCounts,
    completionState,
  }), [checklistLoaded, completionCounts, completionState, task]);

  const inheritedTagSet = inheritedTagIds instanceof Set
    ? inheritedTagIds
    : new Set<string>(inheritedTagIds ?? []);
  const notesExcerpt = summarizeMarkdown(task.notes);
  const contextStats = [
    { label: "Sessions", value: task.sessionCount },
    { label: "Checklist", value: checklistItems.length > 0 ? `${completionCounts.completedChecklistItems}/${checklistItems.length}` : "0" },
    { label: "PRs", value: task.pullRequests.length },
    { label: "Work items", value: task.workItems.length },
    { label: "Triggers", value: triggers.triggers.length },
    { label: "Docs", value: relatedDocs.length },
    {
      label: "Storage",
      value: sessionStorage || task.sessionCount === 0
        ? formatBytes(sessionStorage?.totalDiskSizeBytes ?? 0)
        : sessionStorageLoading ? "..." : "—",
    },
  ];

  const handleRefresh = async () => {
    await Promise.all([
      refresh(),
      task.sessionCount > 0 ? refetchSessionStorage() : undefined,
      onRefresh?.(),
    ]);
  };

  return (
    <div className="flex-1 min-h-0 relative">
      <PullToRefresh
        onRefresh={handleRefresh}
        className="absolute inset-0"
        scrollRestoration={scrollRestoration}
      >
        <div className={cx(DS.layout.pageColumn, "space-y-8")}>
          <header className="space-y-2">
            <TaskPath ancestors={ancestors} onSelectTask={onSelectTask} />
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-text-muted">
              <Badge tone={LIFECYCLE_TONE[getTaskLifecycleDisplayState(task)]}>{getTaskStatusLabel(task)}</Badge>
              <TaskKindBadge kind={task.kind} showTask />
              <span className={DS.text.meta}>Last activity {timeAgo(lastActivity)}</span>
            </div>
            <div className="flex min-w-0 items-start gap-2">
              <h1 className={cx(DS.text.pageTitle, "min-w-0 flex-1")}>{task.title}</h1>
              {!editingTitle && (
                <IconButton
                  size="sm"
                  label="Edit title"
                  onClick={() => {
                    setTitleDraft(task.title);
                    setTitleError(null);
                    setEditingTitle(true);
                  }}
                >
                  <Pencil size={14} aria-hidden="true" />
                </IconButton>
              )}
            </div>
            {editingTitle && (
              <form onSubmit={(event) => { void saveTitle(event); }} className="max-w-3xl space-y-2">
                <FormRow label="Task title" htmlFor={titleInputId}>
                  <TextInput
                    id={titleInputId}
                    autoFocus
                    value={titleDraft}
                    onChange={(event) => {
                      setTitleDraft(event.target.value);
                      setTitleError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Escape" && !savingTitle) {
                        event.preventDefault();
                        cancelTitleEdit();
                      }
                    }}
                    aria-invalid={titleError ? true : undefined}
                    aria-describedby={titleError ? titleErrorId : undefined}
                    disabled={savingTitle}
                  />
                  {titleError && <p id={titleErrorId} role="alert" className="text-xs text-error">{titleError}</p>}
                </FormRow>
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="sm" type="submit" disabled={savingTitle}>
                    {savingTitle ? "Saving…" : "Save title"}
                  </Button>
                  <Button size="sm" type="button" variant="ghost" disabled={savingTitle} onClick={cancelTitleEdit}>
                    Cancel
                  </Button>
                </div>
              </form>
            )}
          </header>

          <StatRow stats={contextStats} />

          <SubtasksSection level="page" taskId={task.id} tasks={tasks} onSelectTask={onSelectTask} onNewSubtask={onNewTask && (() => onNewTask(task.id))} />

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.05fr_0.95fr]">
            <Section level="page" label="Task brief" surface>
              <FieldList>
                <Field icon={<StickyNote size={13} />} label="Summary" empty="No notes yet.">
                  {notesExcerpt}
                </Field>
                <Field
                  icon={<Milestone size={13} />}
                  label="Done when"
                  empty={task.kind === "ongoing" ? "No fixed finish line." : "Not set."}
                >
                  {task.kind === "ongoing" ? undefined : task.doneWhen}
                </Field>
                {task.deferred && <Field label="Deferred">Set aside until resumed. Automation is unchanged.</Field>}
                <Field icon={<ClipboardCheck size={13} />} label="Next step" empty="Not set.">
                  {task.nextAction}
                </Field>
                <Field label="Waiting for" empty="Not set.">
                  {task.waitingOn}
                </Field>
                <Field icon={<TimerReset size={13} />} label="Revisit on" empty="Not set.">
                  {task.nextTouchAt ? formatFollowUp(task.nextTouchAt) : undefined}
                </Field>
                <Field icon={<FolderOpen size={13} />} label="Workspace" empty="No workspace set." mono>
                  {task.cwd}
                </Field>
                {taskGitStatus && (
                  <Field icon={<GitBranch size={13} />} label="Git status">
                    <TaskGitStatusSummary gitStatus={taskGitStatus} />
                  </Field>
                )}
                <Field icon={<Tags size={13} />} label="Tags" empty="No tags attached.">
                  {effectiveTags.length > 0
                    ? <TagPillList tags={effectiveTags} inheritedTagIds={inheritedTagSet} size="sm" />
                    : undefined}
                </Field>
              </FieldList>
            </Section>

            <Section level="page" label="Completion checks" surface>
              <Notice
                tone={NOTICE_TONE[readiness.tone]}
                role="status"
                icon={readiness.tone === "success" ? <CheckCircle2 size={15} /> : <Info size={15} />}
                title={<span className="text-[13px]">{readiness.title}</span>}
              >
                {readiness.description}
              </Notice>

              <div className={cx(DS.surface.divided, "mt-2")}>
                {readiness.signals.map((signal) => (
                  <div key={signal.label} className="py-2.5">
                    <div className="flex items-center justify-between gap-3">
                      <div className="text-[13px] font-medium text-text-primary">
                        {signal.label}
                      </div>
                      <Badge tone={signal.tone === "danger" ? "danger" : signal.tone === "warning" ? "warning" : "neutral"}>
                        {signal.tone === "danger" ? "Blocking" : signal.tone === "warning" ? "Check" : signal.tone === "success" ? "Clear" : "Context"}
                      </Badge>
                    </div>
                    <div className="mt-0.5 text-xs leading-relaxed text-text-muted">
                      {signal.detail}
                    </div>
                  </div>
                ))}
              </div>
            </Section>
          </div>
        </div>
      </PullToRefresh>
    </div>
  );
}
function buildReadinessInsight({
  task,
  checklistLoaded,
  counts,
  completionState,
}: {
  task: Task;
  checklistLoaded?: boolean;
  counts: ReturnType<typeof getTaskCompletionCounts>;
  completionState: ReturnType<typeof getTaskCompletionState>;
}): ReadinessInsight {
  const lifecycle = getTaskLifecycleDisplayState(task);
  const signals: ReadinessSignal[] = [];

  if (lifecycle === "completed") {
    signals.push({
      label: "Completion",
      detail: task.doneWhen ? `Finished against: ${task.doneWhen}` : "This task is already completed.",
      tone: "success",
    });
    return {
      title: "Completed",
      description: task.completedAt ? `Completed ${timeAgo(task.completedAt)}.` : "This task is already complete.",
      tone: "success",
      signals,
    };
  }

  if (lifecycle === "archived") {
    signals.push({
      label: "Lifecycle",
      detail: "Archived without marking complete.",
      tone: "muted",
    });
    return {
      title: "Archived",
      tone: "muted",
      signals,
    };
  }

  if (task.kind === "ongoing") {
    signals.push({
      label: "Ongoing",
      detail: "No fixed finish line.",
      tone: "info",
    });
    return {
      title: "Ongoing work",
      tone: "info",
      signals,
    };
  }

  if (checklistLoaded === false) {
    signals.push({
      label: "Checklist loading",
      detail: "Checks are incomplete until the checklist loads.",
      tone: "warning",
    });
  }
  if (counts.openChecklistItems > 0) {
    signals.push({
      label: "Open checklist",
      detail: `${counts.openChecklistItems} checklist ${counts.openChecklistItems === 1 ? "item remains" : "items remain"}.`,
      tone: "danger",
    });
  }
  if (counts.busySessions > 0) {
    signals.push({
      label: "Busy sessions",
      detail: `${counts.busySessions} linked ${counts.busySessions === 1 ? "session is" : "sessions are"} still running or stalled.`,
      tone: "danger",
    });
  }
  if (counts.activePullRequests > 0) {
    signals.push({
      label: "Active PRs",
      detail: `${counts.activePullRequests} linked ${counts.activePullRequests === 1 ? "PR is" : "PRs are"} still active.`,
      tone: "danger",
    });
  }
  if (counts.unknownPullRequests > 0) {
    signals.push({
      label: "Unknown PR status",
      detail: `${counts.unknownPullRequests} linked ${counts.unknownPullRequests === 1 ? "PR has" : "PRs have"} unknown status.`,
      tone: "warning",
    });
  }
  if (task.waitingOn) {
    signals.push({
      label: "Waiting for",
      detail: task.waitingOn,
      tone: "muted",
    });
  }

  if (completionState.isReadyToComplete) {
    signals.push({
      label: "Completion signals",
      detail: completionState.ctaDescription,
      tone: "success",
    });
    return {
      title: "Completion checks clear",
      description: "No open checklist, session or PR checks.",
      tone: "success",
      signals,
    };
  }

  return {
    title: "Not ready",
    description: completionState.blockers.length > 0
      ? completionState.blockers.join(" • ")
      : "Review the checks below.",
    tone: signals.some((signal) => signal.tone === "danger") ? "danger" : "warning",
    signals,
  };
}

function getLatestActivity(values: Array<string | undefined>): string {
  const valid = values.filter((value): value is string => (
    typeof value === "string" && !Number.isNaN(Date.parse(value))
  ));
  if (valid.length === 0) return new Date().toISOString();
  return valid.reduce((latest, value) => Date.parse(value) > Date.parse(latest) ? value : latest, valid[0]);
}

function summarizeMarkdown(value: string): string {
  const plain = value
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
    .replace(/[#>*_\-~]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= 180) return plain;
  return `${plain.slice(0, 177).trim()}...`;
}

function formatFollowUp(value?: string): string {
  return value ? formatRevisit(value) : "No revisit date set.";
}

function formatBytes(value: number): string {
  if (value <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"] as const;
  let size = value;
  let unitIndex = 0;
  while (size >= 1024 && unitIndex < units.length - 1) {
    size /= 1024;
    unitIndex += 1;
  }
  return `${size >= 10 || unitIndex === 0 ? Math.round(size) : size.toFixed(1)} ${units[unitIndex]}`;
}
