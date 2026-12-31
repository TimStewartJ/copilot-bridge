import { AlertTriangle, ArrowRight, FileText, RotateCcw, X } from "lucide-react";
import type { SessionResetJobSummary } from "../api";
import { DS, cx } from "../design/tokens";
import { Button, Details, IconButton, Notice, StatusIcon } from "../design/primitives";

interface SessionResetBannerProps {
  job: SessionResetJobSummary;
  onOpenNewChat?: (sessionId: string, taskId?: string | null) => void;
  onRetry?: (job: SessionResetJobSummary) => void;
  onDismiss: (jobId: string) => void;
  className?: string;
}

/** Notice on the source chat once a reset moved or failed; the live status line shows progress. */
export function SessionResetBanner({
  job,
  onOpenNewChat,
  onRetry,
  onDismiss,
  className,
}: SessionResetBannerProps) {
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
