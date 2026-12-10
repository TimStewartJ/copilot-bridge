import { EVIDENCE_KINDS, isEvidenceKind, type EvidenceKind } from "./workflow-vocabulary.js";

/** verify_complete evidence; server and chat card both read tool args with the reader below. */

export const COMPLETION_TOOL_NAME = "verify_complete";

export const EVIDENCE_RESULTS = ["pass", "fail", "not_run"] as const;
export type EvidenceResult = typeof EVIDENCE_RESULTS[number];

export const COMPLETION_STATUSES = ["verified", "partial", "failed"] as const;
export type CompletionStatus = typeof COMPLETION_STATUSES[number];

export const COMPLETION_LIMITS = {
  summary: 2000,
  evidenceItems: 30,
  claim: 500,
  ref: 1000,
  reviewDecision: 300,
  unverifiedItems: 20,
  unverifiedItem: 300,
  notesItems: 10,
  noteItem: 300,
} as const;

export interface ReviewFinding {
  kind: "reviewed";
  claim: string;
  ref: string;
  result: Exclude<EvidenceResult, "not_run">;
  reviewDecision: string;
}

export type CompletionEvidence = ReviewFinding | {
  kind: EvidenceKind;
  claim: string;
  ref?: string;
  result: EvidenceResult;
  reviewDecision?: never;
};

export interface CompletionInput {
  summary: string;
  playbook?: string;
  evidence: CompletionEvidence[];
  /** In-scope checks the work needed that could not be run; each one makes the report partial. */
  unverified: string[];
  /** Caveats outside what was asked, shown with the report without changing its status. */
  notes: string[];
}

export interface CompletionReport extends CompletionInput {
  id: string;
  sessionId: string;
  taskId?: string;
  playbookLabel?: string;
  status: CompletionStatus;
  createdAt: string;
}

export function isEvidenceResult(value: unknown): value is EvidenceResult {
  return typeof value === "string" && (EVIDENCE_RESULTS as readonly string[]).includes(value);
}

export function isCompletionStatus(value: unknown): value is CompletionStatus {
  return typeof value === "string" && (COMPLETION_STATUSES as readonly string[]).includes(value);
}

/** A failed check fails the report; an unrun in-scope check makes it partial; notes never count. */
export function deriveCompletionStatus(evidence: readonly Pick<CompletionEvidence, "result">[], unverified: readonly string[]): CompletionStatus {
  if (evidence.some((item) => item.result === "fail")) return "failed";
  if (unverified.length > 0 || evidence.some((item) => item.result === "not_run")) return "partial";
  return "verified";
}

function boundedText(value: unknown, name: string, max: number, required: boolean): { ok: true; value?: string } | { ok: false; error: string } {
  if (value === undefined || value === null) {
    return required ? { ok: false, error: `${name} is required` } : { ok: true };
  }
  if (typeof value !== "string") return { ok: false, error: `${name} must be a string` };
  const text = value.trim();
  if (!text) return required ? { ok: false, error: `${name} must not be empty` } : { ok: true };
  if (text.length > max) return { ok: false, error: `${name} must be at most ${max} characters` };
  return { ok: true, value: text };
}

function parseStringArray(text: string): string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string") ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** A list sent as one string: a JSON array, one missing its opening `["`, or a single item. */
function textListFromString(value: string): string[] {
  const text = value.trim();
  if (text.startsWith("[")) return parseStringArray(text) ?? [value];
  if (text.endsWith("\"]")) return parseStringArray(`["${text}`) ?? [value];
  return [value];
}

function readTextList(value: unknown, name: string, maxItems: number, maxLength: number): { ok: true; value: string[] } | { ok: false; error: string } {
  const items: string[] = [];
  if (value === undefined || value === null) return { ok: true, value: items };
  const list = typeof value === "string" ? textListFromString(value) : value;
  if (!Array.isArray(list)) return { ok: false, error: `${name} must be a list of strings` };
  if (list.length > maxItems) return { ok: false, error: `${name} must have at most ${maxItems} items` };
  for (const [index, item] of list.entries()) {
    const text = boundedText(item, `${name}[${index}]`, maxLength, false);
    if (!text.ok) return text;
    if (text.value) items.push(text.value);
  }
  return { ok: true, value: items };
}

export type CompletionInputResult = { ok: true; value: CompletionInput } | { ok: false; error: string };

/** Validates and trims `verify_complete` arguments. */
export function readCompletionInput(args: unknown): CompletionInputResult {
  if (!args || typeof args !== "object" || Array.isArray(args)) return { ok: false, error: "arguments must be an object" };
  const record = args as Record<string, unknown>;

  const summary = boundedText(record.summary, "summary", COMPLETION_LIMITS.summary, true);
  if (!summary.ok) return summary;
  const playbook = boundedText(record.playbook, "playbook", 80, false);
  if (!playbook.ok) return playbook;

  if (!Array.isArray(record.evidence) || record.evidence.length === 0) {
    return { ok: false, error: "evidence must list at least one check" };
  }
  if (record.evidence.length > COMPLETION_LIMITS.evidenceItems) {
    return { ok: false, error: `evidence must have at most ${COMPLETION_LIMITS.evidenceItems} items` };
  }
  const evidence: CompletionEvidence[] = [];
  for (const [index, item] of record.evidence.entries()) {
    const at = `evidence[${index}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) return { ok: false, error: `${at} must be an object` };
    const entry = item as Record<string, unknown>;
    if (!isEvidenceKind(entry.kind)) {
      return { ok: false, error: `${at}.kind must be one of: ${EVIDENCE_KINDS.join(", ")}` };
    }
    if (!isEvidenceResult(entry.result)) {
      return { ok: false, error: `${at}.result must be one of: ${EVIDENCE_RESULTS.join(", ")}` };
    }
    const claim = boundedText(entry.claim, `${at}.claim`, COMPLETION_LIMITS.claim, true);
    if (!claim.ok) return claim;
    const ref = boundedText(entry.ref, `${at}.ref`, COMPLETION_LIMITS.ref, false);
    if (!ref.ok) return ref;
    if (entry.reviewDecision === undefined) {
      evidence.push({ kind: entry.kind, claim: claim.value!, ...(ref.value ? { ref: ref.value } : {}), result: entry.result });
      continue;
    }
    if (entry.kind !== "reviewed" || entry.result === "not_run" || !ref.value) {
      return { ok: false, error: `${at}.reviewDecision requires a completed review and an evidence reference` };
    }
    const decision = boundedText(entry.reviewDecision, `${at}.reviewDecision`, COMPLETION_LIMITS.reviewDecision, true);
    if (!decision.ok) return decision;
    evidence.push({ kind: entry.kind, claim: claim.value!, ref: ref.value, result: entry.result, reviewDecision: decision.value! });
  }

  const unverified = readTextList(record.unverified, "unverified", COMPLETION_LIMITS.unverifiedItems, COMPLETION_LIMITS.unverifiedItem);
  if (!unverified.ok) return unverified;
  const notes = readTextList(record.notes, "notes", COMPLETION_LIMITS.notesItems, COMPLETION_LIMITS.noteItem);
  if (!notes.ok) return notes;

  return {
    ok: true,
    value: {
      summary: summary.value!,
      ...(playbook.value ? { playbook: playbook.value } : {}),
      evidence,
      unverified: unverified.value,
      notes: notes.value,
    },
  };
}
