import { TEAM_ROLE_GUIDANCE, type Brief, type BriefState } from "../shared/team.js";
import type { CompletionReportStore } from "./completion-report-store.js";
import type { DatabaseSync } from "./db.js";

export class TeamConflict extends Error {}

type Row = { key: string; ownerId: string; title: string; build: string; progressJson: string };
type Legacy = { state: string; next?: string; reason?: string; blocker?: string; receipt?: { reportId: string } };
const LEGACY: Record<string, BriefState> = { blocked: "blocked", submitted: "submitted", accepted: "accepted", withdrawn: "dropped" };
const LATEST = "SELECT * FROM team_outcomes o WHERE taskId=? AND revision=(SELECT MAX(revision) FROM team_outcomes WHERE taskId=o.taskId AND key=o.key)";

// Rows of the revisioned design carry a build; their open briefs wait for the coordinator.
function hydrate({ key, ownerId, title, build, progressJson }: Row): Brief {
  const p = JSON.parse(progressJson) as Brief & Legacy;
  if (!build) return { ...p, key, ownerId, title };
  return { key, ownerId, title, state: LEGACY[p.state] ?? "returned", next: p.next ?? p.reason ?? "", question: p.blocker,
    reportId: p.receipt?.reportId };
}

export function createTeamStore(db: DatabaseSync, reports: CompletionReportStore) {
  const all = db.prepare(`${LATEST} ORDER BY key`);
  const one = db.prepare(`${LATEST} AND key=?`);
  const linked = db.prepare(`SELECT l.sessionId FROM task_sessions l LEFT JOIN bridge_session_state s ON s.sessionId=l.sessionId
    WHERE l.taskId=? AND COALESCE(s.archived,0)=0 AND s.hiddenReason IS NULL`);
  const lead = db.prepare("SELECT coordinatorId FROM task_teams WHERE taskId=?");

  const coordinator = (taskId: string) => (lead.get(taskId) as { coordinatorId: string | null } | undefined)?.coordinatorId ?? null;
  const available = (taskId: string) => linked.all(taskId).map(row => String(row.sessionId));
  const list = (taskId: string) => (all.all(taskId) as Row[]).map(hydrate);
  const get = (taskId: string, key: string) => {
    const row = one.get(taskId, key) as Row | undefined;
    return row && hydrate(row);
  };

  function save(taskId: string, { key, ownerId, title, claim: _claim, ...progress }: Brief) {
    const json = JSON.stringify(progress);
    const updated = db.prepare(`UPDATE team_outcomes SET ownerId=?, title=?, build='', progressJson=? WHERE taskId=? AND key=?
      AND revision=(SELECT MAX(revision) FROM team_outcomes WHERE taskId=? AND key=?)`).run(ownerId, title, json, taskId, key, taskId, key);
    if (!updated.changes) {
      db.prepare(`INSERT INTO team_outcomes(taskId,key,revision,ownerId,title,build,method,kind,progressJson)
        VALUES(?,?,1,?,?,'','','',?)`).run(taskId, key, ownerId, title, json);
    }
  }

  function setCoordinator(taskId: string, coordinatorId: string | null) {
    if (!db.prepare("SELECT 1 FROM tasks WHERE id=? AND status='active'").get(taskId)) throw new TeamConflict("Select an active task.");
    if (coordinatorId !== null && !available(taskId).includes(coordinatorId)) {
      throw new TeamConflict("Choose an active chat linked to this task.");
    }
    db.prepare(`INSERT INTO task_teams(taskId, coordinatorId, version) VALUES(?,?,1)
      ON CONFLICT(taskId) DO UPDATE SET coordinatorId=excluded.coordinatorId, version=version+1`).run(taskId, coordinatorId);
  }

  function view(taskId: string) {
    const briefs = list(taskId).map(b => b.reportId ? { ...b, claim: reports.get(b.reportId)?.summary } : b);
    return { coordinatorId: coordinator(taskId), availableIds: available(taskId), briefs };
  }

  /** The role line for this chat's task state, if it coordinates or owns open briefs. */
  function context(sessionId: string, taskId: string) {
    const lead = coordinator(taskId);
    const coordinating = lead === sessionId;
    const briefs = list(taskId).filter(b => b.state !== "dropped" && (coordinating || (b.ownerId === sessionId && b.state !== "accepted")));
    if (!lead || (!coordinating && !briefs.length)) return;
    const shown = briefs.map(({ key, state, ownerId }) => ({ key, state, ...(coordinating ? { ownerId } : {}) }));
    return `Team briefs: ${JSON.stringify(shown)}. ${TEAM_ROLE_GUIDANCE[coordinating ? "coordinator" : "owner"]}`;
  }

  /** Whether this chat is an independent checker, which sees no task notes or history. */
  const checker = (sessionId: string, taskId: string) => list(taskId).some(b => b.verifies && b.ownerId === sessionId);

  return { coordinator, available, list, get, save, setCoordinator, view, context, checker };
}

export type TeamStore = ReturnType<typeof createTeamStore>;
