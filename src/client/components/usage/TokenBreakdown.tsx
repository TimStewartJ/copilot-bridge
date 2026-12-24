import { Field, FieldList } from "../../design/primitives";
import { formatUsageNumber } from "../../lib/usage-presentation";

interface TokenBreakdownProps {
  totals: {
    inputTokens?: number;
    uncachedInputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    outputTokens?: number;
    reasoningTokens?: number;
    requests?: number;
  };
}

/** Token counts by kind; counters the SDK did not report are left out. */
export default function TokenBreakdown({ totals }: TokenBreakdownProps) {
  const values = [
    { label: "Input", value: totals.inputTokens },
    { label: "Uncached input", value: totals.uncachedInputTokens },
    { label: "Cache read", value: totals.cacheReadTokens },
    { label: "Cache write", value: totals.cacheWriteTokens },
    { label: "Output", value: totals.outputTokens },
    { label: "Reasoning", value: totals.reasoningTokens },
    { label: "Requests", value: totals.requests },
  ];

  return (
    <FieldList>
      {values.map(({ label, value }) => value === undefined ? null : (
        <Field key={label} label={label}>
          <span className="tabular-nums">{formatUsageNumber(value)}</span>
          {label === "Reasoning" && <span className="ml-2 text-xs text-text-secondary">included in output</span>}
        </Field>
      ))}
    </FieldList>
  );
}
