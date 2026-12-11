import { useState } from "react";
import { ArrowUpRight, Compass, Info } from "lucide-react";
import type { Task } from "../../api";
import { Button, cx, DS, IconButton } from "../../design";
import Dialog from "../../design/Dialog";
import { RunReport, RunStatus } from "./TeamRun";
import { TEAM_ROLE_GUIDANCE, type TeamView } from "../../../shared/team-outcomes";

export function coordinatorFor(team: TeamView | undefined, active: boolean) {
  return active && team?.coordinatorId && team.availableIds.includes(team.coordinatorId) ? team.coordinatorId : undefined;
}

export function teamCounts(team: TeamView) {
  const passive = team.outcomes.filter(o => o.state !== "withdrawn");
  const open = passive.length ? passive : team.run?.items ?? [];
  return {
    total: open.length,
    accepted: open.filter(o => o.state === "accepted").length,
    review: open.filter(o => o.state === "submitted").length,
    blocked: open.filter(o => o.state === "blocked").length,
  };
}

type Counts = ReturnType<typeof teamCounts>;

export function CoordinatorMark({ counts, compact }: { counts?: Counts; compact?: boolean }) {
  return <span aria-hidden="true" className={cx("relative grid shrink-0 place-items-center text-accent", compact ? "size-7" : "size-10")}>
    <Compass size={compact ? (counts?.total ? 17 : 23) : (counts?.total ? 23 : 32)} strokeWidth={1.7} />
    {!!counts?.total && <svg viewBox="0 0 40 40" className="absolute inset-0 size-full -rotate-90" fill="none" strokeWidth={3}>
      <circle cx="20" cy="20" r="18" className="stroke-surface-edge" />
      {counts.accepted > 0 && <circle cx="20" cy="20" r="18" pathLength={counts.total}
        stroke="currentColor" strokeLinecap="round" strokeDasharray={`${counts.accepted} ${counts.total}`} />}
    </svg>}
  </span>;
}

export function TeamProgress({ counts }: { counts: Counts }) {
  return <span className="flex flex-wrap gap-x-3 text-xs tabular-nums text-text-muted">
    <span>{counts.total ? `${counts.accepted} of ${counts.total} accepted` : "No assignments yet"}</span>
    {!!counts.review && <span className={DS.text.attention}>{counts.review} to review</span>}
    {!!counts.blocked && <span className={DS.tone.warning}>{counts.blocked} blocked</span>}
  </span>;
}

export function CoordinatorBar({ task, team, onTeam }: { task: Task; team: TeamView; onTeam: () => void }) {
  const [explain, setExplain] = useState(false);
  const [viewRun, setViewRun] = useState(false);
  const counts = teamCounts(team);
  return <section aria-label="Task coordinator" className="shrink-0 border-b border-surface-edge bg-surface-pane px-3 py-2">
    <div className="mx-auto flex max-w-4xl items-center gap-2">
      <button type="button" onClick={onTeam} aria-label={`Open team for ${task.title}`} title={task.title}
        className={cx(DS.row.base, DS.row.interactive, "flex-1")}>
        <CoordinatorMark counts={counts} />
        <span className="min-w-0 flex-1 space-y-1">
          <span className="flex items-baseline gap-2">
            <span className="font-semibold text-text-primary">Coordinator</span>
            <span className="truncate text-text-secondary">{task.title}</span>
          </span>
          {counts.total > 0 && <TeamProgress counts={counts} />}
          <span className="block text-xs text-text-muted">{team.run && !team.run.report ? "Stop prevents new work, not in-flight calls." : "Metered · No time or spending cap"}</span>
        </span>
        <span className={cx(DS.text.attention, "flex items-center gap-1")}>Team <ArrowUpRight size={14} aria-hidden /></span>
      </button>
      <IconButton label="Coordinator role and prompt" onClick={() => setExplain(true)}><Info size={16} /></IconButton>
    </div>
    {team.run && <div className="mx-auto max-w-4xl border-t border-surface-edge pt-1">
      <RunStatus run={team.run} onOpen={() => setViewRun(true)} />
      {viewRun && <Dialog title="Team run" description={task.title} onClose={() => setViewRun(false)} pending={false}>
        <RunReport key={team.run.id} run={team.run} />
      </Dialog>}
    </div>}
    {explain && <Dialog title="Coordinator role" description={task.title} pending={false} onClose={() => setExplain(false)}>
      <div className="space-y-3">
        <p className={DS.text.prose}>Ask for a plan or tell the team to start.</p>
        <p className={DS.text.prose}>No worker, time, turn or spending cap.</p>
        <p className={DS.text.prose}>Stop prevents new work. Running calls can finish and incur charges.</p>
        <p className={DS.text.prose}>Changed task context arrives on the next turn, not mid-run.</p>
        <div className={DS.text.sectionLabel}>Guidance sent with the outcome summary</div>
        <blockquote className={cx(DS.rail, DS.text.prose)}>{TEAM_ROLE_GUIDANCE.coordinator}</blockquote>
        <Button onClick={() => setExplain(false)}>Done</Button>
      </div>
    </Dialog>}
  </section>;
}

export function CoordinatorWelcome({ team, onTeam }: { team: TeamView; onTeam: () => void }) {
  const run = team.run;
  if (run) return <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-5 text-center">
    <CoordinatorMark counts={teamCounts(team)} />
    <p className={cx(DS.text.prose, "max-w-md overflow-auto [overflow-wrap:anywhere]")}>{run.report?.summary ?? run.goal}</p>
    <Button size="sm" onClick={onTeam}>{run.report ? "View report" : "View run"}</Button>
  </div>;
  return <div className="flex flex-1 flex-col items-center justify-center gap-2 px-5 text-center">
    <CoordinatorMark />
    <h3 className={DS.text.sectionTitle}>What should the team deliver?</h3>
    <p className={cx(DS.text.prose, "max-w-sm text-balance")}>Give a goal and limits. Say whether to plan or start.</p>
  </div>;
}
