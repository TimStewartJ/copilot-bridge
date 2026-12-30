import { useMemo, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronDown,
  ClipboardList,
  Compass,
  GitFork,
  Loader2,
  MessageSquarePlus,
  Minimize2,
  ShipWheel,
  Unlink,
} from "lucide-react";
import {
  forkSession,
  setSessionContext,
  type SetSessionContextResponse,
  type StartSessionResetResponse,
  type Task,
} from "../api";
import { queryKeys } from "../queryClient";
import { helmStateQueryKey } from "../helm/helm-api";
import { helmPinsQueryKey } from "../helm/helm-pins";
import { useSessionResetJobs } from "../hooks/useSessionResetJobs";
import { hasFinePointer } from "../lib/pointer";
import { DS, cx } from "../design/tokens";
import { Button, Notice, Section } from "../design/primitives";
import Sheet from "../design/Sheet";
import ContextTaskPicker from "./ContextTaskPicker";

export interface ContextLensControlProps {
  sessionId: string;
  currentTaskId: string | null;
  currentTaskTitle?: string | null;
  tasks: readonly Task[];
  busy?: boolean;
  /** Whether the chat has the Helm role. */
  helm?: boolean;
  /** Unlinked label: "Overview" inside Helm/Multiview, "No task" in standalone chats. */
  unlinkedLabel?: "Overview" | "No task";
  /** Pin newly forked chats into Multiview when triggered from Helm. */
  pinForkInMultiview?: boolean;
  /** Tighter trigger button for narrow multi-pane headers. */
  compact?: boolean;
  onBeforeOpen?: () => void;
  onContextChanged?: (result: SetSessionContextResponse) => void;
  onForked?: (sessionId: string, targetTaskId: string | null) => void;
  onResetStarted?: (accepted: StartSessionResetResponse) => void;
}

