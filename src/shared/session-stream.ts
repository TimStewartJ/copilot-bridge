import { isRecord } from "./is-record.js";

export interface SessionHistoryCoverage {
  latestEventId?: string;
  latestTurnId?: string;
  latestTerminalEventId?: string;
}

export type RunNoticeKind = "stopped" | "interrupted" | "error" | "command";

export interface ProviderRetryState {
  phase: "waiting" | "retrying";
  retryAt: string;
}

export function normalizeProviderRetryState(value: unknown): ProviderRetryState | undefined {
  if (!isRecord(value) || (value.phase !== "waiting" && value.phase !== "retrying")
    || typeof value.retryAt !== "string" || !Number.isFinite(Date.parse(value.retryAt))) return undefined;
  return { phase: value.phase, retryAt: value.retryAt };
}

/** A Bridge-made outcome not in events.jsonl (error, stop, slash output), shown under the chat. */
export interface RunNotice {
  kind: RunNoticeKind;
  content?: string;
  message?: string;
  timestamp?: string;
  /** Retry an error interactively or resume an interrupted Persistent run. */
  retryRunId?: string;
}

export interface SyntheticTerminalOverlay {
  type: "done" | "error" | "aborted" | "shutdown";
  runId: string;
  turnId?: string;
  turnInstanceId?: string;
  terminalSourceEventId?: string;
  timestamp?: string;
  notice?: RunNotice;
}
