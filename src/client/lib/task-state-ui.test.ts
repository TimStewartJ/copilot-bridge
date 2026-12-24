import { describe, expect, it } from "vitest";
import type { TaskOverviewRow } from "../../shared/task-overview";
import { finishPatches, needsYouCount, setAsideAttention, stateBadge } from "./task-state-ui";

const NOW = new Date("2026-09-22T12:00:00Z");
const row = (overrides: Partial<TaskOverviewRow> = {}): TaskOverviewRow => ({ id: "t", title: "Task", kind: "task", muted: false, deferred: false,
  state: "up_next", reasons: [], staleWait: false, idleDays: 10, busyCount: 0, stalledCount: 0, inputCount: 0, automationCount: 0, order: 0, ...overrides });

describe("task state wording", () => {
  it("picks the single most useful badge", () => {
    expect(stateBadge(row({ inputCount: 1, busyCount: 1 }), NOW)).toEqual({ label: "Answer needed", tone: "warning" });
    expect(stateBadge(row({ busyCount: 1 }), NOW)).toEqual({ label: "Agent working", tone: "info" });
    expect(stateBadge(row({ state: "set_aside", muted: true }), NOW)).toEqual({ label: "Muted", tone: "neutral" });
    // Surfaced for its date alone, a muted task does not speak for the conversations it silences.
    expect(stateBadge(row({ state: "needs_you", reasons: ["revisit"], muted: true, inputCount: 1, stalledCount: 1, nextTouchAt: "2026-09-21T12:00:00Z" }), NOW))
      .toMatchObject({ label: expect.stringMatching(/^Revisit · /), tone: "warning" });
    expect(stateBadge(row({ state: "gone_quiet" }), NOW)).toEqual({ label: "Quiet", tone: "neutral" });
    expect(stateBadge(row(), NOW)).toBeNull();
  });
});

describe("finishing a task", () => {
  it("undoes finishing by restoring every field completion clears", () => {
    const prior = row({ deferred: true, nextAction: "Draft", waitingOn: "Sam", nextTouchAt: "2026-01-01T00:00:00.000Z" });
    expect(finishPatches(prior)).toEqual({ apply: { completionAction: "complete-and-archive" },
      undo: { status: "active", deferred: true, nextAction: "Draft", waitingOn: "Sam", nextTouchAt: "2026-01-01T00:00:00.000Z" } });
    expect(finishPatches(row()).undo).toMatchObject({ nextAction: null, waitingOn: null, nextTouchAt: null, deferred: false });
  });
});

describe("set-aside tasks that still need the user", () => {
  it("names only set-aside tasks in Needs you, with their reason", () => {
    const rows = [
      row({ id: "asks", state: "needs_you", reasons: ["question"], inputCount: 1, deferred: true }),
      row({ id: "due", state: "needs_you", reasons: ["revisit"], nextTouchAt: "2026-09-20T00:00:00.000Z", deferred: true }),
      row({ id: "working", state: "needs_you", reasons: ["stalled"], stalledCount: 1 }),
      row({ id: "resting", state: "set_aside", deferred: true }),
    ];
    const result = setAsideAttention(rows, new Set(["asks", "due", "resting"]), NOW);
    expect([...result.keys()]).toEqual(["asks", "due"]);
    expect(result.get("asks")).toBe("Answer needed");
    expect(result.get("due")).toMatch(/^Revisit · /);
    expect(needsYouCount(1)).toBe("1 needs you");
    expect(needsYouCount(2)).toBe("2 need you");
  });
});