type PendingAction = null | "context" | "fork" | "compact" | "fresh";

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function refreshContextQueries(queryClient: QueryClient, sessionId: string, extraSessionId?: string) {
  await Promise.allSettled([
    queryClient.invalidateQueries({ queryKey: queryKeys.tasks }),
    queryClient.invalidateQueries({ queryKey: ["sessions"] }),
    queryClient.invalidateQueries({ queryKey: queryKeys.taskArchivedSessionsRoot }),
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
}

/** Shared context lens trigger and sheet for task switching, forking, and context resets. */
export default function ContextLensControl({
  sessionId,
  currentTaskId,
  currentTaskTitle,
  tasks,
  busy = false,
  helm = false,
  unlinkedLabel = "No task",
  pinForkInMultiview = false,
  compact = false,
  onBeforeOpen,
  onContextChanged,
  onForked,
  onResetStarted,
}: ContextLensControlProps) {
  const queryClient = useQueryClient();
  const { getActiveSessionJob, startReset } = useSessionResetJobs();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"main" | "fork">("main");
  const [pending, setPending] = useState<PendingAction>(null);
  const [error, setError] = useState<string | null>(null);
  const activeReset = getActiveSessionJob(sessionId);

  const currentTask = useMemo(
    () => (currentTaskId ? tasks.find((task) => task.id === currentTaskId) : undefined),
    [currentTaskId, tasks],
  );
  const resolvedTitle = currentTaskTitle ?? currentTask?.title ?? null;
  const contextLabel = resolvedTitle ?? (helm ? "Helm" : unlinkedLabel);
  const contextTitle = `Context: ${contextLabel}${helm && resolvedTitle ? ", Helm is on" : ""}`;

  const openSheet = () => {
    onBeforeOpen?.();
    setView("main");
    setError(null);
    setOpen(true);
  };

  const closeSheet = () => {
    if (pending !== null) return;
    setOpen(false);
    setView("main");
    setError(null);
  };

  const handleSetContext = async (taskId: string | null) => {
    if (pending !== null) return;
    setError(null);
    setPending("context");
    try {
      const result = await setSessionContext(sessionId, { taskId });
      await refreshContextQueries(queryClient, sessionId);
      setOpen(false);
      setView("main");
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
      await refreshContextQueries(queryClient, sessionId, newSessionId);
      setOpen(false);
      setView("main");
      onForked?.(newSessionId, targetTaskId);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setPending(null);
    }
  };

  const handleReset = async (mode: "compact" | "fresh") => {
    if (pending !== null || busy || activeReset !== null) return;
    setError(null);
    setPending(mode);
    try {
      const accepted = await startReset(
        sessionId,
        mode === "fresh" ? { mode, carryForward: true } : { mode },
      );
      setOpen(false);
      setView("main");
      onResetStarted?.(accepted);
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setPending(null);
    }
  };

  const isDisabled = pending !== null;
  const resetDisabled = busy || isDisabled || activeReset !== null;
  const compactRunning = pending === "compact" || activeReset?.mode === "compact";
  const freshRunning = pending === "fresh" || activeReset?.mode === "fresh";
  const resetStatusHint = activeReset
    ? (activeReset.mode === "compact" ? "Compacting in background" : "Summarizing in background")
    : busy
      ? "Wait for reply to finish"
      : undefined;
  const forking = view === "fork";
  const pickerDisabled = isDisabled || activeReset !== null || (forking && busy);
  const selectTarget = forking ? handleFork : handleSetContext;
  const OverviewIcon = forking ? Compass : Unlink;

  const sheet = open ? (
    <Sheet
      title={forking ? "Fork into task" : "Context"}
      detail={contextLabel}
      closeLabel="Close context menu"
      focusFirstInput={hasFinePointer()}
      onClose={closeSheet}
      bodyClassName="flex flex-col px-4 pt-3"
    >
      {error && (
        <Notice tone="danger" icon={<AlertTriangle size={14} aria-hidden="true" />} className="mb-3 shrink-0">
          {error}
        </Notice>
      )}

      {forking && (
        <div className="mb-2 flex shrink-0 items-center justify-between gap-2">
          <Button
            size="sm"
            variant="ghost"
            icon={<ArrowLeft size={14} aria-hidden="true" />}
            disabled={isDisabled}
            onClick={() => {
              setView("main");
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
      )}
      {pending === "context" && (
        <p role="status" className={cx("mb-2 flex shrink-0 items-center gap-1.5", DS.text.meta)}>
          <Loader2 size={13} className="animate-spin" aria-hidden="true" />
          Moving…
        </p>
      )}
      <ContextTaskPicker
        key={view}
        tasks={tasks}
        selectedTaskId={forking ? undefined : currentTaskId}
        disabled={pickerDisabled}
        autoSelectFirst={forking}
        autoFocus={forking}
        onSelect={(id) => void selectTarget(id)}
        overview={currentTaskId && (
          <button
            type="button"
            className={DS.menu.item}
            aria-busy={isDisabled}
            disabled={pickerDisabled}
            onClick={() => void selectTarget(null)}
          >
            <OverviewIcon size={14} aria-hidden="true" className="shrink-0 text-text-faint" />
            {forking ? "Overview" : "Detach to Overview"}
          </button>
        )}
      />
      {!forking && (
        <>
          <div className={DS.menu.divider} />

          <button
            type="button"
            className={DS.menu.item}
            disabled={resetDisabled}
            title={busy ? "Wait for reply to finish" : "Fork into another task"}
            onClick={() => {
              // Remount and focus the fork filter inside the tap so iOS shows the keyboard.
              flushSync(() => {
                setView("fork");
                setError(null);
              });
            }}
          >
            <GitFork size={14} aria-hidden="true" className="shrink-0 text-text-faint" />
            <span className="min-w-0 flex-1 truncate">Fork into task…</span>
          </button>

          <div className={DS.menu.divider} />

          <Section
            label="Reset context"
            action={resetStatusHint ? <span className={DS.text.meta}>{resetStatusHint}</span> : undefined}
          >
            <button
              type="button"
              className={DS.menu.item}
              aria-busy={compactRunning}
              disabled={resetDisabled}
              onClick={() => void handleReset("compact")}
            >
              {compactRunning
                ? <Loader2 size={14} className="shrink-0 animate-spin text-text-faint" aria-hidden="true" />
                : <Minimize2 size={14} aria-hidden="true" className="shrink-0 text-text-faint" />}
              <span className="min-w-0 flex-1 truncate">
                {compactRunning ? "Compacting…" : "Compact in place"}
              </span>
            </button>
            <button
              type="button"
              className={DS.menu.item}
              aria-busy={freshRunning}
              disabled={resetDisabled}
              onClick={() => void handleReset("fresh")}
            >
              {freshRunning
                ? <Loader2 size={14} className="shrink-0 animate-spin text-text-faint" aria-hidden="true" />
                : <MessageSquarePlus size={14} aria-hidden="true" className="shrink-0 text-text-faint" />}
              <span className="min-w-0 flex-1 truncate">
                {freshRunning ? "Summarizing…" : "New chat with summary"}
              </span>
            </button>
          </Section>
        </>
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
        aria-label={contextTitle}
        title={contextTitle}
        data-context-lens={currentTaskId ? "task" : "unlinked"}
        data-no-swipe=""
        className={cx(
          "min-w-0 max-w-[11rem] gap-1 px-2 text-text-secondary md:h-6",
          compact && "max-w-[9rem] max-[22rem]:w-10 max-[22rem]:px-0 @max-[28rem]/helm-pane:w-7 @max-[28rem]/helm-pane:px-0",
        )}
        onClick={openSheet}
      >
        {helm
          ? <ShipWheel size={13} aria-hidden="true" className="shrink-0 text-text-faint" />
          : currentTaskId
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
