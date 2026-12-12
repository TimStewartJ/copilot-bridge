import type { AutopilotMinimums } from "../../shared/send-mode.js";
import type { ChatCompletionEntry } from "../api";
import type { ChatRenderBlock } from "./chat-activity";
import { readSelectedPlaybook, readVerificationRecord } from "./verification-record";
import type { CompletionStatus } from "../../shared/completion-report.js";
import { NO_PLAYBOOK } from "../../shared/workflow-vocabulary.js";

export const PERSISTENT_HINT = "Keeps checking and improving the result. No spending cap.";

function formatMinutes(minutes: number): string {
  if (minutes < 60) return `${Math.round(minutes * 10) / 10} min`;
  const hours = Math.floor(minutes / 60);
  const rest = Math.round(minutes % 60);
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

function formatCredits(credits: number): string {
  return `${credits.toLocaleString("en-US")} AI ${credits === 1 ? "credit" : "credits"}`;
}

export function formatMinimums(mode: AutopilotMinimums): string {
  return [
    mode.minMinutes !== undefined ? formatMinutes(mode.minMinutes) : undefined,
    mode.minAiCredits !== undefined ? formatCredits(mode.minAiCredits) : undefined,
  ].filter(Boolean).join(" + ");
}

type RecordedVerification = { kind: "recorded"; status: CompletionStatus; toolCallId: string };

export interface AutopilotRunSummary {
  /** The turns the run took: the one you started and each it continued with on its own. */
  turns?: number;
  /** From the message that started the run to its completion, when both times are known. */
  durationMs?: number;
  verification?: RecordedVerification | { kind: "missing" };
}

function time(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/** The log lacks run ends: if a message precedes the completion, mark Autopilot without figures. */
export function summarizeAutopilotRuns(blocks: ChatRenderBlock[]): Map<ChatCompletionEntry, AutopilotRunSummary> {
  const summaries = new Map<ChatCompletionEntry, AutopilotRunSummary>();
  let run: {
    startedAt?: number;
    continuations: number;
    uncertain: boolean;
    playbook?: string;
    report?: RecordedVerification;
    /** The completion that ended the run, until a continuation shows it was one pass of several. */
    ended?: ChatCompletionEntry;
  } | null = null;
  for (const block of blocks) {
    if (block.type === "message") {
      if (block.entry.role !== "user") continue;
      if (run?.ended) run = null;
      if (block.entry.agentMode !== "autopilot") {
        run = null;
      } else if (run) {
        run.uncertain = true;
      } else {
        run = { startedAt: time(block.entry.timestamp), continuations: 0, uncertain: false };
      }
      continue;
    }
    if (run && !run.uncertain && block.type === "activity") {
      for (const step of block.steps) {
        if (step.kind !== "tools") continue;
        for (const { toolCall } of step.entries) {
          const selected = readSelectedPlaybook(toolCall);
          if (selected !== undefined && selected !== run.playbook) {
            run.playbook = selected;
            run.report = undefined;
          }
        }
      }
    }
    if (run && !run.uncertain && block.type === "verification") {
      const report = readVerificationRecord(block.toolCall);
      const playbook = report?.playbook ?? run.playbook;
      if (report && playbook && playbook !== NO_PLAYBOOK && (!run.playbook || run.playbook === playbook)) {
        run.playbook = playbook;
        run.report = { kind: "recorded", status: report.status, toolCallId: block.toolCall.toolCallId };
      }
    }
    if (block.type === "continuation-segment") {
      if (run?.ended) {
        summaries.delete(run.ended);
        run.ended = undefined;
      }
      if (run) run.continuations += block.count;
      continue;
    }
    if (block.type === "completion-segment") {
      // A later completion without a continuation between belongs to another run, not this one.
      if (!run || run.ended) continue;
      const endedAt = time(block.entry.timestamp);
      summaries.set(block.entry, run.uncertain ? {} : {
        turns: run.continuations + 1,
        ...(run.playbook && run.playbook !== NO_PLAYBOOK ? { verification: run.report ?? { kind: "missing" } } : {}),
        ...(run.startedAt !== undefined && endedAt !== undefined && endedAt >= run.startedAt
          ? { durationMs: endedAt - run.startedAt }
          : {}),
      });
      run.ended = block.entry;
    }
  }
  return summaries;
}
