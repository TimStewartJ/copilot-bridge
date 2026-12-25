import { ChevronDown, RotateCw } from "lucide-react";
import type { ReactNode } from "react";
import type { ModelInfo, SessionModelState } from "../api";
import { formatSessionModelSummaryLabel } from "../lib/session-model";
import { playbookViewLabel } from "../lib/playbooks";
import { Button } from "../design/primitives";
import { DS, cx } from "../design/tokens";

/** What a chat is and runs on, as quiet words; it draws no bar, the header owns the line. */
export default function SessionModelSummary({
  title,
  state,
  models,
  loading,
  error,
  onRetry,
  onEdit,
  editDisabledReason,
  modelOnly = false,
}: {
  modelOnly?: boolean;
  /** The chat's name. Left out on a phone, where the bar above the chat already shows it. */
  title?: string;
  state?: SessionModelState;
  models?: readonly ModelInfo[] | null;
  loading: boolean;
  error?: string;
  /** Returns the request, so Retry can show its progress. */
  onRetry: () => Promise<unknown>;
  /** Opens the editor for this chat's model, effort and context; without it the label is plain. */
  onEdit?: () => void;
  /** Why editing is unavailable right now, such as a working session. Disables the label. */
  editDisabledReason?: string;
}) {
  const name = title
    ? <span className="hidden min-w-0 max-w-max flex-1 truncate font-medium text-text-secondary md:block" title={title}>{title}</span>
    : null;
  const retry = (
    <Button size="sm" variant="ghost" onClick={onRetry} title={error} icon={<RotateCw className="h-3 w-3" aria-hidden="true" />}>
      Retry
    </Button>
  );
  const line = (configuration: ReactNode) => (
    <>
      {name}
      {configuration}
    </>
  );

  if (error && !state) {
    return line(
      <span className="inline-flex min-w-0 items-center gap-2" role="status" aria-label="Session configuration unavailable">
        <span className="truncate text-text-faint">Session configuration unavailable</span>
        {retry}
      </span>,
    );
  }

  const label = state
    ? formatSessionModelSummaryLabel(state, models)
    : "Loading session configuration...";

  if (!state) {
    return line(
      <span className="block min-w-0 truncate text-text-faint" role="status" aria-live="polite" aria-label={`Session configuration: ${label}`}>
        {label}
      </span>,
    );
  }

  const playbookLabel = state ? playbookViewLabel(state.playbook) : undefined;
  const editTitle = editDisabledReason
    ?? (modelOnly ? "Change model, effort, and context for this chat" : playbookLabel
      ? `Change model, effort, context, and playbook (Playbook: ${playbookLabel})`
      : "Change model, effort, context, and playbook for this chat");

  return line(
    <span
      className="inline-flex min-w-0 items-center gap-2"
      role="group"
      aria-busy={loading}
      aria-label={`Session configuration: ${label}${error ? ". Last refresh failed." : ""}`}
    >
      {onEdit ? (
        <button
          type="button"
          onClick={onEdit}
          disabled={!!editDisabledReason}
          title={editTitle}
          aria-label={`Change model, effort, and context: ${label}`}
          className={cx(
            "-mx-1.5 inline-flex h-10 min-w-0 items-center gap-1 rounded-md px-1.5 text-left transition-colors md:h-6",
            "hover:bg-bg-hover/60 hover:text-text-primary disabled:cursor-default disabled:hover:bg-transparent disabled:hover:text-inherit",
            DS.focus,
          )}
        >
          <span className="min-w-0 truncate">{label}</span>
          <ChevronDown className="h-3 w-3 shrink-0 text-text-faint" aria-hidden="true" />
        </button>
      ) : (
        <span className="min-w-0 truncate" title={label}>{label}</span>
      )}
      {error && retry}
    </span>,
  );
}