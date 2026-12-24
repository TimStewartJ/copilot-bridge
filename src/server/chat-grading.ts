// Grades chats with Copilot's trajectory classifiers; labels are untrusted, only ever counted.
import { open, stat } from "node:fs/promises";
import type { DatabaseSync } from "./db.js";
import type {
  AgentTrajectoryClassification,
  AgentTrajectoryClassifyRequest,
  AgentTrajectoryClassifyResult,
} from "./agent-backend/types.js";
import { scanJsonlRecords, withoutCarriageReturn } from "./jsonl-lines.js";
import { turnInputKind } from "./event-transform.js";
import { isAgentOwnedEvent } from "./agent-event-ownership.js";
import { isCustomContinuationMessage } from "./custom-autopilot.js";
import { isRecord } from "../shared/is-record.js";
import { isUnlistedSessionId } from "./unlisted-sessions.js";
import { isComparisonTwinSessionId } from "./comparison-twin.js";
import { isCanonicalSessionId } from "./outbound-attachments.js";
import type {
  ChatGradeSkipReason,
  ChatGradesFilters,
  ChatGradesRunStatus,
  ChatGradesExcerpt,
  ChatGradesUnit,
  ChatGradesUnitChat,
  ChatGradesUnits,
} from "../shared/chat-grades.js";

/** Largest log sent: it goes as one JSON-RPC request on the stdio channel all live chats share. */
export const CHAT_GRADE_MAX_LOG_BYTES = 32 * 1024 * 1024;
const MAX_LOG_LINE_BYTES = 16 * 1024 * 1024;
const MAX_DETAIL_CHARS = 500;
/** Chats graded at once: each is one long request with several judge calls of its own. */
const GRADING_CONCURRENCY = 2;
const LOG_CHECK_CONCURRENCY = 16;
/** Most chats one filter may name. */
export const CHAT_GRADES_MAX_SESSION_IDS = 200;
/** Most chats one units request may read excerpts from; each log is read and parsed whole. */
export const CHAT_GRADES_MAX_EXCERPT_CHATS = 20;
const EXCERPT_MAX_LOG_BYTES = 8 * 1024 * 1024;
const EXCERPT_CHARS = 600;

export interface ChatGrade {
  sessionId: string;
  status: "graded" | "skipped";
  reason?: ChatGradeSkipReason;
  /** Validation errors or the failure message, for the log; never transcript text. */
  detail?: string;
  gradedAt: string;
  trajectoryFingerprint?: string;
  eventCount: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  result?: AgentTrajectoryClassifyResult;
}

// ── Reading a chat's log ───────────────────────────────────────

export type ChatEventsRead =
  | { kind: "missing" }
  | { kind: "too-large"; bytes: number }
  | { kind: "ok"; events: unknown[]; malformedLines: number };

/** Every event of a chat's events.jsonl, streamed; malformed lines are dropped. */
export async function readChatEventsForGrading(eventsPath: string, maxBytes = CHAT_GRADE_MAX_LOG_BYTES): Promise<ChatEventsRead> {
  let size: number;
  try {
    size = (await stat(eventsPath)).size;
  } catch (error) {
    if (isNotFound(error)) return { kind: "missing" };
    throw error;
  }
  if (size > maxBytes) return { kind: "too-large", bytes: size };
  const events: unknown[] = [];
  let malformedLines = 0;
  const addRecord = (record: Buffer): void => {
    const line = withoutCarriageReturn(record).toString("utf-8").trim();
    if (!line) return;
    try {
      events.push(JSON.parse(line));
    } catch {
      malformedLines += 1;
    }
  };
  const file = await open(eventsPath, "r");
  try {
    // Stops at the size seen at start, so a chat still writing does not grow the request.
    const { trailing } = await scanJsonlRecords(file, addRecord, { end: size, maxRecordBytes: MAX_LOG_LINE_BYTES });
    if (trailing) addRecord(trailing.record);
  } finally {
    await file.close();
  }
  return events.length > 0 ? { kind: "ok", events, malformedLines } : { kind: "missing" };
}

