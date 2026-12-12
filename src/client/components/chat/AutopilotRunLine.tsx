import { useState } from "react";
import { applyCustomAutopilot } from "../../api";
import { Button, StatusIcon } from "../../design/primitives";
import { DS } from "../../design/tokens";
import { PERSISTENT_MODE, type AutopilotMinimums, type CustomAutopilot, type CustomAutopilotProgress } from "../../../shared/send-mode.js";
import { formatMinimums, PERSISTENT_HINT } from "../../lib/autopilot-runs";

interface AutopilotRunLineProps {
  /** A question is open; Autopilot waits for its answer, so the run is not going on its own. */
  waitingForAnswer: boolean;
  mode?: CustomAutopilot;
  /** When the Custom Autopilot run started, so a time minimum can show when it is reached. */
  progress?: CustomAutopilotProgress;
  /** Both are needed to enable Persistent on this run. */
  sessionId?: string | null;
  runId?: string;
}

/** ", until 6:42 PM" for a time minimum whose start is known. */
function timeMinimumEnd(minimums: AutopilotMinimums, progress: CustomAutopilotProgress | undefined): string {
  const startedAt = progress ? Date.parse(progress.startedAt) : NaN;
  if (minimums.minMinutes === undefined || !Number.isFinite(startedAt)) return "";
  const end = new Date(startedAt + minimums.minMinutes * 60_000);
  return `, until ${end.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
}

/** Shown for a whole autopilot run, so it is clear the run will not stop to wait for the user. */
export default function AutopilotRunLine({ waitingForAnswer, mode, progress, sessionId, runId }: AutopilotRunLineProps) {
  const minimums = mode?.kind === "custom-autopilot" ? mode : undefined;
  const persistent = mode?.kind === "persistent";
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const apply = async () => {
    if (!sessionId || !runId || pending) return;
    setPending(true);
    setError(undefined);
    try {
      await applyCustomAutopilot(sessionId, runId, PERSISTENT_MODE);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not enable Persistent.");
    } finally {
      setPending(false);
    }
  };
  return (
    <div className={`${DS.layout.readingColumn} pb-1`}>
      <div
        className="flex min-w-0 items-center gap-2 px-1 text-xs"
        role="status"
        data-autopilot-run={waitingForAnswer ? "waiting" : "working"}
      >
        {waitingForAnswer
          ? <StatusIcon kind="needs-input" decorative />
          : <StatusIcon kind="autopilot" decorative />}
        <span className="shrink-0 font-medium text-agent">{persistent ? "Persistent" : minimums ? "Custom Autopilot" : "Autopilot"}</span>
        <span className="min-w-0 flex-1 truncate text-text-secondary">
          {waitingForAnswer
            ? "waiting for your answer before it continues"
            : minimums
              ? `Minimum ${formatMinimums(minimums)}${timeMinimumEnd(minimums, progress)}`
              : persistent ? "Checks the result before finishing" : "Working until done"}
        </span>
        {sessionId && runId && !persistent && <Button size="sm" variant="ghost" className="shrink-0"
          disabled={pending} title={`Switch at the next step. ${PERSISTENT_HINT}`}
          onClick={apply}>{pending ? "Switching…" : "Use Persistent"}</Button>}
      </div>
      {error && !persistent && <p role="alert" className={DS.tone.danger}>{error}</p>}
    </div>
  );
}
