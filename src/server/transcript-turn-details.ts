import { isRecord } from "../shared/is-record.js";
import { isCustomContinuationMessage } from "./custom-autopilot.js";
import type { ChatTurnDetails, ChatTurnModelUsage } from "../shared/chat-turn-details.js";
import {
  cloneFusionPhaseFoldState,
  createFusionPhaseFoldState,
  fusionPhases,
  observeFusionEvent,
  type FusionPhaseFoldState,
} from "./fusion-turn-details.js";
import { getSdkEventId, isSdkAgentUserMessage } from "./sdk-event-identity.js";

interface TranscriptTurnBoundary {
  startedAt: number;
  finalMessageId?: string;
  finalModel?: string;
  finalMessageAt?: number;
  endedAt?: number;
}

/** Serializable, so a grown log resumes from its last offset instead of rereading a long turn. */
export interface TranscriptTurnDetailsState {
  turn?: TranscriptTurnBoundary;
  /** Offset of the open turn's final message so far. */
  finalMessageOffset: number;
  models: ChatTurnModelUsage[];
  /** Requests already counted in the open turn; the log can record one twice. */
  requestIds: string[];
  fusion: FusionPhaseFoldState;
  finished: Array<{ offset: number; details: ChatTurnDetails }>;
}

export function createTranscriptTurnDetailsState(): TranscriptTurnDetailsState {
  return { finalMessageOffset: 0, models: [], requestIds: [], fusion: createFusionPhaseFoldState(), finished: [] };
}

export function cloneTranscriptTurnDetailsState(state: TranscriptTurnDetailsState): TranscriptTurnDetailsState {
  return {
    ...state,
    models: state.models.map((row) => ({ ...row })),
    requestIds: [...state.requestIds],
    fusion: cloneFusionPhaseFoldState(state.fusion),
    finished: [...state.finished],
  };
}

/** Details for each user-visible turn, folded one event at a time. */
export class TranscriptTurnDetailsFold {
  private readonly seen: Set<string>;

  constructor(private readonly state: TranscriptTurnDetailsState = createTranscriptTurnDetailsState()) {
    this.seen = new Set(state.requestIds);
  }

  observe(event: unknown, offset = 0): void {
    const { state } = this;
    const next = advanceTranscriptTurnBoundary(state.turn, event);
    if (isRecord(event) && event.type === "user.message" && next !== state.turn) {
      const details = openTurnDetails(state);
      if (details) state.finished.push({ offset: state.finalMessageOffset, details });
      state.models = [];
      state.requestIds = [];
      state.fusion = createFusionPhaseFoldState();
      this.seen.clear();
    }
    if (next?.finalMessageId !== state.turn?.finalMessageId) state.finalMessageOffset = offset;
    state.turn = next;
    if (!next) return;
    this.observeUsage(event);
    observeFusionEvent(state.fusion, event);
  }

  /** Details keyed to the final assistant event for each turn. */
  byMessageId(): Map<string, ChatTurnDetails> {
    const result = new Map(this.state.finished.map(({ details }) => [details.sourceMessageId, details]));
    const open = openTurnDetails(this.state);
    if (open) result.set(open.sourceMessageId, open);
    return result;
  }

  private observeUsage(raw: unknown): void {
    if (!isRecord(raw) || raw.type !== "session.usage_record") return;
    const data = isRecord(raw.data) ? raw.data : {};
    const usage = isRecord(data.usage) ? data.usage : data;
    const model = typeof usage.model === "string" && usage.model.trim()
      ? usage.model.trim()
      : typeof usage.responseModel === "string" && usage.responseModel.trim()
        ? usage.responseModel.trim()
        : undefined;
    if (!model) return;

    const copilotUsage = isRecord(usage.copilotUsage) ? usage.copilotUsage : undefined;
    const accounting = isRecord(usage.accounting) ? usage.accounting : undefined;
    const requestId = typeof accounting?.usageId === "string"
      ? accounting.usageId
      : typeof usage.apiCallId === "string"
        ? usage.apiCallId
        : getSdkEventId(raw);
    if (requestId) {
      if (this.seen.has(requestId)) return;
      this.seen.add(requestId);
      this.state.requestIds.push(requestId);
    }

    let row = this.state.models.find((entry) => entry.model === model);
    if (!row) {
      row = {
        model,
        ...(typeof usage.modelDisplayName === "string" && usage.modelDisplayName.trim()
          ? { displayName: usage.modelDisplayName.trim() }
          : {}),
        requests: 0,
        meteredRequests: 0,
        meteredAiCredits: 0,
      };
      this.state.models.push(row);
    }
    row.requests += 1;
    const nanoAiu = copilotUsage?.totalNanoAiu ?? usage.totalNanoAiu;
    if (typeof nanoAiu === "number" && Number.isFinite(nanoAiu) && nanoAiu >= 0) {
      row.meteredRequests += 1;
      row.meteredAiCredits += nanoAiu / 1_000_000_000;
    }
  }
}

