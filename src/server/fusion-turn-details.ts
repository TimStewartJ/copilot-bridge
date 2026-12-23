import { isRecord } from "../shared/is-record.js";
import type { ChatTurnPhase } from "../shared/chat-turn-details.js";

const MAX_REPLACED_ANSWER_CHARS = 12_000;

export interface FusionPhaseFoldState {
  resolvedIds: string[];
  finalPhaseIds: string[];
  phases: Array<{ phaseId: string; phase: ChatTurnPhase; draft?: string }>;
}

export function createFusionPhaseFoldState(): FusionPhaseFoldState {
  return { resolvedIds: [], finalPhaseIds: [], phases: [] };
}

export function cloneFusionPhaseFoldState(state: FusionPhaseFoldState): FusionPhaseFoldState {
  return { resolvedIds: [...state.resolvedIds], finalPhaseIds: [...state.finalPhaseIds], phases: [...state.phases] };
}

/** Optional translation of runtime routing events into details the transcript can render. */
export function observeFusionEvent(state: FusionPhaseFoldState, raw: unknown): void {
  if (!isRecord(raw) || !isRecord(raw.data)) return;
  if (typeof raw.agentId === "string" && raw.agentId) return;
  const data = raw.data;
  if (raw.type === "session.fusion_resolved" && typeof data.fusionId === "string") {
    if (!state.resolvedIds.includes(data.fusionId)) state.resolvedIds.push(data.fusionId);
    return;
  }
  if (raw.type === "session.fusion_completed" && typeof data.finalSourcePhaseId === "string") {
    if (!state.finalPhaseIds.includes(data.finalSourcePhaseId)) state.finalPhaseIds.push(data.finalSourcePhaseId);
    return;
  }
  if (raw.type !== "assistant.fusion_phase_completed") return;
  if (
    typeof data.fusionId !== "string"
    || (state.resolvedIds.length > 0 && !state.resolvedIds.includes(data.fusionId))
    || typeof data.phaseId !== "string"
    || typeof data.model !== "string"
    || typeof data.phaseKind !== "string"
  ) return;

  const content = typeof data.content === "string" ? data.content : undefined;
  const note = content !== undefined && isReviewPhase(data.phaseKind) ? reviewRationale(content) : undefined;
  const draft = content !== undefined && isDraftPhase(data.phaseKind)
    ? content.length > MAX_REPLACED_ANSWER_CHARS ? `${content.slice(0, MAX_REPLACED_ANSWER_CHARS)}…` : content
    : undefined;
  state.phases.push({
    phaseId: data.phaseId,
    phase: {
      model: data.model,
      label: phaseLabel(data.phaseKind),
      final: false,
      ...(typeof data.durationMs === "number" && Number.isFinite(data.durationMs) && data.durationMs >= 0
        ? { durationMs: data.durationMs }
        : {}),
      ...(typeof data.verdict === "string" && data.verdict ? { outcome: data.verdict } : {}),
      ...(note ? { note } : {}),
    },
    ...(draft === undefined ? {} : { draft }),
  });
}

/** Which phase was final is only known once the turn's last routing event has been seen. */
export function fusionPhases(state: FusionPhaseFoldState): ChatTurnPhase[] | undefined {
  if (!state.phases.length) return undefined;
  return state.phases.map(({ phaseId, phase, draft }) => {
    const final = state.finalPhaseIds.includes(phaseId);
    return { ...phase, final, ...(!final && draft !== undefined ? { replacedAnswer: draft } : {}) };
  });
}

function phaseLabel(kind: string): string {
  switch (kind) {
    case "primary":
    case "draft":
      return "Draft";
    case "critic":
    case "judge":
      return "Review";
    case "revision":
    case "repair":
      return "Redo";
    default:
      return "Answer";
  }
}

function isReviewPhase(kind: string): boolean {
  return kind === "critic" || kind === "judge";
}

function isDraftPhase(kind: string): boolean {
  return kind === "primary" || kind === "draft";
}

function reviewRationale(content: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(content);
    return isRecord(parsed) && typeof parsed.rationale === "string" && parsed.rationale.trim()
      ? parsed.rationale.trim()
      : undefined;
  } catch {
    return undefined;
  }
}
