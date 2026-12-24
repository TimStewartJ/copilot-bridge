import { readFile } from "node:fs/promises";
import { isRecord } from "../../shared/is-record.js";

/** What a finished worker session used, from its shutdown totals. */
export interface TriggerWorkerUsage {
  requests: number;
  /** Prompt tokens, cache reads and writes included. */
  inputTokens: number;
  /** Reply tokens, reasoning included. */
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  /** GitHub's metered cost; absent when the runtime recorded none. */
  meteredAiCredits?: number;
}

const NANO_AIU_PER_CREDIT = 1_000_000_000;

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
const charge = (value: unknown): number | undefined =>
  (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);

/** The last shutdown's totals, or undefined while the log has none. */
export async function readTriggerWorkerUsage(eventsPath: string): Promise<TriggerWorkerUsage | undefined> {
  const lines = (await readFile(eventsPath, "utf-8")).split(/\r?\n/);
  for (const line of lines.reverse()) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (isRecord(event) && event.type === "session.shutdown") return isRecord(event.data) ? shutdownUsage(event.data) : undefined;
  }
  return undefined;
}

function shutdownUsage(data: Record<string, unknown>): TriggerWorkerUsage | undefined {
  const models = isRecord(data.modelMetrics) ? Object.values(data.modelMetrics).filter(isRecord) : [];
  if (models.length === 0) return undefined;
  const totals: TriggerWorkerUsage = {
    requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0,
  };
  let nanoAiu = charge(data.totalNanoAiu);
  const sessionCharge = nanoAiu !== undefined;
  for (const model of models) {
    const usage = isRecord(model.usage) ? model.usage : {};
    totals.requests += count(isRecord(model.requests) ? model.requests.count : undefined);
    totals.inputTokens += count(usage.inputTokens);
    totals.outputTokens += count(usage.outputTokens);
    totals.cacheReadTokens += count(usage.cacheReadTokens);
    totals.cacheWriteTokens += count(usage.cacheWriteTokens);
    totals.reasoningTokens += count(usage.reasoningTokens);
    const modelCharge = charge(model.totalNanoAiu);
    if (!sessionCharge && modelCharge !== undefined) nanoAiu = (nanoAiu ?? 0) + modelCharge;
  }
  totals.totalTokens = totals.inputTokens + totals.outputTokens;
  return { ...totals, ...(nanoAiu !== undefined ? { meteredAiCredits: nanoAiu / NANO_AIU_PER_CREDIT } : {}) };
}
