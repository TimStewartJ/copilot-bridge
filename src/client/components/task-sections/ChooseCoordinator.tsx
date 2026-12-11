import { useEffect, useRef, useState } from "react";
import { ArrowRight, Compass, MessageSquare, Plus } from "lucide-react";
import { createTaskSession, type Session } from "../../api";
import type { TeamView } from "../../../shared/team-outcomes";
import { Button, cx, DS } from "../../design";
import Dialog from "../../design/Dialog";
import { useConfigureTeam } from "../../hooks/queries/useTaskTeam";

export function ChooseCoordinator({ taskId, team, sessions, preferred, onClose, onSelect }: {
  taskId: string; team: TeamView; sessions: Session[]; preferred?: string;
  onClose: () => void; onSelect: (id: string) => void;
}) {
  const save = useConfigureTeam(taskId);
  const [created, setCreated] = useState<string>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const choices = sessions.filter(s => !s.archived && team.availableIds.includes(s.sessionId));
  if (preferred) choices.sort((a, b) => Number(b.sessionId === preferred) - Number(a.sessionId === preferred));

  async function choose(choice: string | null | undefined) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError("");
    try {
      let id = choice;
      if (id === undefined) {
        // A failed role write must not create a second chat on retry.
        id = created ?? await createTaskSession(taskId, { compare: false, waitForCreation: true });
        if (!mounted.current) return;
        setCreated(id);
      }
      if (team.coordinatorId !== id) await save.mutateAsync({ coordinatorId: id, version: team.version });
      if (!mounted.current) return;
      onClose();
      if (id) onSelect(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Setup failed. Check linked chats before retrying.");
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return <Dialog title="Choose a coordinator" description="This chat will assign outcomes and review evidence." pending={pending} onClose={onClose}>
    <div className="space-y-3">
      <Button className="w-full" icon={<Plus size={16} />} disabled={pending} onClick={() => void choose(undefined)}>
        {created ? "Use newly created chat" : "Create coordinator"}
      </Button>
      {!!choices.length && <div>
        <h3 className={DS.text.sectionLabel}>Or use a linked chat</h3>
        <div className={cx(DS.surface.divided, "max-h-[38dvh] overflow-auto px-1.5")}>
          {choices.map(s => {
            const current = s.sessionId === team.coordinatorId;
            const duplicate = choices.some(other => other !== s && other.summary === s.summary);
            const mark = current ? "Current" : s.needsUserInput ? "Needs answer" : s.runState === "busy" ? "Working" : "";
            return <div key={s.sessionId}>
              <button type="button" disabled={pending} onClick={() => void choose(s.sessionId)} title={s.summary}
                className={cx(DS.row.base, DS.row.interactive, DS.row.touch, "py-2")}>
                {current || s.sessionId === preferred ? <Compass size={17} aria-hidden className="shrink-0 text-accent" /> : <MessageSquare size={15} aria-hidden className="shrink-0 text-text-muted" />}
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{s.summary || "Untitled chat"}{duplicate && ` (${s.sessionId.slice(0, 8)})`}</span>
                {mark && <span className={DS.text.meta}>{mark}</span>}
                <ArrowRight size={15} aria-hidden className={DS.row.chevron} />
              </button>
            </div>;
          })}
        </div>
      </div>}
      {error && <p role="alert" className={DS.tone.danger}>{error}</p>}
      <p role="status" className={DS.text.rowDetail}>{pending ? "Updating team…"
        : "Choosing opens the chat. Nothing is sent."}</p>
      {team.coordinatorId && <div className="flex items-center justify-between gap-2 border-t border-surface-edge pt-2">
        <span className={DS.text.meta}>Outcomes stay saved.</span>
        <Button size="sm" variant="ghost" disabled={pending} onClick={() => void choose(null)}>Turn off team</Button>
      </div>}
    </div>
  </Dialog>;
}
