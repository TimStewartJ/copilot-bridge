import type { CompletionReport } from "../shared/completion-report.js";
import type { OutcomeBrief, OutcomeProgress, OutcomeSubmission, TeamConfig, TeamOutcome, TeamView } from "../shared/team-outcomes.js";
import type { CompletionReportStore } from "./completion-report-store.js";
import type { DatabaseSync } from "./db.js";
import { runImmediateTransaction } from "./db-transaction.js";

type Identity = Pick<OutcomeBrief, "taskId" | "key" | "revision">;
export type TeamChange =
  | ({ action: "assign"; next: string } & OutcomeBrief)
  | (Identity & (
    | { action: "progress"; next: string }
    | { action: "block"; next: string; blocker: string; alternatives: string }
    | { action: "accept"; reportId: string }
    | { action: "withdraw"; reason: string }
  ));

type OutcomeRow = Pick<OutcomeBrief, keyof OutcomeBrief> & { progressJson: string };
function hydrate({ progressJson, ...brief }: OutcomeRow): TeamOutcome {
  return { ...brief, ...JSON.parse(progressJson) as OutcomeProgress };
}

export class TeamConflict extends Error {}

function text(value: string) {
  if (!value.trim()) throw new TeamConflict("A required field was blank. Supply a value.");
  return value.trim();
}

function checkProof(brief: OutcomeBrief, report: CompletionReport, index: number) {
  const evidence = report.evidence[index];
  if (report.taskId !== brief.taskId || report.sessionId !== brief.ownerId || report.status !== "verified"
    || evidence?.kind !== brief.kind || evidence.result !== "pass" || !evidence.ref?.trim()) {
    throw new TeamConflict(`Proof requires a verified owner report with a passing, referenced ${brief.kind} check.`);
  }
}

