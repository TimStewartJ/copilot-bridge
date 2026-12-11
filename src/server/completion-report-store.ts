import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "./db.js";
import {
  isCompletionStatus,
  type CompletionEvidence,
  type CompletionReport,
} from "../shared/completion-report.js";

export const MAX_COMPLETION_REPORT_LIST_LIMIT = 20;

function parseList<T>(json: unknown): T[] {
  if (typeof json !== "string") return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed as T[] : [];
  } catch {
    return [];
  }
}

type OpenReviewRow = {
  id: string;
  sessionId: string;
  createdAt: string;
  evidenceJson: string;
  openReviewIndexesJson: string;
};

type CompletionReportRow = {
  id: string;
  sessionId: string;
  taskId: string | null;
  playbook: string | null;
  playbookLabel: string | null;
  status: string;
  summary: string;
  evidenceJson: string;
  unverifiedJson: string;
  notesJson: string;
  createdAt: string;
};

function hydrate(row: CompletionReportRow): CompletionReport {
  return {
    id: String(row.id),
    sessionId: String(row.sessionId),
    ...(row.taskId ? { taskId: String(row.taskId) } : {}),
    ...(row.playbook ? { playbook: String(row.playbook) } : {}),
    ...(row.playbookLabel ? { playbookLabel: String(row.playbookLabel) } : {}),
    status: isCompletionStatus(row.status) ? row.status : "partial",
    summary: String(row.summary),
    evidence: parseList<CompletionEvidence>(row.evidenceJson),
    unverified: parseList<string>(row.unverifiedJson),
    notes: parseList<string>(row.notesJson),
    createdAt: String(row.createdAt),
  };
}

/** The evidence reports `verify_complete` recorded, per chat and per task. */
export function createCompletionReportStore(db: DatabaseSync) {
  function add(report: Omit<CompletionReport, "id" | "createdAt" | "notes"> & { createdAt?: string; notes?: string[] }): CompletionReport {
    const id = randomUUID();
    const createdAt = report.createdAt ?? new Date().toISOString();
    const open = report.evidence.flatMap((item, index) => item.reviewDecision === undefined ? [] : [index]);
    db.prepare(`
      INSERT INTO completion_reports
        (id, sessionId, taskId, playbook, playbookLabel, status, summary, evidenceJson, unverifiedJson, notesJson, createdAt, openReviewIndexesJson)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, report.sessionId, report.taskId ?? null, report.playbook ?? null, report.playbookLabel ?? null,
      report.status, report.summary, JSON.stringify(report.evidence), JSON.stringify(report.unverified), JSON.stringify(report.notes ?? []), createdAt,
      open.length ? JSON.stringify(open) : null,
    );
    return hydrate(db.prepare("SELECT * FROM completion_reports WHERE id = ?").get(id) as CompletionReportRow);
  }

  function clampLimit(limit: number | undefined): number {
    return Math.max(1, Math.min(limit ?? MAX_COMPLETION_REPORT_LIST_LIMIT, MAX_COMPLETION_REPORT_LIST_LIMIT));
  }

  /** Newest first. */
  function listForSession(sessionId: string, limit?: number): CompletionReport[] {
    return (db.prepare(`
      SELECT * FROM completion_reports WHERE sessionId = ? ORDER BY createdAt DESC, rowid DESC LIMIT ?
    `).all(sessionId, clampLimit(limit)) as CompletionReportRow[]).map(hydrate);
  }

  /** Newest first. */
  function listForTask(taskId: string, limit?: number): CompletionReport[] {
    return (db.prepare(`
      SELECT * FROM completion_reports WHERE taskId = ? ORDER BY createdAt DESC, rowid DESC LIMIT ?
    `).all(taskId, clampLimit(limit)) as CompletionReportRow[]).map(hydrate);
  }

  function listOpenReviewFindings() {
    const rows = db.prepare(`
      SELECT id, sessionId, createdAt, evidenceJson, openReviewIndexesJson FROM completion_reports
      WHERE openReviewIndexesJson IS NOT NULL ORDER BY createdAt DESC, rowid DESC
    `).all() as OpenReviewRow[];
    return rows.flatMap((row) => {
      const evidence: CompletionEvidence[] = JSON.parse(row.evidenceJson);
      const indexes: number[] = JSON.parse(row.openReviewIndexesJson);
      return indexes.map((evidenceIndex) => {
        const item = evidence[evidenceIndex];
        if (item?.reviewDecision === undefined) throw new Error(`Invalid review index on report ${row.id}`);
        return { ...item, sessionId: row.sessionId, createdAt: row.createdAt, reportId: row.id, evidenceIndex };
      });
    });
  }

  // Remove only this index, even if another client handled a sibling since the page loaded.
  function acknowledgeReviewFinding(reportId: string, evidenceIndex: number): boolean {
    const result = db.prepare(`
      UPDATE completion_reports SET openReviewIndexesJson = NULLIF((
        SELECT json_group_array(value) FROM json_each(openReviewIndexesJson) WHERE value != ?
      ), '[]') WHERE id = ? AND json_type(evidenceJson, ?) = 'text'
    `).run(evidenceIndex, reportId, `$[${evidenceIndex}].reviewDecision`);
    return result.changes > 0;
  }

  const byId = db.prepare("SELECT * FROM completion_reports WHERE id = ?");
  function get(id: string) {
    const row = byId.get(id) as CompletionReportRow | undefined;
    return row ? hydrate(row) : undefined;
  }

  return { add, get, listForSession, listForTask, listOpenReviewFindings, acknowledgeReviewFinding };
}

export type CompletionReportStore = ReturnType<typeof createCompletionReportStore>;