/** Whether a chat has an events.jsonl to grade. */
export async function hasChatEventsLog(eventsPath: string): Promise<boolean> {
  try {
    return (await stat(eventsPath)).isFile();
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

function isNotFound(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

// ── Store ──────────────────────────────────────────────────────

interface GradeRow {
  sessionId: string;
  status: string;
  reason: string | null;
  detail: string | null;
  gradedAt: string;
  trajectoryFingerprint: string | null;
  eventCount: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  result: string | null;
}

const SKIP_REASONS: readonly ChatGradeSkipReason[] = ["missing", "too-large", "invalid", "error"];

function fromRow(row: GradeRow): ChatGrade | undefined {
  if (row.status !== "graded" && row.status !== "skipped") return undefined;
  const reason = SKIP_REASONS.find((candidate) => candidate === row.reason);
  let result: AgentTrajectoryClassifyResult | undefined;
  if (row.result) {
    try {
      result = JSON.parse(row.result) as AgentTrajectoryClassifyResult;
    } catch {
      result = undefined;
    }
  }
  return {
    sessionId: row.sessionId,
    status: row.status,
    ...(reason ? { reason } : {}),
    ...(row.detail ? { detail: row.detail } : {}),
    gradedAt: row.gradedAt,
    ...(row.trajectoryFingerprint ? { trajectoryFingerprint: row.trajectoryFingerprint } : {}),
    eventCount: row.eventCount,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cachedInputTokens: row.cachedInputTokens,
    ...(result ? { result } : {}),
  };
}

export function createChatGradeStore(db: DatabaseSync) {
  const upsert = db.prepare(
    `INSERT INTO chat_grades
       (sessionId, status, reason, detail, gradedAt, trajectoryFingerprint,
        eventCount, inputTokens, outputTokens, cachedInputTokens, result)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(sessionId) DO UPDATE SET
       status = excluded.status, reason = excluded.reason, detail = excluded.detail,
       gradedAt = excluded.gradedAt, trajectoryFingerprint = excluded.trajectoryFingerprint,
       eventCount = excluded.eventCount, inputTokens = excluded.inputTokens,
       outputTokens = excluded.outputTokens, cachedInputTokens = excluded.cachedInputTokens,
       result = excluded.result`,
  );
  const forSessions = db.prepare("SELECT * FROM chat_grades WHERE sessionId IN (SELECT value FROM json_each(?))");

  function save(grade: ChatGrade): void {
    upsert.run(
      grade.sessionId,
      grade.status,
      grade.reason ?? null,
      grade.detail ?? null,
      grade.gradedAt,
      grade.trajectoryFingerprint ?? null,
      grade.eventCount,
      grade.inputTokens,
      grade.outputTokens,
      grade.cachedInputTokens,
      grade.result ? JSON.stringify(grade.result) : null,
    );
  }

  function listFor(sessionIds: readonly string[]): ChatGrade[] {
    if (sessionIds.length === 0) return [];
    return (forSessions.all(JSON.stringify(sessionIds)) as unknown as GradeRow[])
      .map(fromRow)
      .filter((grade): grade is ChatGrade => grade !== undefined);
  }

  return { save, listFor };
}

export type ChatGradeStore = ReturnType<typeof createChatGradeStore>;

// ── Choosing chats ─────────────────────────────────────────────

export interface ChatGradeCandidate {
  sessionId: string;
  /** The model that did most of the chat's work: the most output tokens, sub-agents included. */
  model: string;
  /** The chat's last active local day (YYYY-MM-DD) in the range. */
  date: string;
}

/** Of the chats active in range, those with a log, user-started unless `includeScheduled`. */
export async function selectChatsForGrading(input: {
  active: readonly ChatGradeCandidate[];
  scheduled: ReadonlySet<string>;
  hasEventsLog: (sessionId: string) => Promise<boolean>;
  filters: ChatGradesFilters;
}): Promise<ChatGradeCandidate[]> {
  const models = new Set(input.filters.models ?? []);
  const ids = input.filters.sessionIds ? new Set(input.filters.sessionIds) : undefined;
  const candidates = input.active.filter(({ sessionId, model }) =>
    // A/B twins are graded so both arms of a pair can be compared.
    (!isUnlistedSessionId(sessionId) || isComparisonTwinSessionId(sessionId))
    && (input.filters.includeScheduled || !input.scheduled.has(sessionId))
    && (models.size === 0 || models.has(model))
    && (!ids || ids.has(sessionId)));

  const matching: ChatGradeCandidate[] = [];
  for (let start = 0; start < candidates.length; start += LOG_CHECK_CONCURRENCY) {
    const batch = candidates.slice(start, start + LOG_CHECK_CONCURRENCY);
    const exists = await Promise.all(batch.map((candidate) => input.hasEventsLog(candidate.sessionId).catch(() => false)));
    matching.push(...batch.filter((_candidate, index) => exists[index]));
  }
  return matching;
}

// ── Units ──────────────────────────────────────────────────────

const SCOPE_RANK: Readonly<Record<string, number>> = { session: 4, task: 3, turn: 2, prompt: 1 };
const scopeRank = (scope: string): number => SCOPE_RANK[scope] ?? 0;

const stringEntries = (values: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => typeof entry[1] === "string"));

const numberEntries = (values: Record<string, number | undefined>): Record<string, number> =>
  Object.fromEntries(Object.entries(values).filter((entry): entry is [string, number] => typeof entry[1] === "number"));

/** Every unit of each graded chat: the latest row per classifier, scope and unit. */
export function buildChatGradeUnits(grades: readonly ChatGrade[]): ChatGradesUnit[] {
  const units: ChatGradesUnit[] = [];
  for (const grade of grades) {
    if (grade.status !== "graded" || !grade.result) continue;
    const latest = new Map<string, AgentTrajectoryClassification>();
    for (const row of grade.result.classifications) {
      const key = `${row.classifier}\u0000${row.scope}\u0000${row.unitId}`;
      const kept = latest.get(key);
      if (!kept || row.ordinal >= kept.ordinal) latest.set(key, row);
    }
    for (const row of latest.values()) {
      units.push({
        sessionId: grade.sessionId,
        classifier: row.classifier,
        classifierVersion: row.classifierVersion,
        scope: row.scope,
        unitId: row.unitId,
        ordinal: row.ordinal,
        ...(row.anchorEventId ? { anchorEventId: row.anchorEventId } : {}),
        status: row.status,
        labels: stringEntries(row.labels),
        metrics: numberEntries(row.metrics),
        textTruncated: row.textTruncated,
        unresolvedBoundaries: row.unresolvedBoundaries,
        ...(row.model ? { judgeModel: row.model } : {}),
      });
    }
  }
  return units.sort((left, right) =>
    left.sessionId.localeCompare(right.sessionId)
    || left.classifier.localeCompare(right.classifier)
    || scopeRank(right.scope) - scopeRank(left.scope)
    || left.ordinal - right.ordinal);
}

/** Bridge's keep-going prompt is graded as an Autopilot continuation, not a person's prompt. */
function asGradedEvent(event: unknown): unknown {
  if (!isCustomContinuationMessage(event) || !isRecord(event) || !isRecord(event.data)) return event;
  return { ...event, data: { ...event.data, isAutopilotContinuation: true } };
}

function excerptText(data: unknown): string {
  const text = isRecord(data) && typeof data.content === "string" ? data.content.trim() : "";
  return text.length > EXCERPT_CHARS ? `${text.slice(0, EXCERPT_CHARS - 1)}\u2026` : text;
}

/** Each human anchor owns the main agent's last reply before the next independent input. */
export function excerptsFor(events: readonly unknown[], anchorIds: ReadonlySet<string>): Map<string, ChatGradesExcerpt> {
  const excerpts = new Map<string, ChatGradesExcerpt>();
  let current: ChatGradesExcerpt | undefined;
  for (const event of events) {
    if (!isRecord(event)) continue;
    const input = turnInputKind(event);
    if (input) {
      current = undefined;
      if (input !== "user" || typeof event.id !== "string" || !anchorIds.has(event.id)) continue;
      current = { user: excerptText(event.data), agent: "" };
      excerpts.set(event.id, current);
    } else if (current && event.type === "assistant.message" && !isAgentOwnedEvent(event)) {
      const reply = excerptText(event.data);
      if (reply) current.agent = reply;
    }
  }
  return excerpts;
}

// ── Grading run ────────────────────────────────────────────────

export interface ChatGraderDeps {
  store: Pick<ChatGradeStore, "save" | "listFor">;
  classify: (request: AgentTrajectoryClassifyRequest) => Promise<AgentTrajectoryClassifyResult>;
  readEvents: (sessionId: string) => Promise<ChatEventsRead>;
  now?: () => Date;
  logger?: Pick<Console, "log" | "warn">;
  concurrency?: number;
}

export type ChatGradingStart = "started" | "running" | "nothing";

interface GradingRun extends ChatGradesRunStatus {
  promise: Promise<void>;
}

function tokenTotals(result: Pick<AgentTrajectoryClassifyResult, "classifications">): Pick<ChatGrade, "inputTokens" | "outputTokens" | "cachedInputTokens"> {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  for (const row of result.classifications) {
    inputTokens += row.inputTokens ?? 0;
    outputTokens += row.outputTokens ?? 0;
    cachedInputTokens += row.cachedInputTokens ?? 0;
  }
  return { inputTokens, outputTokens, cachedInputTokens };
}

type TokenTotals = ReturnType<typeof tokenTotals>;

const sumTokens = (left: TokenTotals, right: TokenTotals): TokenTotals => ({
  inputTokens: left.inputTokens + right.inputTokens,
  outputTokens: left.outputTokens + right.outputTokens,
  cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
});

const isRetryable = (row: AgentTrajectoryClassification): boolean => row.status === "failed" || row.status === "abandoned";

/** Judged one user message at a time, so another judge cannot move task boundaries. */
const JUDGE_FALLBACK_CLASSIFIER = "user_message_sentiment";
/** The runtime's decline kind when a classifier's own judge is not in the account's catalog. */
const MODEL_NOT_OFFERED = "model_not_offered";

const isJudgeless = (row: AgentTrajectoryClassification): boolean =>
  row.classifier === JUDGE_FALLBACK_CLASSIFIER && row.errorKind === MODEL_NOT_OFFERED && Boolean(row.anchorEventId);

/** The judge the runtime chose for the other classifiers, when sentiment had none of its own. */
function fallbackJudgeFor(result: AgentTrajectoryClassifyResult): string | undefined {
  if (!result.classifications.some(isJudgeless)) return undefined;
  return result.classifications.find((row) => row.status === "success" && row.model && row.classifier !== JUDGE_FALLBACK_CLASSIFIER)?.model;
}

/** Swaps in only the judgeless rows, matched by message and version, so no success is lost. */
function withFallbackJudgedRows(result: AgentTrajectoryClassifyResult, extra: AgentTrajectoryClassifyResult): AgentTrajectoryClassifyResult {
  const key = (row: AgentTrajectoryClassification): string => `${row.classifierVersion}\u0000${row.anchorEventId}`;
  const judged = new Map(extra.classifications
    .filter((row) => row.classifier === JUDGE_FALLBACK_CLASSIFIER && row.anchorEventId)
    .map((row) => [key(row), row]));
  return {
    ...result,
    classifications: result.classifications.map((row) => (isJudgeless(row) ? judged.get(key(row)) ?? row : row)),
  };
}

/** One run at a time, a few chats at once; in memory: a restart ends it, saved grades stay. */
export function createChatGrader(deps: ChatGraderDeps) {
  const now = deps.now ?? (() => new Date());
  const logger = deps.logger ?? console;
  const concurrency = Math.max(1, deps.concurrency ?? GRADING_CONCURRENCY);
  let run: GradingRun | undefined;

  /** Chats a run would grade: all on a regrade, else those with no grade or a failed attempt. */
  function pending(sessionIds: readonly string[], regrade: boolean): string[] {
    if (regrade) return [...sessionIds];
    const grades = new Map(deps.store.listFor(sessionIds).map((grade) => [grade.sessionId, grade]));
    return sessionIds.filter((sessionId) => {
      const grade = grades.get(sessionId);
      return !grade || (grade.status === "skipped" && grade.reason === "error");
    });
  }

  async function judgeWithFallback(
    sessionId: string,
    events: unknown[],
    result: AgentTrajectoryClassifyResult,
  ): Promise<{ result: AgentTrajectoryClassifyResult; extra: AgentTrajectoryClassifyResult } | undefined> {
    const model = fallbackJudgeFor(result);
    if (!model) return undefined;
    try {
      const extra = await deps.classify({ events, classifiers: [JUDGE_FALLBACK_CLASSIFIER], judge: { model } });
      const sameLog = Boolean(result.trajectoryFingerprint) && extra.trajectoryFingerprint === result.trajectoryFingerprint;
      if ((extra.validation && !extra.validation.valid) || !sameLog) throw new Error("the runtime judged a different log");
      return { result: withFallbackJudgedRows(result, extra), extra };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`[chat-grading] [${sessionId.slice(0, 8)}] Could not judge ${JUDGE_FALLBACK_CLASSIFIER} with ${model}: ${message}`);
      return undefined;
    }
  }

  /** Returns the tokens the judges used on the chat in this run. */
  async function gradeChat(sessionId: string, previous: ChatGrade | undefined): Promise<number> {
    const base = { sessionId, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    // A regrade that cannot grade the chat now keeps the grade it had.
    const keptGrade = previous?.status === "graded" && previous.result ? previous : undefined;
    const skip = (reason: ChatGradeSkipReason, eventCount: number, detail?: string): number => {
      if (keptGrade) {
        if (reason === "invalid") logger.warn(`[chat-grading] [${sessionId.slice(0, 8)}] Kept the earlier grade: ${detail ?? reason}`);
        return 0;
      }
      deps.store.save({ ...base, status: "skipped", reason, ...(detail ? { detail: detail.slice(0, MAX_DETAIL_CHARS) } : {}), gradedAt: now().toISOString(), eventCount });
      return 0;
    };

    const read = await deps.readEvents(sessionId);
    if (read.kind === "missing") return skip("missing", 0);
    if (read.kind === "too-large") return skip("too-large", 0, `${read.bytes} bytes`);
    const eventCount = read.events.length;
    try {
      let previousResult: AgentTrajectoryClassifyResult | undefined;
      let unchanged: AgentTrajectoryClassifyResult | undefined;
      const events = read.events.map(asGradedEvent);
      if (keptGrade?.trajectoryFingerprint) {
        // Validation is free: an unchanged log keeps its grade and retries only failed classifiers.
        const check = await deps.classify({ events, validateOnly: true });
        if (check.validation && !check.validation.valid) return skip("invalid", eventCount, check.validation.errors.join("; "));
        if (check.trajectoryFingerprint === keptGrade.trajectoryFingerprint) {
          const saved = keptGrade.result!;
          // The runtime replays only a validated analysis, and saved grades leave that part out.
          if (saved.classifications.some(isRetryable)) previousResult = { ...saved, ...(check.validation ? { validation: check.validation } : {}) };
          else if (fallbackJudgeFor(saved)) unchanged = saved;
          else return 0;
        }
      }
      const graded = unchanged ?? await deps.classify({ events, ...(previousResult ? { previousResult } : {}) });
      if (graded.validation && !graded.validation.valid) return skip("invalid", eventCount, graded.validation.errors.join("; "));
      const judged = await judgeWithFallback(sessionId, events, graded);
      if (unchanged && !judged) return 0;
      const result = judged?.result ?? graded;
      // The extra call judges every message; the declined rows it replaces had cost nothing.
      const tokens = judged ? sumTokens(tokenTotals(graded), tokenTotals(judged.extra)) : tokenTotals(result);
      const { validation: _validation, ...kept } = result;
      deps.store.save({
        ...base,
        ...tokens,
        status: "graded",
        gradedAt: now().toISOString(),
        ...(result.trajectoryFingerprint ? { trajectoryFingerprint: result.trajectoryFingerprint } : {}),
        eventCount,
        result: kept,
      });
      // Rows carried over from the saved grade were paid for by an earlier run.
      const carried = unchanged?.classifications ?? previousResult?.classifications.filter((row) => !isRetryable(row)) ?? [];
      const earlier = tokenTotals({ classifications: carried });
      return tokens.inputTokens + tokens.outputTokens - earlier.inputTokens - earlier.outputTokens;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(`[chat-grading] [${sessionId.slice(0, 8)}] Could not grade this chat: ${message}`);
      return skip("error", eventCount, message);
    }
  }

  async function runAll(current: GradingRun, sessionIds: readonly string[]): Promise<void> {
    const previous = new Map(deps.store.listFor(sessionIds).map((grade) => [grade.sessionId, grade]));
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < sessionIds.length) {
        const sessionId = sessionIds[next++]!;
        try {
          // Awaited first: `+= await` would read the total before other chats add to it.
          const judgeTokens = await gradeChat(sessionId, previous.get(sessionId));
          current.judgeTokens += judgeTokens;
        } catch (error) {
          logger.warn(`[chat-grading] [${sessionId.slice(0, 8)}] Grading stopped on this chat: ${error instanceof Error ? error.message : String(error)}`);
        }
        current.done += 1;
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, sessionIds.length) }, worker));
  }

  function start(sessionIds: readonly string[], options: { regrade?: boolean } = {}): ChatGradingStart {
    if (run?.running) return "running";
    const chats = pending(sessionIds, options.regrade === true);
    if (chats.length === 0) return "nothing";
    const current: GradingRun = { total: chats.length, done: 0, judgeTokens: 0, running: true, promise: Promise.resolve() };
    run = current;
    logger.log(`[chat-grading] Grading ${chats.length} chat(s)${options.regrade ? " again" : ""}`);
    current.promise = runAll(current, chats).finally(() => {
      current.running = false;
      current.finishedAt = now().toISOString();
      logger.log(`[chat-grading] Graded ${current.done} of ${current.total} chat(s)`);
    });
    return "started";
  }

  function status(): ChatGradesRunStatus {
    return {
      running: run?.running ?? false,
      total: run?.total ?? 0,
      done: run?.done ?? 0,
      judgeTokens: run?.judgeTokens ?? 0,
      ...(run?.finishedAt ? { finishedAt: run.finishedAt } : {}),
    };
  }

  /** Resolves when the current run, if any, has finished. */
  function settled(): Promise<void> {
    return run?.promise ?? Promise.resolve();
  }

  return { start, status, settled };
}