export function createTeamOutcomeStore(db: DatabaseSync, reports: CompletionReportStore) {
  const selectConfig = db.prepare("SELECT coordinatorId, version FROM task_teams WHERE taskId=?");
  const selectAvailable = db.prepare(`SELECT l.sessionId FROM task_sessions l
    LEFT JOIN bridge_session_state s ON s.sessionId=l.sessionId
    WHERE l.taskId=? AND COALESCE(s.archived,0)=0 AND s.hiddenReason IS NULL`);
  const selectCurrent = db.prepare(`SELECT o.* FROM team_outcomes o
    WHERE o.taskId=? AND NOT EXISTS (SELECT 1 FROM team_outcomes n
      WHERE n.taskId=o.taskId AND n.key=o.key AND n.revision>o.revision) ORDER BY o.key`);
  const selectOne = db.prepare("SELECT * FROM team_outcomes WHERE taskId=? AND key=? ORDER BY revision DESC LIMIT 1");
  const selectTeams = db.prepare(`SELECT l.taskId FROM task_sessions l JOIN task_teams t ON t.taskId=l.taskId
    JOIN tasks a ON a.id=l.taskId WHERE l.sessionId=? AND t.coordinatorId IS NOT NULL AND a.status='active'`);

  function config(taskId: string): TeamConfig {
    return selectConfig.get(taskId) as TeamConfig | undefined ?? { version: 0, coordinatorId: null };
  }

  function available(taskId: string) {
    return selectAvailable.all(taskId).map(row => String(row.sessionId));
  }

  function assertActive(taskId: string) {
    if (!db.prepare("SELECT 1 FROM tasks WHERE id=? AND status='active'").get(taskId)) {
      throw new TeamConflict("Select an active task.");
    }
  }

  function configure(taskId: string, coordinatorId: string | null, version: number) {
    runImmediateTransaction(db, () => {
      assertActive(taskId);
      const current = config(taskId);
      if (version !== current.version) throw new TeamConflict("Coordinator changed. Reload and try again.");
      if (coordinatorId !== null && !available(taskId).includes(coordinatorId)) {
        throw new TeamConflict("Choose an active chat linked to this task.");
      }
      if (current.coordinatorId === coordinatorId) return;
      db.prepare(`INSERT INTO task_teams(taskId, coordinatorId, version) VALUES(?,?,?)
        ON CONFLICT(taskId) DO UPDATE SET coordinatorId=excluded.coordinatorId, version=excluded.version`)
        .run(taskId, coordinatorId, version + 1);
    });
  }

  function current(taskId: string) {
    return (selectCurrent.all(taskId) as OutcomeRow[]).map(hydrate);
  }

  function view(taskId: string): TeamView {
    const team = config(taskId);
    const outcomes = team.coordinatorId ? current(taskId).map(item => {
      if (!("receipt" in item)) return item;
      const { reportId, evidenceIndex } = item.receipt;
      return { ...item, evidence: reports.get(reportId)?.evidence[evidenceIndex] };
    }) : [];
    return { ...team, outcomes, availableIds: available(taskId) };
  }

  function context(sessionId: string) {
    return selectTeams.all(sessionId).flatMap(row => {
      const taskId = String(row.taskId);
      const { coordinatorId } = config(taskId);
      const coordinating = sessionId === coordinatorId;
      const items = current(taskId).filter(o => o.state !== "withdrawn" && (coordinating || o.ownerId === sessionId));
      if (!coordinating && !items.length) return [];
      const ids = available(taskId);
      if (!ids.includes(sessionId)) return [];
      const open = items.filter(o => o.state !== "accepted");
      const role = coordinating ? "coordinator" as const : "owner" as const;
      return [{ taskId, role, coordinatorAvailable: ids.includes(coordinatorId!),
        accepted: items.length - open.length,
        open: open.map(({ key, revision, state, ownerId }) => ({ key, revision, state, ownerAvailable: ids.includes(ownerId) })),
      }];
    });
  }

  function actor(taskId: string, sessionId: string) {
    assertActive(taskId);
    const { coordinatorId } = config(taskId);
    const ids = available(taskId);
    if (!coordinatorId || !ids.includes(coordinatorId)) throw new TeamConflict("Choose a coordinator in the task panel first.");
    if (!ids.includes(sessionId)) throw new TeamConflict("This chat is not active on that task.");
    return { coordinatorId, ids };
  }

  function atRevision({ taskId, key, revision }: Identity) {
    const row = selectOne.get(taskId, key) as OutcomeRow | undefined;
    if ((row?.revision ?? 0) !== revision) throw new TeamConflict("Revision mismatch. Read task_outcomes again.");
    return row && hydrate(row);
  }

  function requireOwner(o: TeamOutcome, sessionId: string) {
    if (o.ownerId !== sessionId) throw new TeamConflict("Only the assigned owner can report this outcome.");
    if (!("next" in o)) throw new TeamConflict("This revision is closed to new submissions. Read task_outcomes.");
  }

  function insert(brief: OutcomeBrief, progress: OutcomeProgress) {
    db.prepare(`INSERT INTO team_outcomes(taskId,key,revision,ownerId,title,build,method,kind,progressJson)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(brief.taskId, brief.key, brief.revision, brief.ownerId,
      text(brief.title), text(brief.build), text(brief.method), brief.kind, JSON.stringify(progress));
  }

  function update(o: TeamOutcome, progress: OutcomeProgress) {
    db.prepare("UPDATE team_outcomes SET progressJson=? WHERE taskId=? AND key=? AND revision=?")
      .run(JSON.stringify(progress), o.taskId, o.key, o.revision);
  }

  function change(sessionId: string, args: TeamChange) {
    const { taskId, key, revision } = args;
    return runImmediateTransaction(db, () => {
      const { coordinatorId, ids } = actor(taskId, sessionId);
      const o = atRevision(args);
      if (args.action !== "progress" && args.action !== "block" && coordinatorId !== sessionId) {
        throw new TeamConflict("Only the current coordinator can manage and review outcomes.");
      }
      if (args.action === "assign") {
        if (!/^[a-z][a-z0-9-]{0,39}$/.test(key)) throw new TeamConflict("Use a short lowercase key starting with a letter.");
        if (!ids.includes(args.ownerId)) throw new TeamConflict("Choose an active owner linked to this task.");
        insert({ ...args, revision: revision + 1 }, { state: o ? "revised" : "open", next: text(args.next) });
      } else if (!o) {
        throw new TeamConflict("No such outcome. Read task_outcomes.");
      } else if (args.action === "withdraw") {
        insert({ ...o, revision: revision + 1 }, { state: "withdrawn", reason: text(args.reason) });
      } else if (args.action === "accept") {
        if (!("receipt" in o) || o.receipt.reportId !== args.reportId || !ids.includes(o.ownerId)) {
          throw new TeamConflict("No matching submission from a current owner. Read task_outcomes.");
        }
        const report = reports.get(args.reportId);
        if (!report) throw new TeamConflict("Missing report. Request new proof.");
        checkProof(o, report, o.receipt.evidenceIndex);
        if (o.state === "submitted") update(o, { state: "accepted", receipt: o.receipt, reviewerId: sessionId });
      } else {
        requireOwner(o, sessionId);
        update(o, args.action === "progress" ? { state: "open", next: text(args.next) }
          : { state: "blocked", blocker: text(args.blocker), alternatives: text(args.alternatives), next: text(args.next) });
      }
      return hydrate(selectOne.get(taskId, key) as OutcomeRow);
    });
  }

  // Only a newly recorded report can be bound: an old pass cannot be relabeled after revision.
  function submit<T extends { report: CompletionReport }>(sessionId: string, proof: OutcomeSubmission, record: () => T) {
    return runImmediateTransaction(db, () => {
      actor(proof.taskId, sessionId);
      const o = atRevision(proof);
      if (!o) throw new TeamConflict("No such outcome. Read task_outcomes.");
      requireOwner(o, sessionId);
      if (!proof.performed || proof.build !== o.build || proof.method !== o.method) {
        throw new TeamConflict("Run the required method on the specified build before submitting.");
      }
      const result = record();
      checkProof(o, result.report, proof.evidenceIndex);
      update(o, { state: "submitted", receipt: { reportId: result.report.id, evidenceIndex: proof.evidenceIndex } });
      return result;
    });
  }

  function find(taskId: string, key: string) {
    const row = selectOne.get(taskId, key) as OutcomeRow | undefined;
    return row && hydrate(row);
  }
  // Called inside the run edit so the new proof target and its dispatch commit together.
  function reopen(o: TeamOutcome, ownerId: string, next: string): TeamOutcome {
    if (!db.isTransaction || o.state === "accepted" || o.state === "withdrawn") throw new TeamConflict("Cannot reopen this brief.");
    atRevision(o);
    insert({ ...o, ownerId, revision: o.revision + 1 }, { state: "revised", next: text(next) });
    return find(o.taskId, o.key)!;
  }
  return { config, available, find, view, context, configure, change, submit, reopen };
}

export type TeamOutcomeStore = ReturnType<typeof createTeamOutcomeStore>;
