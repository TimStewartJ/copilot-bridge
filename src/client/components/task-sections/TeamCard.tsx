import { useState } from "react";
import { ArrowUpRight, Ban, CircleCheck, CircleDashed, CirclePause, FileSearch, LoaderCircle, RotateCcw, Settings2, Square } from "lucide-react";
import type { Session } from "../../api";
import { Button, cx, DisclosureRow, DS, Section } from "../../design";
import { useStopTeam } from "../../hooks/queries/useTaskTeam";
import type { Brief, TeamView } from "../../../shared/team";

const STATES = {
  submitted: ["Needs review", FileSearch, DS.text.attention], blocked: ["Blocked", CirclePause, DS.tone.warning],
  returned: ["Returned", RotateCcw, DS.tone.warning], working: ["Working", LoaderCircle, DS.text.attention],
  open: ["Open", CircleDashed, DS.text.meta], accepted: ["Accepted", CircleCheck, DS.text.meta], dropped: ["Withdrawn", Ban, DS.text.meta],
} as const;
const ENDS: Record<string, string> = { complete: "Complete", gap: "Ended with gaps", stopped: "Stopped", interrupted: "Interrupted" };

export function coordinatorFor(team: TeamView | undefined, active: boolean) {
  return active && team?.coordinatorId && team.availableIds.includes(team.coordinatorId) ? team.coordinatorId : undefined;
}

const chatName = (sessions: Session[], id: string) => sessions.find(s => s.sessionId === id)?.summary?.trim() || id.slice(0, 8);

function BriefRow({ brief, sessions, onSelect }: { brief: Brief; sessions: Session[]; onSelect: (id: string) => void }) {
  const [expanded, setExpanded] = useState(false);
  const [label, Icon, tone] = STATES[brief.state];
  const owner = sessions.some(s => s.sessionId === brief.ownerId);
  return <DisclosureRow expanded={expanded} onToggle={setExpanded} icon={<Icon size={16} className={tone} aria-hidden />}
    meta={<span className={cx(tone, "text-xs")}>{label}</span>}
    label={<span className="block py-1.5">
      <span className={cx("block font-medium text-text-primary", expanded ? "whitespace-normal [overflow-wrap:anywhere]" : "truncate")}>{brief.title}</span>
      <span className="mt-0.5 block truncate text-xs text-text-muted">{owner ? chatName(sessions, brief.ownerId) : "Owner unavailable"}</span>
    </span>}>
    <div className={cx(DS.text.prose, "space-y-1.5 pb-2 [overflow-wrap:anywhere]")}>
      <div>Next: {brief.next}</div>
      {brief.question && <div>Question: {brief.question}</div>}
      {brief.note && <div>{brief.note}</div>}
      {brief.reportId && <div>Report: {brief.claim ?? "unavailable"}</div>}
      {owner && <Button variant="ghost" size="sm" onClick={() => onSelect(brief.ownerId)}>Open owner chat <ArrowUpRight size={13} /></Button>}
    </div>
  </DisclosureRow>;
}

function Summary({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return <div>
    <p className={cx(DS.text.prose, "whitespace-pre-wrap [overflow-wrap:anywhere]", !open && "line-clamp-3")}>{text}</p>
    {text.length > 180 && <Button size="sm" variant="ghost" className="-ml-2" aria-expanded={open}
      onClick={() => setOpen(!open)}>{open ? "Less" : "Full summary"}</Button>}
  </div>;
}

export function TeamCard({ taskId, team, sessions, onSelect, manage }: {
  taskId: string; team: TeamView; sessions: Session[]; onSelect: (id: string) => void; manage?: () => void;
}) {
  const stop = useStopTeam(taskId);
  const { run } = team;
  const briefs = team.briefs.filter(b => b.state !== "dropped");
  const accepted = briefs.filter(b => b.state === "accepted").length;
  const lead = sessions.find(s => s.sessionId === team.coordinatorId && !s.archived);
  const status = !run ? "Not started" : run.report ? ENDS[run.report.status] ?? "Ended"
    : run.waiting ? `Waiting for ${run.waiting === run.coordinatorId ? "the coordinator" : chatName(sessions, run.waiting)}` : "Running";
  return <Section surface id="team" label="Team"
    count={<span role="status">{status}{briefs.length ? ` · ${accepted}/${briefs.length} accepted` : ""}</span>}
    action={<div className="-mr-2 flex gap-1">
      {run && !run.report && <Button size="sm" icon={<Square size={13} />} disabled={stop.isPending} onClick={() => stop.mutate()}>Stop</Button>}
      {manage && <Button size="sm" variant="ghost" icon={<Settings2 size={15} />} onClick={manage}>Manage</Button>}
    </div>}>
    <div className="space-y-2">
      {lead ? <Button variant="ghost" size="sm" className="-ml-2" onClick={() => onSelect(lead.sessionId)}>Open coordinator <ArrowUpRight size={13} /></Button>
        : <p className={cx(DS.text.rowDetail, DS.tone.warning)}>Coordinator unavailable</p>}
      {stop.error && <p role="alert" className={DS.tone.danger}>{stop.error.message}</p>}
      {!!briefs.length && <div role="img" aria-label={`${accepted} of ${briefs.length} accepted`} className={DS.meter.track}>
        <div className={DS.meter.fill} style={{ width: `${(accepted / briefs.length) * 100}%` }} />
      </div>}
      {run?.done && <p className={cx(DS.text.rowDetail, "[overflow-wrap:anywhere]")}>Done when: {run.done}</p>}
      {run?.report && <Summary text={run.report.summary} />}
      {!run && !briefs.length && <p className={DS.text.prose}>Tell the coordinator to start the team.</p>}
      {!!briefs.length && <div className={cx(DS.surface.divided, "border-t border-surface-edge")}>
        {briefs.map(b => <BriefRow key={b.key} brief={b} sessions={sessions} onSelect={onSelect} />)}
      </div>}
    </div>
  </Section>;
}