export function transcriptTurnDetails(events: readonly unknown[]): Map<string, ChatTurnDetails> {
  const fold = new TranscriptTurnDetailsFold();
  for (const event of events) fold.observe(event);
  return fold.byMessageId();
}

function openTurnDetails({ turn, models: used, fusion }: TranscriptTurnDetailsState): ChatTurnDetails | undefined {
  if (!turn?.finalMessageId || used.length === 0) return undefined;
  const finishedAt = turn.endedAt ?? turn.finalMessageAt;
  const durationMs = finishedAt !== undefined && finishedAt >= turn.startedAt
    ? finishedAt - turn.startedAt
    : undefined;
  const models = used.map((row) => ({ ...row })).sort((left, right) => (
    right.meteredAiCredits - left.meteredAiCredits
    || right.requests - left.requests
    || left.model.localeCompare(right.model)
  ));
  if (turn.finalModel && !models.some((entry) => entry.model === turn.finalModel)) {
    models.push({ model: turn.finalModel, requests: 0, meteredRequests: 0, meteredAiCredits: 0 });
  }
  const phases = fusionPhases(fusion);
  return {
    sourceMessageId: turn.finalMessageId,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(turn.finalModel ? { finalModel: turn.finalModel } : {}),
    models,
    ...(phases ? { phases } : {}),
  };
}

function advanceTranscriptTurnBoundary(
  turn: TranscriptTurnBoundary | undefined,
  raw: unknown,
): TranscriptTurnBoundary | undefined {
  if (!isRecord(raw)) return turn;
  if (raw.type === "user.message" && isVisibleUserMessage(raw)) {
    // A follow-up can steer work before the runtime commits an answer.
    if (turn && !turn.finalMessageId && turn.endedAt === undefined) return turn;
    const timestamp = parseTime(raw.timestamp);
    return timestamp === undefined ? undefined : { startedAt: timestamp };
  }
  if (!turn || (typeof raw.agentId === "string" && raw.agentId)) return turn;

  if (raw.type === "assistant.turn_start" && turn.endedAt !== undefined) {
    return { ...turn, endedAt: undefined };
  }
  if (
    raw.type === "assistant.message"
    && isRecord(raw.data)
    && !raw.data.parentToolCallId
  ) {
    const messageId = getSdkEventId(raw);
    if (messageId && typeof raw.data.content === "string" && raw.data.content.trim()) {
      return {
        ...turn,
        finalMessageId: messageId,
        finalModel: typeof raw.data.model === "string" && raw.data.model ? raw.data.model : undefined,
        finalMessageAt: parseTime(raw.timestamp),
        endedAt: undefined,
      };
    }
  }
  if (isTurnEnd(raw) && (raw.type === "assistant.turn_end" || turn.endedAt === undefined)) {
    return { ...turn, endedAt: parseTime(raw.timestamp) ?? turn.endedAt };
  }
  return turn;
}

function isTurnEnd(event: Record<string, unknown>): boolean {
  return event.type === "assistant.turn_end"
    || event.type === "session.idle"
    || event.type === "abort"
    || event.type === "session.shutdown";
}

function parseTime(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

function isVisibleUserMessage(event: Record<string, unknown>): boolean {
  const data = isRecord(event.data) ? event.data : {};
  const source = typeof data.source === "string" ? data.source.trim().toLowerCase() : "";
  if (source === "system" || /^skill(?:[-:]|$)/i.test(source) || isSdkAgentUserMessage(event)) return false;
  if (data.isAutopilotContinuation === true || isCustomContinuationMessage(event)) return false;
  const content = data.content ?? data.prompt;
  const hasContent = typeof content === "string" && content.trim().length > 0;
  const hasAttachments = Array.isArray(data.attachments) && data.attachments.length > 0;
  if (!hasContent && !hasAttachments) return false;
  const agentMode = data.agentMode === "autopilot";
  return !(agentMode && !hasContent && !hasAttachments);
}
