import { describe, expect, it } from "vitest";
import { formatUsageCredits, formatUsageNumber, formatUsageUsd } from "./usage-presentation";

describe("usage presentation", () => {
  it("separates a recorded zero from missing and invalid cost", () => {
    expect(formatUsageUsd(0)).toBe("$0.00");
    expect(formatUsageUsd(null)).toBe("Not recorded");
    expect(formatUsageUsd(undefined)).toBe("Not recorded");
    expect(formatUsageUsd(Number.NaN)).toBe("Unavailable");
    expect(formatUsageUsd(-1)).toBe("Unavailable");
  });

  it("retains small positive costs and credits instead of rounding them to zero", () => {
    expect(formatUsageUsd(0.0025)).toBe("$0.0025");
    expect(formatUsageUsd(0.0000001)).toBe("<$0.000001");
    expect(formatUsageUsd(32.75)).toBe("$32.75");
    expect(formatUsageCredits(0.0025)).toBe("0.0025");
    expect(formatUsageCredits(0.00001)).toBe("<0.0001");
    expect(formatUsageCredits(3275)).toBe("3,275");
    expect(formatUsageCredits(0)).toBe("0");
    expect(formatUsageCredits(null)).toBe("Not recorded");
    expect(formatUsageCredits(-1)).toBe("Unavailable");
    expect(formatUsageNumber(1234)).toBe("1,234");
  });
});
