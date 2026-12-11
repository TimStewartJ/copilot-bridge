import { type ReactNode } from "react";
import {
  Bot,
  CalendarClock,
  ChevronRight,
  Clock,
  ListPlus,
  MessageSquare,
  MessageSquarePlus,
  ShipWheel,
  Sparkles,
  Terminal,
  Timer,
  type LucideIcon,
} from "lucide-react";
import type { TriggerThen, TriggerView } from "../../api";
import { MetaLine, StatusIcon } from "../../design/primitives";
import { DS, cx, type DsStatusKind } from "../../design/tokens";
import { useNow } from "../../hooks/useNow";
import {
  checkCommandLabel,
  formatTriggerWhen,
  isTriggerLive,
  pluralize,
  TRIGGER_THEN_STEP,
  triggerCycleProgress,
  triggerForeignTimezone,
  triggerLabel,
  triggerStateLine,
  triggerStatusKind,
  triggerStatusLabel,
} from "../../lib/trigger-presentation";
import { timeAgo } from "../../time";

const THEN_ICON: Record<TriggerThen, LucideIcon> = {
  worker: Bot,
  message: MessageSquare,
  new_chat: MessageSquarePlus,
  new_task: ListPlus,
  helm: ShipWheel,
};

const NOW_REFRESH_MS = 30_000;

/** The glyph a trigger shows: its status, or a warning while a live trigger keeps failing. */
export function triggerGlyph(trigger: Pick<TriggerView, "status" | "lastError">): { kind: DsStatusKind; label: string } {
  if (trigger.lastError && (trigger.status === "active" || trigger.status === "running")) {
    return { kind: "warning", label: "Last run had a problem" };
  }
  return { kind: triggerStatusKind(trigger.status), label: triggerStatusLabel(trigger.status) };
}

/** "Fired 3 of 151" for a checked trigger, "214 runs" otherwise. */
export function triggerActivityLine(trigger: Pick<TriggerView, "check" | "runCount" | "fireCount" | "maxRuns">): string | null {
  if (trigger.check) return trigger.runCount > 0 ? `fired ${trigger.fireCount.toLocaleString()} of ${trigger.runCount.toLocaleString()}` : null;
  if (trigger.runCount === 0) return null;
  return trigger.maxRuns !== undefined
    ? `${trigger.runCount.toLocaleString()} of ${trigger.maxRuns.toLocaleString()} runs`
    : pluralize(trigger.runCount, "run");
}

function whenIcon(trigger: Pick<TriggerView, "when">): LucideIcon {
  if (trigger.when.kind === "every") return Timer;
  if (trigger.when.kind === "cron") return CalendarClock;
  return Clock;
}

function FlowStep({ icon: Icon, label, detail, title }: { icon: LucideIcon; label: string; detail?: string; title?: string }) {
  return (
    <li className={DS.flow.step} title={title}>
      <span className={DS.flow.icon}><Icon size={14} aria-hidden="true" /></span>
      <span className="min-w-0">
        <span className="block truncate">{label}</span>
        {detail && <span className={cx(DS.flow.detail, "block")}>{detail}</span>}
      </span>
    </li>
  );
}

/** What a trigger does, as steps: when it wakes, what it checks, who decides, what it does. */
export function TriggerFlow({ trigger }: { trigger: TriggerView }) {
  const steps: ReactNode[] = [
    <FlowStep
      key="when"
      icon={whenIcon(trigger)}
      label={formatTriggerWhen(trigger.when)}
      detail={triggerForeignTimezone(trigger.when)}
    />,
  ];
  if (trigger.check) {
    steps.push(
      <FlowStep
        key="check"
        icon={Terminal}
        label={trigger.check.fireOn === "exit_code" ? "Script decides" : "Checks for a change"}
        detail={checkCommandLabel(trigger.check.command)}
        title={trigger.check.command.join(" ")}
      />,
    );
  }
  if (trigger.decision) steps.push(<FlowStep key="decide" icon={Sparkles} label="AI decides" />);
  steps.push(<FlowStep key="then" icon={THEN_ICON[trigger.then]} label={TRIGGER_THEN_STEP[trigger.then]} />);

  return (
    <ol className={DS.flow.list} aria-label="What it does">
      {steps.flatMap((step, index) => index === 0 ? [step] : [
        <li key={`joint-${index}`} aria-hidden="true" className={DS.flow.joint}><ChevronRight size={14} /></li>,
        step,
      ])}
    </ol>
  );
}

