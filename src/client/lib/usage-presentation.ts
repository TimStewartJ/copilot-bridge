const NUMBER = new Intl.NumberFormat();
const CREDITS = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const SMALL_CREDITS = new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 });
const USD = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const SMALL_USD = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", minimumFractionDigits: 4, maximumFractionDigits: 6 });

export function formatUsageNumber(value: number): string {
  return Number.isFinite(value) && value >= 0 ? NUMBER.format(value) : "Unavailable";
}

/** "1 chat", "1,658 chats". */
export function formatUsageCount(value: number, noun: string): string {
  return `${formatUsageNumber(value)} ${value === 1 ? noun : `${noun}s`}`;
}

/** Missing metering is not a free run, and a small positive cost must not read as zero. */
export function formatUsageUsd(value: number | null | undefined): string {
  if (value == null) return "Not recorded";
  if (!Number.isFinite(value) || value < 0) return "Unavailable";
  if (value === 0 || value >= 0.01) return USD.format(value);
  return value < 0.000001 ? "<$0.000001" : SMALL_USD.format(value);
}

export function formatUsageCredits(value: number | null | undefined): string {
  if (value == null) return "Not recorded";
  if (!Number.isFinite(value) || value < 0) return "Unavailable";
  if (value === 0) return "0";
  if (value < 0.0001) return "<0.0001";
  return value < 1 ? SMALL_CREDITS.format(value) : CREDITS.format(value);
}
