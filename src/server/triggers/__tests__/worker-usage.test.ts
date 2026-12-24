import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeTestDir } from "../../__tests__/helpers.js";
import { readTriggerWorkerUsage } from "../worker-usage.js";

describe("readTriggerWorkerUsage", () => {
  const shutdown = (data: unknown) => JSON.stringify({ type: "session.shutdown", data });
  const model = (inputTokens: number, outputTokens: number, totalNanoAiu?: number) => ({
    requests: { count: 1 }, usage: { inputTokens, outputTokens }, ...(totalNanoAiu === undefined ? {} : { totalNanoAiu }),
  });
  const read = (lines: string[]) => {
    const eventsPath = join(makeTestDir("worker-usage"), "events.jsonl");
    writeFileSync(eventsPath, `${lines.join("\r\n")}\r\n`);
    return readTriggerWorkerUsage(eventsPath);
  };

  it("takes the last shutdown's totals and adds up model charges without a session charge", async () => {
    const usage = await read([
      shutdown({ modelMetrics: { a: model(1, 1, 1_000_000_000) } }),
      shutdown({ modelMetrics: { a: model(100, 20, 1_500_000_000), b: model(10, 5, 500_000_000) } }),
      "{not json",
    ]);
    expect(usage).toMatchObject({ requests: 2, inputTokens: 110, outputTokens: 25, totalTokens: 135, meteredAiCredits: 2 });
  });

  it("leaves the cost out when none was metered, and has nothing before a shutdown", async () => {
    expect(await read([shutdown({ modelMetrics: { a: model(100, 20) } })])).not.toHaveProperty("meteredAiCredits");
    expect(await read([JSON.stringify({ type: "session.start", data: {} })])).toBeUndefined();
  });
});
