import { describe, expect, it, vi } from "vitest";
import type { AgentDecisionAnswer } from "../../agent-backend/types.js";
import { createTriggerDecisionGate } from "../decision.js";

const spec = { question: "Does this request a review?", notifyMessage: "Review requested." };
const current = { exitCode: 0, stdout: "Review requested", stderr: "" };
const answer = (p: number, tied = false): AgentDecisionAnswer => ({
  name: "route", kind: "choice", value: "continue", tied, confidence: 1,
  probabilities: [
    { value: "continue", probability: p },
    { value: "notify", probability: 1 - p },
    { value: "worker", probability: 0 },
  ],
});

describe("trigger decision fallback", () => {
  it.each([
    { name: "weak despite high confidence", result: answer(0.6), reason: "uncertain" },
    { name: "tie", result: answer(0.5, true), reason: "uncertain" },
    { name: "wrong question", result: { ...answer(1), name: "other" }, reason: "uncertain" },
    { name: "refusal", result: { name: "route", kind: "refused" } as const, reason: "refused" },
  ])("cannot silently settle a $name", async ({ result, reason }) => {
    const gate = createTriggerDecisionGate(async () => [result]);
    await expect(gate(spec, current)).resolves.toEqual({ route: "worker", reason });
  });

  it("does not send partial evidence or queue excess decisions behind a held RPC", async () => {
    let finish!: (answers: AgentDecisionAnswer[]) => void;
    const pending = new Promise<AgentDecisionAnswer[]>(resolve => { finish = resolve; });
    const ask = vi.fn(() => pending);
    const gate = createTriggerDecisionGate(ask);
    await expect(gate(spec, { ...current, stdout: "x".repeat(20_000) })).resolves.toMatchObject({ reason: "evidence" });
    const first = gate(spec, current);
    const second = gate(spec, current);
    await expect(gate(spec, current)).resolves.toEqual({ route: "worker", reason: "busy" });
    expect(ask).toHaveBeenCalledTimes(2);
    finish([answer(1)]);
    await Promise.all([first, second]);
    await expect(gate(spec, current)).resolves.toEqual({ route: "continue" });
  });
});
