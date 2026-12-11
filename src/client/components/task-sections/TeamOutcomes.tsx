import { useEffect, useId, useState } from "react";
import { useLocation } from "react-router-dom";
import { ArrowUpRight, Ban, ChevronDown, CircleCheck, CircleDashed, CirclePause, FileSearch, RotateCcw, Settings2 } from "lucide-react";
import type { Session } from "../../api";
import { Button, cx, Details, DisclosureRow, DS, Section } from "../../design";
import { CoordinatorMark, teamCounts } from "./Coordinator";
import { teamChatLabel } from "./team-chat-label";
import type { TeamOutcome, TeamView } from "../../../shared/team-outcomes";
import { RunReport, runStateLabel, StopRunButton } from "./TeamRun";

type Props = { team: TeamView; sessions: Session[]; onSelect: (id: string) => void; manage?: () => void };
const icons = { submitted: FileSearch, revised: RotateCcw, blocked: CirclePause, open: CircleDashed, accepted: CircleCheck, withdrawn: Ban };

const labels: Record<TeamOutcome["state"], string> = {
  submitted: "Needs review", revised: "Brief changed", blocked: "Blocked",
  open: "Open", accepted: "Accepted", withdrawn: "Withdrawn",
};
const priority = Object.keys(labels);

function chatName(chat: Session | undefined, id: string) {
  return chat?.summary?.trim() || id.slice(0, 8);
}

function OutcomeRow({ item, sessions, onSelect, team }: Pick<Props, "sessions" | "onSelect" | "team"> & { item: TeamView["outcomes"][number] }) {
  const job = team.run?.mode === "project" ? team.run.items.find(i => i.key === item.key && i.revision === item.revision) : undefined;
  const chat = sessions.find(s => s.sessionId === item.ownerId);
  const run = team.run?.coordinatorId === team.coordinatorId ? team.run : undefined;
  const fullName = chatName(chat, item.ownerId);
  const name = teamChatLabel(run, chat) ?? fullName;
  const reviewer = item.state === "accepted" ? sessions.find(s => s.sessionId === item.reviewerId) : undefined;
  const missing = !chat;
  const hint = item.state === "blocked" ? item.blocker : "next" in item ? item.next : undefined;
  const tone = item.state === "submitted" ? DS.text.attention
    : item.state === "revised" || item.state === "blocked" ? DS.tone.warning : DS.text.meta;
  const Icon = icons[item.state];
  const [expanded, setExpanded] = useState(false);
  return <DisclosureRow expanded={expanded} onToggle={setExpanded}
    icon={<Icon size={16} className={tone} aria-hidden />} meta={<span className={cx(tone, "text-xs")}>{labels[item.state]}</span>}
    label={<span className="block py-1.5">
      <span className={cx("block font-medium text-text-primary", expanded ? "whitespace-normal [overflow-wrap:anywhere]" : "truncate")}>{item.title}</span>
      <span className="mt-0.5 block truncate text-xs text-text-muted" title={fullName}>{missing ? "Owner unavailable" : chat.archived ? `${name} · Archived` : name}</span>
      {job && chat?.needsUserInput && <span className={cx(DS.text.attention, "block")}>Needs answer</span>}
      {job?.state === "gap" && <span className={cx(DS.tone.warning, "block whitespace-normal [overflow-wrap:anywhere]")}>Run gap: {job.reason}</span>}
      {job?.state === "working" && !chat?.needsUserInput && <span className={cx(DS.text.attention, "block")}>Working</span>}
      {hint && !expanded && <span className={cx(DS.text.rowDetail, "block truncate")}>{hint}</span>}
    </span>}>
    <div className={cx(DS.text.prose, "space-y-1.5 pb-2 [overflow-wrap:anywhere]")}>
      {item.state === "blocked" && <><div>Blocked: {item.blocker}</div><div>Alternatives: {item.alternatives}</div></>}
      {"next" in item && <div>Next: {item.next}</div>}
      {item.state === "withdrawn" && <div>{item.reason}</div>}
      {"receipt" in item && <div>{item.evidence?.claim ?? "Report unavailable"}</div>}
      <div>Required: {item.kind} · {item.method}</div>
      {item.state === "accepted" && <div title={reviewer?.summary}>Accepted by {teamChatLabel(run, reviewer) ?? chatName(reviewer, item.reviewerId)}</div>}
      <Details label="Evidence details" detail={`Revision ${item.revision}`}>
        <div>Outcome: {item.key}</div>
        <div>Build: {item.build}</div>
        {"receipt" in item && <>
          <div>Source: {item.evidence?.ref}</div>
          <div className={DS.text.literal}>Report {item.receipt.reportId} · Check {item.receipt.evidenceIndex + 1}</div>
        </>}
        <div>Owner: {fullName}</div>
        {reviewer && <div>Reviewer: {reviewer.summary}</div>}
      </Details>
      {!missing && <Button variant="ghost" size="sm" onClick={() => onSelect(item.ownerId)}>Open owner chat <ArrowUpRight size={13} /></Button>}
      {chat?.runState === "busy" && " · Working"}{chat?.needsUserInput && " · Question pending"}
    </div>
  </DisclosureRow>;
}

