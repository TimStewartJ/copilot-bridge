import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { reviewUnattendedRun, type UnattendedRun } from "../api";
import { Button, DisclosureRow, EmptyHint, Notice } from "../design/primitives";
import { DS, cx } from "../design/tokens";
import { haptic } from "../lib/haptics";
import { UNATTENDED_RUNS_KEY, useDismissUnattendedRun, useUnattendedRunsQuery } from "../hooks/queries/useUnattendedRuns";
import { timeAgo } from "../time";

const VISIBLE_ROWS = 5;

function metaLine(run: UnattendedRun): string {
  // Both origins are triggers now: "defer" for chat triggers, "schedule" for task triggers.
  return [`${run.turnCount} turn${run.turnCount === 1 ? "" : "s"}`, run.origins.length > 0 ? "trigger" : "", timeAgo(run.lastAt)]
    .filter(Boolean).join(" · ");
}

interface Props {
  onSelectSession: (id: string, taskId?: string) => void;
}

export default function HomeUnattendedRuns(props: Props) {
  return <DisclosureRow label="Review automated work" className={cx(DS.surface.group, "px-3 py-1")}>
    <AutomatedChats {...props} />
  </DisclosureRow>;
}

function AutomatedChats({ onSelectSession }: Props) {
  const client = useQueryClient();
  const query = useUnattendedRunsQuery();
  const runs = query.data ?? [];
  const dismiss = useDismissUnattendedRun();
  const [expanded, setExpanded] = useState(false);
  const [reviewing, setReviewing] = useState<string>();
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  if (query.isError) return <Notice tone="warning" title="Automated work unavailable">
    <Button variant="ghost" size="sm" onClick={() => void query.refetch()}>Retry</Button>
  </Notice>;
  if (query.isPending) return <EmptyHint>Loading…</EmptyHint>;
  if (!runs.length) return <EmptyHint>No chats to review.</EmptyHint>;

  const setError = (sessionId: string, message?: string) => setErrors(current => {
    const { [sessionId]: _removed, ...rest } = current;
    return message ? { ...rest, [sessionId]: message } : rest;
  });
  async function review(run: UnattendedRun) {
    setReviewing(run.sessionId);
    setError(run.sessionId);
    try {
      await reviewUnattendedRun(run.sessionId);
      void client.invalidateQueries({ queryKey: UNATTENDED_RUNS_KEY });
      onSelectSession(run.sessionId, run.taskId);
    } catch (error) {
      haptic("error");
      setError(run.sessionId, error instanceof Error ? error.message : String(error));
    } finally {
      setReviewing(undefined);
    }
  }
  function remove(run: UnattendedRun) {
    setError(run.sessionId);
    dismiss.mutate(run.sessionId, {
      onError: error => { haptic("error"); setError(run.sessionId, error instanceof Error ? error.message : String(error)); },
    });
  }

  const hidden = runs.length - VISIBLE_ROWS;
  const shown = expanded || hidden <= 0 ? runs : runs.slice(0, VISIBLE_ROWS);
  return <>
    {shown.map(run => {
      const title = run.title || run.taskTitle || "Chat", error = errors[run.sessionId];
      return <div key={run.sessionId} className="min-w-0 border-t border-border py-3 first:border-t-0">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
          <button type="button" className={cx(DS.focus, "min-w-0 flex-1 basis-48 rounded-sm text-left")} onClick={() => onSelectSession(run.sessionId, run.taskId)}>
            <span className="block truncate font-semibold text-text-primary">{title}</span>
            {run.taskTitle && run.taskTitle !== title && <span className={cx(DS.text.prose, "block truncate")}>{run.taskTitle}</span>}
            <span className={cx(DS.text.meta, "mt-0.5 block truncate")}>{metaLine(run)}</span>
          </button>
          <div className="flex shrink-0 gap-2">
            <Button size="sm" disabled={reviewing === run.sessionId} onClick={() => void review(run)}>Review</Button>
            <Button size="sm" variant="ghost" onClick={() => remove(run)}>Dismiss</Button>
          </div>
        </div>
        {error && <p role="alert" className={cx("mt-2 text-xs", DS.tone.danger)}>{error}</p>}
      </div>;
    })}
    {hidden > 0 && <Button variant="ghost" size="sm" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      {expanded ? "Show fewer" : "Show all"}</Button>}
  </>;
}
