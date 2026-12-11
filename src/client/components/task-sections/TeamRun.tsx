import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, CircleCheck, CircleDashed, CirclePause, RotateCcw, Square, TriangleAlert } from "lucide-react";
import { olderTeamRun, stopTeamRun } from "../../api";
import { Button, cx, Details, DisclosureRow, DS, StatRow } from "../../design";
import { queryKeys } from "../../queryClient";
import { isCorrection, teamUsage, type RunItem, type TeamRun } from "../../../shared/team-run";
import type { TeamView } from "../../../shared/team-outcomes";

const phases = { plan: "Planning", work: "Workers running", review: "Checking proof", recovery: "Correcting gaps" };
const ends = { complete: "Complete", stopped: "Stopped", attention: "Needs attention", expired: "Time limit", interrupted: "Interrupted" };
const states = { open: "Planned", working: "Working", submitted: "In review", accepted: "Accepted", retry: "Correction", gap: "Gap", blocked: "Blocked" };
const asTime = (at: number) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function useStop(run: TeamRun) {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: (key?: string) => stopTeamRun(run.taskId, run.id, key),
    onSettled: () => cache.invalidateQueries({ queryKey: queryKeys.taskTeam(run.taskId) }),
  });
}

export function runStateLabel(run: TeamRun) {
  return run.report ? ends[run.report.status] : run.waiting ? "Waiting for a chat" : phases[run.phase];
}

function RunUsage({ run }: { run: TeamRun }) {
  const used = teamUsage(run);
  const reviews = run.attempts.filter(a => a.role === "review").length;
  const count = (n: number, label: string, cap?: number) => `${n}${cap ? `/${cap}` : ""} ${label}${n === 1 ? "" : "s"}`;
  return <span className={cx(DS.text.rowDetail, "block tabular-nums")}>
    {count(used.turns, "turn", run.turns)} · {count(used.workers, "worker start", run.workers)}
    {!run.report && run.expiresAt ? ` · until ${asTime(run.expiresAt)}` : reviews > 0 && ` · ${count(reviews, "review")}`}
  </span>;
}

