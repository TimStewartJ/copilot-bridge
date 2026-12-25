import { describe, expect, it } from "vitest";
import { formatReturn, hideChoices, keepHiddenPlaces, splitHidden } from "./helm-hidden";

describe("hidden Multiview chats", () => {
  it("separates chats still out from ones whose time has come, soonest first", () => {
    const now = Date.parse("2026-09-18T10:00:00.000Z");
    const { hidden, returned } = splitHidden({
      late: "2026-09-20T10:00:00.000Z", soon: "2026-09-18T10:00:01.000Z", due: "2026-09-18T10:00:00.000Z",
    }, now);
    expect([...hidden.keys()]).toEqual(["soon", "late"]);
    expect([...returned.keys()]).toEqual(["due"]);
    expect(splitHidden(undefined, now).hidden.size).toBe(0);
  });

  it("offers one day first, and calendar times at the same local clock", () => {
    const now = new Date(2026, 11, 30, 22, 20);
    expect(hideChoices(now).map(({ label, at }) => [label, at.getMonth(), at.getDate(), at.getHours(), at.getMinutes()])).toEqual([
      ["1 day", 11, 31, 22, 20],
      ["3 hours", 11, 31, 1, 20],
      ["Tomorrow morning", 11, 31, 9, 0],
      ["3 days", 0, 2, 22, 20],
      ["1 week", 0, 6, 22, 20],
    ]);
  });

  it("names a weekday only while it cannot mean another week", () => {
    const now = new Date(2026, 8, 18, 10);
    const weekday = (date: Date) => date.toLocaleDateString(undefined, { weekday: "short" });
    const sixDays = new Date(2026, 8, 24, 23);
    const sevenDays = new Date(2026, 8, 25, 9);
    expect(formatReturn(sixDays, now)).toContain(weekday(sixDays));
    expect(formatReturn(sevenDays, now)).not.toContain(weekday(sevenDays));
  });

  it.each([
    ["first", ["h", "a", "b"], ["b", "a"], ["h", "b", "a"]],
    ["between and last", ["a", "h", "b", "i"], ["b", "a"], ["b", "h", "a", "i"]],
  ])("keeps a hidden chat's place when others swap: %s", (_name, sequence, next, expected) => {
    const hidden = new Map([["h", ""], ["i", ""]]);
    expect(keepHiddenPlaces(next, sequence, hidden)).toEqual(expected);
  });
});
