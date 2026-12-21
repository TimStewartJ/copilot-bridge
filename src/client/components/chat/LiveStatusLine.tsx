import { StatusIcon } from "../../design/primitives";
import { DS, cx } from "../../design/tokens";

interface LiveStatusLineProps {
  /** One or two words for what the run is doing: "Sending", "Thinking". */
  label: string;
  /** What the agent says it is working on, when it has said. */
  detail?: string;
  /** Tabular elapsed duration for long non-streaming phases such as compaction. */
  elapsed?: string;
  /** Shows the working spinner beside the label when not already showing Autopilot. */
  working?: boolean;
  /** The longer explanation, shown on hover. */
  description?: string;
  /** On Autopilot: the label takes the agent colour and the Autopilot mark turns beside it. */
  autopilot?: boolean;
}

/** The run's state while it has nothing of its own to show yet, as text, not a badge. */
export default function LiveStatusLine({
  label,
  detail,
  elapsed,
  working = false,
  description,
  autopilot = false,
}: LiveStatusLineProps) {
  return (
    <div
      className="flex min-w-0 items-center gap-2 py-1 text-[13px]"
      title={description}
      data-live-status={label}
      data-autopilot={autopilot || undefined}
    >
      {autopilot ? <StatusIcon kind="autopilot" decorative /> : working ? <StatusIcon kind="working" decorative /> : null}
      <span role="status" className="flex min-w-0 items-center gap-2">
        <span className={autopilot ? "shrink-0 font-medium text-agent" : "shimmer-text shrink-0 font-medium"}>{label}</span>
        {detail && detail !== label && <span className="min-w-0 truncate text-text-muted">{detail}</span>}
      </span>
      {elapsed && <span className={cx(DS.text.meta, "shrink-0")} aria-hidden="true">{elapsed}</span>}
    </div>
  );
}