const LIMIT = 5;

export function TeamOutcomes({ team, sessions, onSelect, manage }: Props) {
  const [all, setAll] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const location = useLocation();
  useEffect(() => {
    if (location.hash !== "#team-outcomes") return;
    const report = location.state?.showTeamDetails === true;
    if (report) setExpanded(true);
    document.getElementById("team-outcomes")?.scrollIntoView({ block: report ? "start" : "nearest" });
  }, [location.key, location.hash, location.state]);
  const { run, outcomes } = team;
  const lead = sessions.find(s => s.sessionId === team.coordinatorId && !s.archived && team.availableIds.includes(s.sessionId));
  const sorted = expanded ? [...outcomes].sort((a, b) => priority.indexOf(a.state) - priority.indexOf(b.state)) : [];
  const counts = teamCounts(team);
  const running = run && !run.report;
  const pending = outcomes.filter(o => o.state !== "withdrawn" && o.state !== "accepted");
  const needsAnswer = lead?.needsUserInput || sessions.some(s => s.needsUserInput && pending.some(o => o.ownerId === s.sessionId));
  const alerts = [
    needsAnswer && "Needs answer",
    counts.review > 0 && `${counts.review} to review`,
    counts.blocked > 0 && `${counts.blocked} blocked`,
    pending.some(o => o.state === "revised") && "Brief changed",
    pending.some(o => !sessions.some(s => s.sessionId === o.ownerId)) && "Owner unavailable",
    run?.report && run.report.status !== "complete" && runStateLabel(run),
  ].filter(Boolean).join(" · ");
  const progress = counts.total ? `${counts.accepted}/${counts.total} accepted` : "No assignments yet";
  const manageButton = manage && <Button size="sm" variant="ghost" icon={<Settings2 size={15} />} onClick={manage}>Manage</Button>;
  return <Section surface id="team-outcomes" label="Team outcomes"
    count={<span className="inline-block tabular-nums" role="status">{running ? runStateLabel(run) : progress}{run?.mode === "scripted" && " · Scripted"}</span>}
    action={<Button size="sm" className="-mr-2" variant="ghost" aria-expanded={expanded} aria-controls={detailsId}
      onClick={() => setExpanded(!expanded)}>
      {expanded ? "Hide details" : "Details"}<ChevronDown aria-hidden size={14} className={cx(expanded && "rotate-180")} />
    </Button>}>
    <div className="flex min-w-0 items-center justify-between gap-3">
      {lead ? <button type="button" aria-label={`Open coordinator: ${chatName(lead, lead.sessionId)}`} title={lead.summary}
        className={cx(DS.row.inline, DS.row.interactive, DS.row.touch, "min-w-0")} onClick={() => onSelect(lead.sessionId)}>
        <CoordinatorMark counts={counts} compact />
        <span className="font-medium text-accent">Open coordinator</span>
        <ArrowUpRight size={14} aria-hidden className="shrink-0 text-accent" />
      </button> : <span className={cx(DS.text.rowDetail, DS.tone.warning)}>Coordinator unavailable</span>}
      {running ? <StopRunButton run={run} /> : !lead && manageButton}
    </div>
    {alerts && <p role="status" className={cx("mt-1 text-xs font-medium", DS.tone.warning)}>{alerts}</p>}
    <div id={detailsId} hidden={!expanded}>
      {expanded && <div className="mt-2">
        {run && <RunReport key={run.id} run={run} shared={team} />}
        {!counts.total && !run && lead && <p className={DS.text.prose}>Tell the coordinator whether to plan or start work.</p>}
        {!!sorted.length && <div className={cx(DS.surface.divided, "border-t border-surface-edge")}>
          {(all ? sorted : sorted.slice(0, LIMIT)).map(item => <OutcomeRow key={item.key} item={item} team={team} sessions={sessions} onSelect={onSelect} />)}
        </div>}
        {sorted.length > LIMIT && <Button size="sm" variant="ghost" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${sorted.length}`}</Button>}
        {(lead || running) && manage && <div className="-ml-2 mt-1">{manageButton}</div>}
      </div>}
    </div>
  </Section>;
}