function duration(ms: number) {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** The run's result at a glance: accepted share, open problems, time and workers. */
function RunFigures({ run }: { run: TeamRun }) {
  const count = (state: RunItem["state"]) => run.items.filter(i => i.state === state).length;
  const accepted = count("accepted"), blocked = count("blocked"), gaps = count("gap"), total = run.items.length;
  const workers = new Set(run.attempts.flatMap(a => a.role === "worker" ? [a.ownerId ?? a.key] : [])).size;
  return <div className="space-y-2">
    {total > 0 && <div role="img" aria-label={`${accepted} of ${total} accepted`} className={DS.meter.track}>
      <div className={DS.meter.fill} style={{ width: `${(accepted / total) * 100}%` }} />
    </div>}
    <StatRow stats={[
      { label: "Accepted", value: `${accepted}/${total}` },
      ...(blocked ? [{ label: "Blocked", value: blocked }] : []),
      ...(gaps ? [{ label: "Gaps", value: gaps }] : []),
      { label: "Time", value: duration((run.report?.at ?? Date.now()) - run.startedAt) },
      { label: "Workers", value: workers || run.participants?.length || 0 },
    ]} />
  </div>;
}

export function RunSummary({ text, className }: { text: string; className?: string }) {
  const [open, setOpen] = useState(false);
  return <div className={className}>
    <p className={cx(DS.text.prose, "whitespace-pre-wrap [overflow-wrap:anywhere]", !open && "line-clamp-3")}>{text}</p>
    {text.length > 180 && <Button size="sm" variant="ghost" className="-ml-2" aria-expanded={open}
      onClick={() => setOpen(!open)}>{open ? "Less" : "Full summary"}</Button>}
  </div>;
}

export function StopRunButton({ run }: { run: TeamRun }) {
  const stop = useStop(run);
  return <div>
    <Button size="sm" onClick={() => stop.mutate(undefined)} disabled={stop.isPending} icon={<Square size={13} />}
      title="Stop new work. In-flight calls may still finish.">Stop</Button>
    {stop.error && <p role="alert" className={DS.tone.danger}>{stop.error.message}</p>}
  </div>;
}

export function RunStatus({ run, onOpen, inPanel }: { run: TeamRun; onOpen?: () => void; inPanel?: boolean }) {
  const label = runStateLabel(run);
  const glyph = !run.report ? <CircleDashed className="text-accent" /> : run.report.status === "complete" ? <CircleCheck /> : <TriangleAlert className={DS.tone.warning} />;
  const status = <>
    <span aria-hidden className="shrink-0 [&>svg]:size-4">{glyph}</span>
    <span className="min-w-0 space-y-0.5">
      <span className="block text-sm font-medium">{label}{run.mode === "scripted" ? " · Scripted" : run.mode === "model" ? " · Source only" : ""}</span>
      {onOpen && <RunUsage run={run} />}
    </span>
  </>;
  return <div className="space-y-1">
    <div className="flex items-center justify-between gap-2" role="status">
      {onOpen ? <button type="button" onClick={onOpen} title="Open team run" className={cx(DS.row.base, DS.row.interactive, "flex-1")}>
        {status}<ArrowUpRight size={16} aria-hidden className="shrink-0" />
      </button> : <div className="flex items-center gap-2">{status}</div>}
      {!inPanel && !run.report && <StopRunButton run={run} />}
    </div>
    {!onOpen && !run.report && <p className={DS.text.rowDetail}>Stop prevents new work. In-flight calls may still finish.</p>}
  </div>;
}

function Report({ run, shared, inPanel }: { run: TeamRun; shared?: TeamView; inPanel: boolean }) {
  const project = run.mode === "project";
  const name = (key: string) => project ? key : `Worker ${key.slice(1)}`;
  const stop = useStop(run);
  const lines = run.material.split(/\r?\n/);
  return <div className="space-y-3 [overflow-wrap:anywhere]">
    <RunStatus run={run} inPanel={inPanel} />
    <RunFigures run={run} />
    <RunSummary text={run.report?.summary ?? run.goal} />
    {run.items.map(i => {
      const Icon = i.state === "accepted" ? CircleCheck : i.state === "blocked" ? CirclePause : i.state === "gap" ? TriangleAlert : i.state === "retry" ? RotateCcw : CircleDashed;
      if (project && shared?.outcomes.some(o => o.key === i.key && o.revision === i.revision
        && (!run.report || o.state === i.state || i.state === "gap"))) return null;
      const worker = name(i.key);
      const tone = i.state === "blocked" || i.state === "gap" ? DS.tone.warning : DS.text.rowDetail;
      return <DisclosureRow key={i.key} icon={<Icon size={15} aria-hidden className={tone} />} meta={<span className={tone}>{states[i.state]}</span>}
        label={<span className="block whitespace-normal py-1 font-medium text-text-primary">{i.title}</span>}>
        <div className={cx(DS.text.prose, "space-y-1")}>
          <div>{worker} · {i.check}</div>
          {i.proof && <>
            <div className="whitespace-pre-wrap text-text-primary">{i.proof.answer}</div>
            {i.proof.lines.map(n => <p key={n}>L{n} · {lines[n - 1]}</p>)}
          </>}
          {i.receipt && <><div>{i.receipt.claim}</div><div>{i.build} · {i.receipt.ref}</div></>}
          {i.reason && <div>{i.reason}</div>}
          {!run.report && i.state !== "accepted" && i.state !== "gap" && <Button size="sm" variant="ghost" disabled={stop.isPending}
            onClick={() => stop.mutate(i.key)}>Withdraw brief</Button>}
        </div>
      </DisclosureRow>;
    })}
    {stop.error && <p role="alert" className={DS.tone.danger}>{stop.error.message}</p>}
    <Details label="Actions and limits">
      <div className={cx(DS.text.prose, "space-y-1")}>
        {inPanel && <RunUsage run={run} />}
        <p>{run.goal}</p><p>{run.scope}</p>
        <p>{run.model || "Coordinator model"} · {run.cost === "free" ? "No charges" : "No spending cap"}</p>
        <p>{run.minutes ? `${run.minutes} min` : "No worker, time or pass limit"}</p>
        {run.attempts.map(a => <div key={a.id}>{a.key ? name(a.key) : a.id === "request" ? "Coordinator request" : a.role === "plan" ? "Lead plan" : "Lead review"}
          {a.note && ` · ${isCorrection(a) ? "Correction: " : ""}${a.note}`} · {a.status}
          {!!a.nextPass?.newChats && ` · Requested ${a.nextPass.newChats} more`}
          {!!a.released?.length && ` · Released ${a.released.length}`}</div>)}
        {!project && <Details label="Source snapshot">
          <p className={DS.text.literal}>SHA-256: {run.build}</p>
          <p className="whitespace-pre-wrap">{run.material}</p>
        </Details>}
      </div>
    </Details>
  </div>;
}

export function RunReport({ run, shared }: { run: TeamRun; shared?: TeamView }) {
  const previous = useMutation({ mutationFn: (id: string) => olderTeamRun(run.taskId, id) });
  const shown = previous.data ?? run;
  return <section aria-label="Team run" className="border-t border-surface-edge py-3">
    {previous.data && <Button variant="ghost" size="sm" onClick={() => previous.reset()}>Back to latest report</Button>}
    <Report key={shown.id} run={shown} shared={previous.data ? undefined : shared} inPanel={!!shared} />
    {shown.report && shown.previousId && <Button size="sm" variant="ghost" disabled={previous.isPending}
      onClick={() => previous.mutate(shown.previousId!)}>Previous report</Button>}
    {previous.error && <p role="alert">{previous.error.message}</p>}
  </section>;
}
