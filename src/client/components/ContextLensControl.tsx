import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronDown,
  ClipboardList,
  Compass,
  GitFork,
  Loader2,
  Minimize2,
  RotateCcw,
  Unlink,
} from "lucide-react";
import {
  forkSession,
  resetSession,
  setSessionContext,
  type ResetSessionResponse,
  type SetSessionContextResponse,
  type Task,
} from "../api";
import { queryKeys } from "../queryClient";
import { helmStateQueryKey } from "../helm/helm-api";
import { helmPinsQueryKey } from "../helm/helm-pins";
import { DS, cx } from "../design/tokens";
import { Button, EmptyHint, Notice, Section, TextInput } from "../design/primitives";
import Sheet from "../design/Sheet";

export interface ContextLensControlProps {
  sessionId: string;
  currentTaskId: string | null;
  currentTaskTitle?: string | null;
  tasks: readonly Task[];
  busy?: boolean;
  /** Unlinked label: "Overview" inside Helm/Multiview, "No task" in standalone chats. */
  unlinkedLabel?: "Overview" | "No task";
  /** Pin newly forked chats into Multiview when triggered from Helm. */
  pinForkInMultiview?: boolean;
  /** Tighter trigger button for narrow multi-pane headers. */
  compact?: boolean;
  onBeforeOpen?: () => void;
  onContextChanged?: (result: SetSessionContextResponse) => void;
  onForked?: (sessionId: string, targetTaskId: string | null) => void;
  onReset?: (result: ResetSessionResponse) => void;
}

