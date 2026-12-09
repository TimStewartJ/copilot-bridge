import { Zap } from "lucide-react";
import type { TriggerView } from "../../api";
import { timeAgo } from "../../time";
import TaskPanelSummaryDisclosure from "../TaskPanelSummaryDisclosure";
import type { TaskPanelSummaryChip } from "../TaskPanelSummaryRow";
import { TriggerRow } from "../triggers/TriggerParts";
import { formatTriggerWhen, triggerForeignTimezone, triggerLabel, triggerStateLine } from "../../lib/trigger-presentation";

export interface TriggerSectionProps {
  /** The task's triggers, as the server sorts them: live ones first, by next run. */
  triggers: TriggerView[];
  taskId: string;
  onOpen: (trigger: TriggerView) => void;
}

function triggerSummary(trigger: TriggerView): string {
  const zone = triggerForeignTimezone(trigger.when);
  const when = formatTriggerWhen(trigger.when);
  return `${zone ? `${when} ${zone}` : when} · ${triggerStateLine(trigger, timeAgo).toLowerCase()}`;
}

/** The task's triggers on one summary line that opens to a row per trigger. */
export default function TriggerSection({ triggers, taskId, onOpen }: TriggerSectionProps) {
  if (triggers.length === 0) return null;
  const primary = triggers[0]!;
  const active = triggers.filter((trigger) => trigger.status === "active" || trigger.status === "running").length;
  const paused = triggers.filter((trigger) => trigger.status === "paused").length;
  const stopped = triggers.length - active - paused;
  const chips: TaskPanelSummaryChip[] = [
    active > 0 ? { label: `${active} active` } : null,
    paused > 0 ? { label: `${paused} paused` } : null,
    stopped > 0 ? { label: `${stopped} stopped` } : null,
  ].filter((chip): chip is TaskPanelSummaryChip => chip !== null);

  return (
    <TaskPanelSummaryDisclosure
      label="Triggers"
      icon={<Zap size={14} className={active > 0 ? "text-text-secondary" : "text-text-faint"} />}
      title={triggers.length === 1 ? triggerLabel(primary) : `${triggers.length} triggers`}
      subtitle={triggers.length === 1 ? triggerSummary(primary) : `${triggerLabel(primary)} · ${triggerSummary(primary)}`}
      chips={chips}
      itemCount={triggers.length}
      taskId={taskId}
      disclosureId="triggers"
      onOpenSingle={() => onOpen(primary)}
    >
      {triggers.map((trigger) => (
        <TriggerRow key={trigger.id} trigger={trigger} onOpen={() => onOpen(trigger)} />
      ))}
    </TaskPanelSummaryDisclosure>
  );
}
