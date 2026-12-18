import { SCROLL_REST_MS, type ScrollActivity } from "./TranscriptViewport";

/** Reader's scroll relationship to the transcript tail. */
export type ScrollMode =
  | { kind: "following"; ignoreParkKey: string | null }
  | { kind: "parked"; anchorKey: string; origin: "load" | "live" }
  | { kind: "detached" };

/** Inputs used to update scroll mode on a non-programmatic scroll event. */
export interface UserScrollDecisionInput {
  mode: ScrollMode;
  previousScrollTop: number;
  scrollTop: number;
  distanceFromBottom: number;
  bottomEpsilonPx: number;
  reengageThresholdPx: number;
  parkedTop: number | null;
  parkThresholdPx: number;
  latestAssistantKey: string | null;
  latestAssistantTop: number | null;
}

/** Scroll anchoring fires scroll events holding a parked reply; that isn't the reader moving. */
export function isHeldOnParkedReply(parkedTop: number | null, scrollTop: number, thresholdPx: number): boolean {
  return parkedTop != null && Math.abs(parkedTop - scrollTop) <= thresholdPx;
}

/** Upward scrolls past epsilon detach; scrolling down near bottom re-engages. */
export function resolveUserScrollMode(input: UserScrollDecisionInput): ScrollMode {
  const {
    mode,
    previousScrollTop,
    scrollTop,
    distanceFromBottom,
    bottomEpsilonPx,
    reengageThresholdPx,
    parkedTop,
    parkThresholdPx,
    latestAssistantKey,
    latestAssistantTop,
  } = input;

  if (mode.kind === "parked" && isHeldOnParkedReply(parkedTop, scrollTop, parkThresholdPx)) {
    return mode;
  }

  if (scrollTop < previousScrollTop) {
    if (distanceFromBottom <= bottomEpsilonPx) return mode;
    return { kind: "detached" };
  }

  if (distanceFromBottom <= reengageThresholdPx) {
    const pastAssistantTop = latestAssistantKey != null
      && latestAssistantTop != null
      && scrollTop > latestAssistantTop + parkThresholdPx;
    return {
      kind: "following",
      ignoreParkKey: pastAssistantTop ? latestAssistantKey : null,
    };
  }

  return { kind: "detached" };
}

/** Shows the jump control whenever the reader is not following and content sits below. */
export function shouldShowJumpToLatest(
  mode: ScrollMode,
  distanceFromBottom: number,
  thresholdPx: number,
): boolean {
  return mode.kind !== "following" && distanceFromBottom > thresholdPx;
}

/** Intentional upward wheel/trackpad gesture (ignores pinch-zoom, horizontal, and micro-jitter). */
export function isUpwardWheelIntent(
  event: { deltaY?: number; deltaX?: number; ctrlKey?: boolean } | undefined,
  scrollTop: number,
): boolean {
  if (!event || event.ctrlKey || scrollTop <= 0) return false;
  const dy = typeof event.deltaY === "number" ? event.deltaY : 0;
  const dx = typeof event.deltaX === "number" ? event.deltaX : 0;
  return dy <= -4 && Math.abs(dy) >= Math.abs(dx);
}

/** Only when moving up within a screen of the top (chats open there); failures wait for Retry. */
export function shouldPrefetchOlderPage({ previousScrollTop, scrollTop, clientHeight, loadFailed }: {
  previousScrollTop: number;
  scrollTop: number;
  clientHeight: number;
  loadFailed: boolean;
}): boolean {
  return scrollTop < previousScrollTop && !loadFailed && scrollTop < clientHeight;
}

/** Unscrollable or parked at top: no scroll event can ask, so keep filling. Unlaid-out: no. */
export function shouldFillFromTop({ clientHeight, maxScrollTop, scrollTop }: {
  clientHeight: number;
  maxScrollTop: number;
  scrollTop: number;
}): boolean {
  if (!(clientHeight > 0)) return false;
  return !(maxScrollTop > 0 && scrollTop > 0);
}

/** The reader is neither touching the transcript nor has scrolled it within the last moment. */
export function isTranscriptAtRest({ movedAt, touching }: ScrollActivity, now: number): boolean {
  return !touching && now - movedAt >= SCROLL_REST_MS;
}