export type ChatGrader = ReturnType<typeof createChatGrader>;

// ── The runs and units the API serves ──────────────────────────

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Filters from a query or body; `models` may be repeated or comma-joined. */
export function parseChatGradesFilters(source: Record<string, unknown>): { filters: ChatGradesFilters } | { error: string } {
  const day = (value: unknown): string | undefined | null => {
    if (value === undefined || value === null || value === "") return undefined;
    return typeof value === "string" && DAY_PATTERN.test(value) && Number.isFinite(Date.parse(value)) ? value : null;
  };
  const from = day(source.from);
  const to = day(source.to);
  if (from === null || to === null) return { error: "Give dates as YYYY-MM-DD." };
  const rawModels = source.models;
  const models = (Array.isArray(rawModels) ? rawModels : [rawModels])
    .flatMap((value) => (typeof value === "string" ? value.split(",") : []))
    .map((value) => value.trim())
    .filter(Boolean);
  const includeScheduled = source.includeScheduled === true || source.includeScheduled === "true" || source.includeScheduled === "1";
  const rawIds = source.sessionIds;
  const idValues = Array.isArray(rawIds) ? rawIds : [rawIds];
  const sessionIds = [...new Set(idValues
    .flatMap((value) => (typeof value === "string" ? value.split(",") : []))
    .map((value) => value.trim())
    .filter(Boolean))];
  // A present but empty list must not widen to every chat: a run would grade them all.
  const badIds = rawIds !== undefined && (sessionIds.length === 0 || idValues.some((value) => typeof value !== "string"));
  if (badIds || sessionIds.some((id) => !isCanonicalSessionId(id))) return { error: "Give chats by their full chat ID." };
  if (sessionIds.length > CHAT_GRADES_MAX_SESSION_IDS) {
    return { error: `Name at most ${CHAT_GRADES_MAX_SESSION_IDS} chats at once.` };
  }
  return {
    filters: {
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(models.length > 0 ? { models: [...new Set(models)] } : {}),
      includeScheduled,
      ...(sessionIds.length > 0 ? { sessionIds } : {}),
    },
  };
}

