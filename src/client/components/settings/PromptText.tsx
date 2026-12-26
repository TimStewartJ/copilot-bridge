import { DS, cx } from "../../design/tokens";

/** Gives a DisclosureRow a full touch target on a phone. */
export const TOUCH_ROW = "[&>button]:min-h-10 md:[&>button]:min-h-7";

/** Text exactly as sent; it scrolls in its own box, so the box takes keyboard focus. */
export function ExactText({ label, text }: { label: string; text: string }) {
  return (
    <pre
      role="region"
      aria-label={label}
      tabIndex={0}
      className={cx(
        DS.surface.inset, DS.focus,
        "max-h-[70dvh] overflow-y-auto whitespace-pre-wrap p-3 font-mono text-xs leading-relaxed text-text-primary [overflow-wrap:anywhere]",
      )}
    >
      {text}
    </pre>
  );
}
