import { describe, expect, it } from "vitest";
import { checkCommandLabel, describeCron, triggerCycleProgress } from "./trigger-presentation";

describe("describeCron", () => {
  it("says the common schedules in words and leaves the rest to be read as cron", () => {
    expect(describeCron("45 8 * * *")).toBe("Daily at 8:45 AM");
    expect(describeCron("0 8 * * 1")).toBe("Mondays at 8:00 AM");
    expect(describeCron("0 8 * * 1-5")).toBe("Weekdays at 8:00 AM");
    expect(describeCron("0 18 * * 0,6")).toBe("Weekends at 6:00 PM");
    expect(describeCron("0 0 * * 2,4")).toBe("Tuesdays, Thursdays at 12:00 AM");
    expect(describeCron("*/15 * * * *")).toBe("Every 15 min");
    expect(describeCron("0 */2 * * *")).toBe("Every 2 h");
    expect(describeCron("*/45 * * * *")).toBeNull();
    expect(describeCron("0 */5 * * *")).toBeNull();
    expect(describeCron("30 */2 * * *")).toBeNull();
    expect(describeCron("0 9 1 * *")).toBe("Monthly on day 1 at 9:00 AM");
    expect(describeCron("25 1,4,7,10,13,16,19,22 * * *")).toBe("8 times a day at :25");
    expect(describeCron("0 9,17 * * *")).toBe("Daily at 9:00 AM and 5:00 PM");
    expect(describeCron("0 9 * 1 *")).toBeNull();
    expect(describeCron("0 9-17 * * *")).toBeNull();
    expect(describeCron("0 8 * * MON")).toBeNull();
  });
});

describe("checkCommandLabel", () => {
  it("names the script rather than its interpreter or folder, and stops before long flags", () => {
    expect(checkCommandLabel(["/home/user/bin/watch_mail.sh"])).toBe("watch_mail.sh");
    expect(checkCommandLabel(["python3", "/srv/checks/payments.py", "--since", "1h"])).toBe("payments.py");
    expect(checkCommandLabel(["C:\\tools\\gh", "pr", "view", "1438", "-R", "owner/repo", "--json", "state"])).toBe("gh pr view 1438 -R owner/repo");
    expect(checkCommandLabel(["gh", "run", "view", "12345678901234567890123456789"])).toBe("gh run view …");
  });
});

describe("triggerCycleProgress", () => {
  const now = Date.parse("2026-09-01T12:00:00.000Z");
  const base = { status: "active" as const, runNow: false };

  it("measures an interval trigger's wait from its interval, not from its last run", () => {
    const nextRunAt = new Date(now + 5 * 60_000).toISOString();
    expect(triggerCycleProgress({ ...base, when: { kind: "every", seconds: 20 * 60 }, nextRunAt }, now)).toBeCloseTo(0.75);
  });

  it("has no bar for a cron, a paused trigger or an overdue one past full", () => {
    const nextRunAt = new Date(now + 60_000).toISOString();
    expect(triggerCycleProgress({ ...base, when: { kind: "cron", cron: "0 8 * * *", timezone: "UTC" }, nextRunAt }, now)).toBeNull();
    expect(triggerCycleProgress({ ...base, status: "paused", when: { kind: "every", seconds: 600 }, nextRunAt }, now)).toBeNull();
    expect(triggerCycleProgress({ ...base, when: { kind: "every", seconds: 600 }, nextRunAt: new Date(now - 60_000).toISOString() }, now)).toBe(1);
  });
});