export interface ChatGradesServiceDeps {
  store: Pick<ChatGradeStore, "listFor">;
  grader: Pick<ChatGrader, "start" | "status">;
  /** Chats active on a local day in the range, each with its main model. */
  activeChats: (range: Pick<ChatGradesFilters, "from" | "to">) => readonly ChatGradeCandidate[];
  /** Of these chats, the ones a trigger or schedule started. */
  scheduledSessionIds: (sessionIds: readonly string[]) => ReadonlySet<string>;
  hasEventsLog: (sessionId: string) => Promise<boolean>;
  chatTitles: (sessionIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
  /** Each chat's playbook and linked task, when it has them. */
  chatContext: (sessionIds: readonly string[]) => ReadonlyMap<string, Pick<ChatGradesUnitChat, "playbook" | "taskId" | "taskTitle">>;
  /** For an A/B test's second chat, the user's chat it was paired with. */
  twinSourceOf: (sessionId: string) => string | undefined;
  readEvents: (sessionId: string, maxBytes: number) => Promise<ChatEventsRead>;
}

export function createChatGradesService(deps: ChatGradesServiceDeps) {
  async function select(filters: ChatGradesFilters): Promise<ChatGradeCandidate[]> {
    const active = deps.activeChats(filters);
    return selectChatsForGrading({
      active,
      scheduled: deps.scheduledSessionIds(active.map((chat) => chat.sessionId)),
      hasEventsLog: deps.hasEventsLog,
      filters,
    });
  }

  /** A twin takes its user chat's title and context, so the two arms read as one request. */
  async function describe(sessionIds: readonly string[]) {
    const twinOf = new Map(sessionIds.flatMap((sessionId) => {
      const source = isComparisonTwinSessionId(sessionId) ? deps.twinSourceOf(sessionId) : undefined;
      return source ? [[sessionId, source] as const] : [];
    }));
    const lookup = [...new Set([...sessionIds, ...twinOf.values()])];
    const [titles, context] = [await deps.chatTitles(lookup), deps.chatContext(lookup)];
    return new Map(sessionIds.map((sessionId) => {
      const source = twinOf.get(sessionId);
      const owner = source ?? sessionId;
      return [sessionId, { title: titles.get(owner) ?? "", context: context.get(owner), ...(source ? { twinOf: source } : {}) }];
    }));
  }

  /** Graded chats' units with their Bridge context; excerpts need named chats. */
  async function units(filters: ChatGradesFilters, options: { excerpts?: boolean } = {}): Promise<ChatGradesUnits> {
    const matching = await select(filters);
    const grades = deps.store.listFor(matching.map((chat) => chat.sessionId))
      .filter((grade) => grade.status === "graded" && grade.result);
    const gradedIds = new Set(grades.map((grade) => grade.sessionId));
    const graded = matching.filter((chat) => gradedIds.has(chat.sessionId));
    const ids = graded.map((chat) => chat.sessionId);
    const [described, scheduled] = [await describe(ids), deps.scheduledSessionIds(ids)];
    const chats: ChatGradesUnitChat[] = graded.map((chat) => {
      const about = described.get(chat.sessionId);
      return {
        sessionId: chat.sessionId,
        title: about?.title ?? "",
        model: chat.model,
        date: chat.date,
        scheduled: scheduled.has(chat.sessionId),
        ...about?.context,
        ...(about?.twinOf ? { twinOf: about.twinOf } : {}),
      };
    });
    const all = buildChatGradeUnits(grades);
    if (options.excerpts) {
      for (const sessionId of ids.slice(0, CHAT_GRADES_MAX_EXCERPT_CHATS)) {
        const anchors = new Set(all.flatMap((unit) => (unit.sessionId === sessionId && unit.anchorEventId ? [unit.anchorEventId] : [])));
        if (anchors.size === 0) continue;
        const read = await deps.readEvents(sessionId, EXCERPT_MAX_LOG_BYTES).catch(() => undefined);
        if (read?.kind !== "ok") {
          const chat = chats.find((entry) => entry.sessionId === sessionId);
          if (chat) chat.excerpts = read?.kind === "too-large" ? "too-large" : "unreadable";
          continue;
        }
        const excerpts = excerptsFor(read.events, anchors);
        for (const unit of all) {
          const excerpt = unit.sessionId === sessionId && unit.anchorEventId ? excerpts.get(unit.anchorEventId) : undefined;
          if (excerpt) unit.excerpt = excerpt;
        }
      }
    }
    return { chats, units: all };
  }

  async function startRun(filters: ChatGradesFilters, regrade: boolean): Promise<ChatGradingStart> {
    const matching = await select(filters);
    return deps.grader.start(matching.map((chat) => chat.sessionId), { regrade });
  }

  return { units, startRun, status: () => deps.grader.status() };
}

export type ChatGradesService = ReturnType<typeof createChatGradesService>;