type PendingAction = null | "context" | "fork" | "compact" | "fresh";

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Shared context lens trigger and sheet for task switching, forking, and context resets. */
export default function ContextLensControl({
  sessionId,
  currentTaskId,
  currentTaskTitle,
  tasks,
  busy = false,
  unlinkedLabel = "No task",
  pinForkInMultiview = false,
  compact = false,
  onBeforeOpen,
  onContextChanged,
  onForked,
  onReset,
}: ContextLensControlProps) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"main" | "fork">("main");
  const [search, setSearch] = useState("");
  const [carryForward, setCarryForward] = useState(true);
  const [pending, setPending] = useState<PendingAction>(null);
  const [error, setError] = useState<string | null>(null);

  const currentTask = useMemo(
    () => (currentTaskId ? tasks.find((task) => task.id === currentTaskId) : undefined),
    [currentTaskId, tasks],
  );
  const resolvedTitle = currentTaskTitle ?? currentTask?.title ?? null;
  const contextLabel = resolvedTitle ?? unlinkedLabel;
  const activeTasks = useMemo(
    () => tasks.filter((task) => task.status === "active"),
    [tasks],
  );
  const searchable = activeTasks.length > 5;
  const filteredTasks = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return activeTasks;
    return activeTasks.filter((task) => task.title.toLowerCase().includes(query));
  }, [activeTasks, search]);

  const invalidateRelated = async (extraSessionId?: string) => {
    await Promise.allSettled([
      queryClient.invalidateQueries({ queryKey: queryKeys.tasks }),
      queryClient.invalidateQueries({ queryKey: ["sessions"] }),
      queryClient.invalidateQueries({ queryKey: helmStateQueryKey }),
      queryClient.invalidateQueries({ queryKey: helmPinsQueryKey }),
      queryClient.invalidateQueries({ queryKey: ["dashboard"] }),
      queryClient.invalidateQueries({ queryKey: queryKeys.workMapRoot }),
      queryClient.invalidateQueries({ queryKey: queryKeys.chatMessages(sessionId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.sessionModel(sessionId) }),
      ...(extraSessionId
        ? [queryClient.invalidateQueries({ queryKey: queryKeys.chatMessages(extraSessionId) })]
        : []),
    ]);
  };

  const openSheet = () => {
    onBeforeOpen?.();
    setView("main");
    setSearch("");
    setError(null);
    setOpen(true);
  };

  const closeSheet = () => {
    if (pending !== null) return;
    setOpen(false);
    setView("main");
    setSearch("");
    setError(null);
  };

  const handleSetContext = async (taskId: string | null) => {
    if (pending !== null) return;
    setError(null);
    setPending("context");
    try {
      const result = await setSessionContext(sessionId, { taskId });
      await invalidateRelated();
      setOpen(false);
      setView("main");
      setSearch("");
      onContextChanged?.(result);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setPending(null);
    }
  };

  const handleFork = async (targetTaskId: string | null) => {
    if (pending !== null || busy) return;
    setError(null);
    setPending("fork");
    try {
      const newSessionId = await forkSession(sessionId, {
        targetTaskId,
        ...(pinForkInMultiview ? { pinInMultiview: true } : {}),
      });
      await invalidateRelated(newSessionId);
      setOpen(false);
      setView("main");
      setSearch("");
      onForked?.(newSessionId, targetTaskId);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setPending(null);
    }
  };

  const handleReset = async (mode: "compact" | "fresh") => {
    if (pending !== null || busy) return;
    setError(null);
    setPending(mode);
    try {
      const result = await resetSession(
        sessionId,
        mode === "fresh" ? { mode, carryForward } : { mode },
      );
      await invalidateRelated(result.mode === "fresh" ? result.sessionId : undefined);
      setOpen(false);
      setView("main");
      setSearch("");
      onReset?.(result);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setPending(null);
    }
  };

  const isDisabled = pending !== null;
  const resetDisabled = busy || isDisabled;

  const sheet = open ? (
    <Sheet
      title={view === "fork" ? "Fork into task" : "Context"}
      detail={contextLabel}
      closeLabel="Close context menu"
      onClose={closeSheet}
      bodyClassName="px-4 pt-3"
    >
      {error && (
        <Notice tone="danger" icon={<AlertTriangle size={14} aria-hidden="true" />} className="mb-3">
          {error}
        </Notice>
      )}

      {view === "fork" ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <Button
              size="sm"
              variant="ghost"
              icon={<ArrowLeft size={14} aria-hidden="true" />}
              disabled={isDisabled}
              onClick={() => {
                setView("main");
                setSearch("");
                setError(null);
              }}
            >
              Back
            </Button>
            {pending === "fork" && (
              <span role="status" className={cx("inline-flex items-center gap-1.5", DS.text.meta)}>
                <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                Forking…
              </span>
            )}
          </div>
          {searchable && (
            <TextInput
              inputSize="sm"
              placeholder="Filter tasks…"
              aria-label="Filter tasks"
              value={search}
              disabled={isDisabled}
              onChange={(event) => setSearch(event.target.value)}
            />
          )}
          <div className="max-h-64 overflow-y-auto">
            {currentTaskId && (
              <button
                type="button"
                className={DS.menu.item}
                disabled={resetDisabled}
                onClick={() => void handleFork(null)}
              >
                <Compass size={14} aria-hidden="true" className="shrink-0 text-text-faint" />
                <span className="min-w-0 flex-1 truncate">Overview</span>
              </button>
            )}
            {filteredTasks.length === 0 ? (
              <EmptyHint className="px-3 py-2">
                {activeTasks.length === 0 ? "No active tasks." : "No matching tasks."}
              </EmptyHint>
            ) : (
              filteredTasks.map((task) => (
                <button
                  key={task.id}
                  type="button"
                  className={DS.menu.item}
                  disabled={resetDisabled}
                  onClick={() => void handleFork(task.id)}
                >
                  <ClipboardList size={14} aria-hidden="true" className="shrink-0 text-text-faint" />
                  <span className="min-w-0 flex-1 truncate">{task.title}</span>
                </button>
              ))
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <Section label="Task">
            {searchable && (
              <TextInput
                inputSize="sm"
                placeholder="Filter tasks…"
                aria-label="Filter tasks"
                value={search}
                disabled={isDisabled}
                onChange={(event) => setSearch(event.target.value)}
                className="mb-2"
              />
            )}
            {currentTaskId && (
              <button
                type="button"
                className={cx(DS.menu.item, "text-text-secondary")}
                disabled={isDisabled}
                onClick={() => void handleSetContext(null)}
              >
                <Unlink size={14} aria-hidden="true" className="shrink-0 text-text-faint" />
                <span className="min-w-0 flex-1 truncate">Detach to Overview</span>
              </button>
            )}
            <div className="max-h-56 overflow-y-auto">
              {filteredTasks.length === 0 ? (
                <EmptyHint className="px-3 py-2">
                  {activeTasks.length === 0 ? "No active tasks." : "No matching tasks."}
                </EmptyHint>
              ) : (
                filteredTasks.map((task) => {
                  const selected = task.id === currentTaskId;
                  return (
                    <button
                      key={task.id}
                      type="button"
                      aria-current={selected ? "true" : undefined}
                      disabled={selected || isDisabled}
                      className={cx(DS.menu.item, selected && DS.row.selected)}
                      onClick={() => void handleSetContext(task.id)}
                    >
                      <ClipboardList size={14} aria-hidden="true" className="shrink-0 text-text-faint" />
                      <span className="min-w-0 flex-1 truncate">{task.title}</span>
                      {selected && <Check size={14} aria-hidden="true" className="shrink-0 text-text-secondary" />}
                    </button>
                  );
                })
              )}
            </div>
          </Section>

          <div className={DS.menu.divider} />

          <Section label="Branch">
            <button
              type="button"
              className={DS.menu.item}
              disabled={resetDisabled}
              title={busy ? "Wait for reply to finish" : "Fork into another task"}
              onClick={() => {
                setView("fork");
                setSearch("");
                setError(null);
              }}
            >
              <GitFork size={14} aria-hidden="true" className="shrink-0 text-text-faint" />
              <span className="min-w-0 flex-1 truncate">Fork into task…</span>
            </button>
          </Section>

          <div className={DS.menu.divider} />

          <Section
            label="Reset context"
            action={busy ? <span className={DS.text.meta}>Wait for reply to finish</span> : undefined}
          >
            <button
              type="button"
              className={DS.menu.item}
              disabled={resetDisabled}
              onClick={() => void handleReset("compact")}
            >
              {pending === "compact"
                ? <Loader2 size={14} className="shrink-0 animate-spin text-text-faint" aria-hidden="true" />
                : <Minimize2 size={14} aria-hidden="true" className="shrink-0 text-text-faint" />}
              <span className="min-w-0 flex-1 truncate">
                {pending === "compact" ? "Compacting…" : "Compact in place"}
              </span>
            </button>
            <button
              type="button"
              className={DS.menu.item}
              disabled={resetDisabled}
              onClick={() => void handleReset("fresh")}
            >
              {pending === "fresh"
                ? <Loader2 size={14} className="shrink-0 animate-spin text-text-faint" aria-hidden="true" />
                : <RotateCcw size={14} aria-hidden="true" className="shrink-0 text-text-faint" />}
              <span className="min-w-0 flex-1 truncate">
                {pending === "fresh" ? "Starting fresh…" : "Fresh window"}
              </span>
            </button>
            <label
              className={cx(
                "flex min-h-10 cursor-pointer items-center gap-2.5 rounded-md px-3 text-xs text-text-secondary md:min-h-8",
                resetDisabled && "cursor-not-allowed opacity-60",
              )}
            >
              <input
                type="checkbox"
                className={DS.control.checkbox}
                checked={carryForward}
                disabled={resetDisabled}
                onChange={(event) => setCarryForward(event.target.checked)}
              />
              <span>Carry forward summary</span>
            </label>
          </Section>
        </div>
      )}
    </Sheet>
  ) : null;

  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Context: ${contextLabel}`}
        title={`Context: ${contextLabel}`}
        data-context-lens={currentTaskId ? "task" : "unlinked"}
        data-no-swipe=""
        className={cx(
          "min-w-0 max-w-[11rem] gap-1 px-2 text-text-secondary md:h-6",
          compact && "max-w-[9rem] max-[22rem]:w-10 max-[22rem]:px-0 @max-[28rem]/helm-pane:w-7 @max-[28rem]/helm-pane:px-0",
        )}
        onClick={openSheet}
      >
        {currentTaskId
          ? <ClipboardList size={13} aria-hidden="true" className="shrink-0 text-text-faint" />
          : <Compass size={13} aria-hidden="true" className="shrink-0 text-text-faint" />}
        <span className={cx("min-w-0 truncate", compact && "max-[22rem]:hidden @max-[28rem]/helm-pane:hidden")}>
          {contextLabel}
        </span>
        <ChevronDown
          size={12}
          aria-hidden="true"
          className={cx("shrink-0 text-text-faint", compact && "max-[22rem]:hidden @max-[28rem]/helm-pane:hidden")}
        />
      </Button>
      {/* Portal escapes @container/chat-header and @container/helm-pane containing blocks. */}
      {sheet && (typeof document !== "undefined" && document.body ? createPortal(sheet, document.body) : sheet)}
    </>
  );
}
