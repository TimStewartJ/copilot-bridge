import { describe, expect, it } from "vitest";
import {
  isHeldOnParkedReply,
  isTranscriptAtRest,
  isUpwardWheelIntent,
  resolveUserScrollMode,
  shouldFillFromTop,
  shouldPrefetchOlderPage,
  shouldShowJumpToLatest,
  type ScrollMode,
} from "./transcript-scroll-policy";

describe("shouldPrefetchOlderPage", () => {
  const screen = { clientHeight: 600, loadFailed: false };

  it.each([
    { label: "moving up to exactly a screen from the top", previousScrollTop: 900, scrollTop: 600, expected: false },
    // A long reply under a collapsed run opens with the reader almost at the top of what is loaded.
    { label: "reading down from near the top", previousScrollTop: 90, scrollTop: 300, expected: false },
    { label: "an event that did not move", previousScrollTop: 250, scrollTop: 250, expected: false },
  ])("$label: $expected", ({ previousScrollTop, scrollTop, expected }) => {
    expect(shouldPrefetchOlderPage({ ...screen, previousScrollTop, scrollTop })).toBe(expected);
  });

});

describe("shouldFillFromTop", () => {
  it.each([
    { label: "a window too short to scroll", clientHeight: 600, maxScrollTop: 0, scrollTop: 0, expected: true },
    { label: "a reader below the top", clientHeight: 600, maxScrollTop: 400, scrollTop: 1, expected: false },
    { label: "a scroller not laid out yet", clientHeight: 0, maxScrollTop: 0, scrollTop: 0, expected: false },
  ])("$label: $expected", ({ expected, ...geometry }) => {
    expect(shouldFillFromTop(geometry)).toBe(expected);
  });
});

describe("isHeldOnParkedReply", () => {
  it.each([
    { label: "nothing parked", parkedTop: null, scrollTop: 400, expected: false },
    { label: "within the threshold above", parkedTop: 408, scrollTop: 400, expected: true },
    { label: "within the threshold below", parkedTop: 392, scrollTop: 400, expected: true },
    { label: "moved off the reply", parkedTop: 409, scrollTop: 400, expected: false },
  ])("$label: $expected", ({ parkedTop, scrollTop, expected }) => {
    expect(isHeldOnParkedReply(parkedTop, scrollTop, 8)).toBe(expected);
  });
});

describe("resolveUserScrollMode", () => {
  const base = {
    bottomEpsilonPx: 4,
    reengageThresholdPx: 48,
    parkedTop: null as number | null,
    parkThresholdPx: 8,
    latestAssistantKey: "reply-1" as string | null,
    latestAssistantTop: 600 as number | null,
  };

  it.each<{ label: string; mode: ScrollMode; previousScrollTop: number; scrollTop: number; distanceFromBottom: number; parkedTop?: number | null; expected: ScrollMode }>([
    {
      label: "scrolling up even within re-engage distance detaches immediately",
      mode: { kind: "following", ignoreParkKey: null },
      previousScrollTop: 1000,
      scrollTop: 970,
      distanceFromBottom: 30,
      expected: { kind: "detached" },
    },
    {
      label: "browser downward clamp at bottom keeps following",
      mode: { kind: "following", ignoreParkKey: null },
      previousScrollTop: 1000,
      scrollTop: 940,
      distanceFromBottom: 2,
      expected: { kind: "following", ignoreParkKey: null },
    },
    {
      label: "scrolling down to bottom past a tall reply re-engages and ignores parking on it",
      mode: { kind: "detached" },
      previousScrollTop: 800,
      scrollTop: 970,
      distanceFromBottom: 30,
      expected: { kind: "following", ignoreParkKey: "reply-1" },
    },
    {
      label: "scrolling down partway into a parked reply detaches",
      mode: { kind: "parked", anchorKey: "reply-1", origin: "load" },
      previousScrollTop: 600,
      scrollTop: 750,
      distanceFromBottom: 250,
      parkedTop: 600,
      expected: { kind: "detached" },
    },
    {
      label: "browser scroll anchoring holding a parked reply preserves parked state",
      mode: { kind: "parked", anchorKey: "reply-1", origin: "load" },
      previousScrollTop: 600,
      scrollTop: 900,
      distanceFromBottom: 500,
      parkedTop: 900,
      expected: { kind: "parked", anchorKey: "reply-1", origin: "load" },
    },
  ])("$label", ({ expected, ...input }) => {
    expect(resolveUserScrollMode({ ...base, ...input })).toEqual(expected);
  });
});

describe("shouldShowJumpToLatest", () => {
  it.each<{ label: string; mode: ScrollMode; distance: number; expected: boolean }>([
    { label: "following never shows jump", mode: { kind: "following", ignoreParkKey: null }, distance: 500, expected: false },
    { label: "detached beyond threshold shows jump", mode: { kind: "detached" }, distance: 49, expected: true },
    { label: "detached within threshold hides jump", mode: { kind: "detached" }, distance: 48, expected: false },
    { label: "parked with content below fold shows jump", mode: { kind: "parked", anchorKey: "a", origin: "live" }, distance: 120, expected: true },
  ])("$label: $expected", ({ mode, distance, expected }) => {
    expect(shouldShowJumpToLatest(mode, distance, 48)).toBe(expected);
  });
});

describe("isUpwardWheelIntent", () => {
  it.each([
    { label: "intentional upward wheel", event: { deltaY: -12, deltaX: 0, ctrlKey: false }, scrollTop: 50, expected: true },
    { label: "downward wheel", event: { deltaY: 12, deltaX: 0, ctrlKey: false }, scrollTop: 50, expected: false },
    { label: "pinch zoom", event: { deltaY: -12, deltaX: 0, ctrlKey: true }, scrollTop: 50, expected: false },
    { label: "mostly horizontal scroll", event: { deltaY: -6, deltaX: -20, ctrlKey: false }, scrollTop: 50, expected: false },
    { label: "trackpad micro-jitter", event: { deltaY: -2, deltaX: 0, ctrlKey: false }, scrollTop: 50, expected: false },
    { label: "already at top", event: { deltaY: -20, deltaX: 0, ctrlKey: false }, scrollTop: 0, expected: false },
  ])("$label: $expected", ({ event, scrollTop, expected }) => {
    expect(isUpwardWheelIntent(event, scrollTop)).toBe(expected);
  });
});

describe("isTranscriptAtRest", () => {
  it.each([
    { label: "one moment short of rest", movedAt: 1_000, touching: false, now: 1_119, expected: false },
    { label: "a full moment after moving", movedAt: 1_000, touching: false, now: 1_120, expected: true },
    { label: "a finger resting on it", movedAt: 0, touching: true, now: 10_000, expected: false },
  ])("$label: $expected", ({ movedAt, touching, now, expected }) => {
    expect(isTranscriptAtRest({ movedAt, touching }, now)).toBe(expected);
  });
});
