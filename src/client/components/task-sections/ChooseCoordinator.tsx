import { useState } from "react";
import { Compass, MessageSquare, Plus } from "lucide-react";
import { createTaskSession, type Session } from "../../api";
import type { TeamView } from "../../../shared/team";
import { Button, cx, DS } from "../../design";
import Dialog from "../../design/Dialog";
import { useConfigureTeam } from "../../hooks/queries/useTaskTeam";

export function ChooseCoordinator({ taskId, team, sessions, preferred, onClose, onSelect }: {
  taskId: string; team: TeamView; sessions: Session[]; preferred?: string;
  onClose: () => void; onSelect: (id: string) => void;
}) {
  const save = useConfigureTeam(taskId);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState<string>();
  const choices = sessions.filter(s => !s.archived && team.availableIds.includes(s.sessionId))
    .sort((a, b) => Number(b.sessionId === preferred) - Number(a.sessionId === preferred));

  async function choose(choice: string | null | undefined) {
    setPending(true);
    setError("");
    try {
      // A failed role write must not create a second chat on retry.
      const id = choice === undefined ? created ?? await createTaskSession(taskId, { compare: false, waitForCreation: true }) : choice;
      if (choice === undefined) setCreated(id ?? undefined);
      await save.mutateAsync(id);
      onClose();
      if (id) onSelect(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Setup failed. Try again.");
    } finally {
      setPending(false);
    }
  }

  return <Dialog title="Choose a coordinator" description="This chat assigns briefs and reviews proof." pending={pending} onClose={onClose}>
    <div className="space-y-3">
      <Button className="w-full" icon={<Plus size={16} />} disabled={pending} onClick={() => void choose(undefined)}>Create coordinator</Button>
      {!!choices.length && <div className={cx(DS.surface.divided, "max-h-[38dvh] overflow-auto px-1.5")}>
        {choices.map(s => <button key={s.sessionId} type="button" disabled={pending} onClick={() => void choose(s.sessionId)}
          title={s.summary} className={cx(DS.row.base, DS.row.interactive, DS.row.touch, "py-2")}>
          {s.sessionId === team.coordinatorId ? <Compass size={17} aria-hidden className="shrink-0 text-accent" />
            : <MessageSquare size={15} aria-hidden className="shrink-0 text-text-muted" />}
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{s.summary || "Untitled chat"}</span>
          {s.sessionId === team.coordinatorId && <span className={DS.text.meta}>Current</span>}
        </button>)}
      </div>}
      {error && <p role="alert" className={DS.tone.danger}>{error}</p>}
      {team.coordinatorId && <Button size="sm" variant="ghost" disabled={pending} onClick={() => void choose(null)}>Turn off team</Button>}
    </div>
  </Dialog>;
}