/** Where the trigger stands now, with a bar filling toward the next run of an interval. */
export function TriggerPulse({ trigger, barOnly = false }: {
  trigger: TriggerView;
  /** Under its own row, which already says where it stands. */
  barOnly?: boolean;
}) {
  const live = trigger.status === "active" && Boolean(trigger.nextRunAt);
  const now = useNow(live, NOW_REFRESH_MS);
  const glyph = triggerGlyph(trigger);
  const progress = triggerCycleProgress(trigger, now);
  // Without a check the stats already show the last run.
  const last = trigger.check && trigger.lastRunAt && `Checked ${timeAgo(trigger.lastRunAt)}`;
  if (barOnly && progress === null) return null;

  return (
    <div className="space-y-2">
      {!barOnly && <div className="flex min-w-0 items-center gap-2">
        <StatusIcon kind={glyph.kind} label={glyph.label} />
        <span
          className={cx("min-w-0 truncate text-sm font-medium tabular-nums", trigger.status === "running" ? DS.motion.live : "text-text-primary")}
          title={trigger.nextRunAt ? new Date(trigger.nextRunAt).toLocaleString() : undefined}
        >
          {triggerStateLine(trigger, timeAgo)}
        </span>
        {last && <span className={cx(DS.text.meta, "ml-auto shrink-0")} title={new Date(trigger.lastRunAt!).toLocaleString()}>{last}</span>}
      </div>}
      {progress !== null && (
        <div
          className={DS.meter.track}
          role="progressbar"
          aria-label="Time to next run"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress * 100)}
        >
          <div className={DS.meter.fill} style={{ width: `${Math.round(progress * 100)}%` }} />
        </div>
      )}
    </div>
  );
}

/** One trigger on a line that opens it: status, name, schedule, next run, how often it fired. */
export function TriggerRow({
  trigger,
  onOpen,
  expanded,
  trailing,
}: {
  trigger: TriggerView;
  onOpen: () => void;
  /** Set when the row opens the trigger in place rather than in a dialog. */
  expanded?: boolean;
  trailing?: ReactNode;
}) {
  const live = isTriggerLive(trigger.status);
  const glyph = triggerGlyph(trigger);
  const next = trigger.status === "active" && !trigger.runNow ? trigger.nextRunAt : undefined;
  const now = useNow(!!next, NOW_REFRESH_MS);
  const state = next && Date.parse(next) <= now ? "Due now" : triggerStateLine(trigger, timeAgo);
  return (
    <div className="flex min-w-0 items-center gap-1">
      <button
        type="button"
        onClick={onOpen}
        aria-expanded={expanded}
        className={cx(DS.row.base, DS.row.touch, DS.row.interactive, "flex-1 gap-2.5 py-1.5")}
      >
        <StatusIcon kind={glyph.kind} label={glyph.label} />
        <span className="min-w-0 flex-1">
          <span className={cx("block", expanded ? "break-words" : "truncate", live ? "text-text-primary" : "text-text-secondary")}>{triggerLabel(trigger)}</span>
          <MetaLine items={[
            trigger.status === "active" && triggerStatusLabel(trigger.status),
            next ? <time dateTime={next} title={new Date(next).toLocaleString()}>{state}</time> : state,
            formatTriggerWhen(trigger.when),
            triggerForeignTimezone(trigger.when),
            triggerActivityLine(trigger),
          ]} />
        </span>
        <ChevronRight size={12} aria-hidden="true" className={cx(DS.row.chevron, expanded && DS.row.chevronOpen)} />
      </button>
      {trailing}
    </div>
  );
}
