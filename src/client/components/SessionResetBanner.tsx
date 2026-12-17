import { useEffect, useState } from "react";
import { AlertTriangle, ArrowRight, FileText, RotateCcw, X } from "lucide-react";
import { isSessionResetJobTerminal, type SessionResetJobSummary } from "../api";
import { DS, cx } from "../design/tokens";
import { Button, Details, IconButton, Notice, StatusIcon } from "../design/primitives";

function formatElapsedSeconds(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1_000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

function useElapsedLabel(startedAt?: string, active = false): string | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || !startedAt) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active, startedAt]);
  if (!active || !startedAt) return null;
  const startedMs = Date.parse(startedAt);
  if (!Number.isFinite(startedMs)) return null;
  return formatElapsedSeconds(Math.max(0, now - startedMs));
}

interface SessionResetBannerProps {
  job: SessionResetJobSummary;
  onOpenNewChat?: (sessionId: string, taskId?: string | null) => void;
  onRetry?: (job: SessionResetJobSummary) => void;
  onDismiss: (jobId: string) => void;
  className?: string;
}

/** Inline status strip for active, moved, or failed context resets on the source chat. */
export function SessionResetBanner({
  job,
  onOpenNewChat,
  onRetry,
  onDismiss,
  className,
}: SessionResetBannerProps) {
  const active = !isSessionResetJobTerminal(job.status);
  const elapsed = useElapsedLabel(job.startedAt ?? job.createdAt, active);

  if (active) {
    const label = job.mode === "compact" ? "Compacting context" : "Summarizing for new chat";
    return (
      <div
        role="status"
        aria-live="polite"
        data-session-reset-banner="active"
        data-reset-mode={job.mode}
        className={cx(DS.surface.group, "flex flex-wrap items-center justify-between gap-2 px-3 py-2", className)}
      >
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <StatusIcon kind="working" decorative />
          <span className={cx("font-medium text-text-primary", DS.motion.live)}>{label}</span>
          {elapsed && <span className={cx(DS.text.meta, "shrink-0")}>{elapsed}</span>}
        </div>
        <span className={DS.text.meta}>Runs in background; switch chats anytime.</span>
      </div>
    );
  }

  if (job.status === "failed") {
    const title = job.mode === "compact" ? "Compaction failed" : "Summary handoff failed";
    return (
      <div data-session-reset-banner="failed" className={className}>
        <Notice
          tone="danger"
          role="alert"
          icon={<AlertTriangle size={14} aria-hidden="true" />}
          title={title}
          action={
            <div className="flex items-center gap-1">
              {onRetry && (
                <Button size="sm" variant="secondary" icon={<RotateCcw size={12} aria-hidden="true" />} onClick={() => onRetry(job)}>
                  Retry
                </Button>
              )}
              <IconButton label="Dismiss notice" onClick={() => onDismiss(job.id)}>
                <X size={13} aria-hidden="true" />
              </IconButton>
            </div>
          }
        >
          {job.error ?? "Try again."}
        </Notice>
      </div>
    );
  }

  if (job.mode === "fresh" && job.sessionId) {
    const targetId = job.sessionId;
    return (
      <div data-session-reset-banner="moved" className={className}>
        <Notice
          tone="info"
          title="Moved to a new chat"
          action={
            <div className="flex items-center gap-1">
              {onOpenNewChat && (
                <Button size="sm" variant="secondary" icon={<ArrowRight size={12} aria-hidden="true" />} onClick={() => onOpenNewChat(targetId, job.taskId)}>
                  Open new chat
                </Button>
              )}
              <IconButton label="Dismiss notice" onClick={() => onDismiss(job.id)}>
                <X size={13} aria-hidden="true" />
              </IconButton>
            </div>
          }
        >
          {job.triggersRemainOnPrevious ? "Triggers stayed on this chat." : "Summary carried forward."}
        </Notice>
      </div>
    );
  }

  return null;
}

interface HandoffSummaryCardProps {
  summary: string;
  className?: string;
}

/** Shown on a fresh successor chat until the first prompt delivers the carry-forward summary. */
export function HandoffSummaryCard({ summary, className }: HandoffSummaryCardProps) {
  return (
    <div
      data-handoff-summary-card="true"
      className={cx(DS.surface.group, "space-y-2 px-3.5 py-3 text-left", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-xs font-medium text-text-primary">
          <FileText size={14} aria-hidden="true" className="shrink-0 text-text-faint" />
          <span>Summary from previous chat</span>
        </div>
        <span className={DS.text.meta}>Sent with your first message.</span>
      </div>
      <Details label="View summary">
        <div className="max-h-64 overflow-y-auto whitespace-pre-wrap text-xs leading-relaxed text-text-secondary">
          {summary}
        </div>
      </Details>
    </div>
  );
}
