import { useCallback, useEffect, useRef, useState } from "react";
import {
  isHeldOnParkedReply,
  resolveUserScrollMode,
  shouldShowJumpToLatest,
  type ScrollMode,
} from "./transcript-scroll-policy";

export const REENGAGE_BOTTOM_THRESHOLD_PX = 48;
export const TAIL_THRESHOLD_PX = 4;
export const BOTTOM_EPSILON_PX = 4;
export const LATEST_MESSAGE_TOP_THRESHOLD_PX = 8;
const SUBPIXEL_SCROLL_DELTA_PX = 0.5;

export function getSafeScrollTop(el: HTMLElement): number {
  return Number.isFinite(el.scrollTop) ? el.scrollTop : 0;
}

export function getMaxScrollTop(el: HTMLElement): number {
  const scrollHeight = Number.isFinite(el.scrollHeight) ? el.scrollHeight : 0;
  const clientHeight = Number.isFinite(el.clientHeight) ? el.clientHeight : 0;
  return Math.max(0, scrollHeight - clientHeight);
}

export function getDistanceFromBottom(el: HTMLElement): number {
  return Math.max(0, getMaxScrollTop(el) - getSafeScrollTop(el));
}

/** Configuration synced into the unified chat scroll controller on each render. */
export interface ChatScrollOptions {
  followTail: boolean;
  disabled: boolean;
  isTouching: () => boolean;
}

/** Owns tail-following, assistant-top parking, and resize pinning in one state machine. */
export function useChatScroll(options: ChatScrollOptions) {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const messageElementRefs = useRef(new Map<string, HTMLDivElement>());
  const modeRef = useRef<ScrollMode>({ kind: "following", ignoreParkKey: null });
  const lastScrollTopRef = useRef(0);
  const [isFollowing, setIsFollowing] = useState(true);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);

  // Refs keep the ResizeObserver and visualViewport listeners stable across renders.
  const followTailRef = useRef(options.followTail);
  followTailRef.current = options.followTail;
  const disabledRef = useRef(options.disabled);
  disabledRef.current = options.disabled;
  const parkCandidateKeyRef = useRef<string | null>(null);
  const latestAssistantKeyRef = useRef<string | null>(null);
  const isTouchingRef = useRef(options.isTouching);
  isTouchingRef.current = options.isTouching;

  const setMode = useCallback((next: ScrollMode) => {
    modeRef.current = next;
    setIsFollowing(next.kind === "following");
  }, []);

  // Record the browser's post-write scrollTop so its async scroll event is recognized as ours.
  const setScrollTop = useCallback((el: HTMLElement, top: number) => {
    el.scrollTop = top;
    lastScrollTopRef.current = getSafeScrollTop(el);
  }, []);

  const getMessageTopWithinScroller = useCallback((key: string): number | null => {
    const scroller = scrollContainerRef.current;
    const message = messageElementRefs.current.get(key);
    if (!scroller || !message) return null;
    const scrollerRect = scroller.getBoundingClientRect();
    const messageRect = message.getBoundingClientRect();
    return messageRect.top - scrollerRect.top + getSafeScrollTop(scroller);
  }, []);

  const getThreshold = useCallback(
    () => (followTailRef.current ? TAIL_THRESHOLD_PX : REENGAGE_BOTTOM_THRESHOLD_PX),
    [],
  );

  const refreshJumpVisibility = useCallback((el?: HTMLElement | null) => {
    const target = el ?? scrollContainerRef.current;
    if (!target || disabledRef.current || !target.clientHeight) return;
    setShowJumpToLatest(shouldShowJumpToLatest(modeRef.current, getDistanceFromBottom(target), getThreshold()));
  }, [getThreshold]);

  /** Applies follow/park rules synchronously and always refreshes jump-button visibility. */
  const syncScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el || disabledRef.current || !el.clientHeight) return;
    if (modeRef.current.kind !== "following") {
      refreshJumpVisibility(el);
      return;
    }
    if (isTouchingRef.current()) return;
    // A shrinking row may have clamped scrollTop; record it so its late event is a no-op.
    const top = getSafeScrollTop(el);
    lastScrollTopRef.current = top;
    const bottom = getMaxScrollTop(el);
    const candidate = followTailRef.current ? null : parkCandidateKeyRef.current;
    if (candidate && modeRef.current.ignoreParkKey !== candidate) {
      const anchorTop = getMessageTopWithinScroller(candidate);
      const canPark = anchorTop != null
        && Number.isFinite(anchorTop)
        && bottom > 0
        && bottom >= anchorTop - LATEST_MESSAGE_TOP_THRESHOLD_PX;
      if (canPark) {
        if (top <= anchorTop + LATEST_MESSAGE_TOP_THRESHOLD_PX) {
          setScrollTop(el, Math.max(0, Math.min(bottom, anchorTop)));
          setMode({ kind: "parked", anchorKey: candidate, origin: "live" });
          refreshJumpVisibility(el);
          return;
        }
        // Reader is already below the start of this reply; follow its tail instead of rewinding.
        setMode({ kind: "following", ignoreParkKey: candidate });
      }
    }
    if (getDistanceFromBottom(el) > 0) {
      setScrollTop(el, bottom);
    }
    setShowJumpToLatest(false);
  }, [getMessageTopWithinScroller, refreshJumpVisibility, setMode, setScrollTop]);

  /** Explicit one-shot landing on an assistant message's top, ignoring stale scrollTop. */
  const landOnAnchor = useCallback((anchorKey: string | null, origin: "load" | "live" = "load") => {
    const el = scrollContainerRef.current;
    if (!el || disabledRef.current || !el.clientHeight) return;
    const bottom = getMaxScrollTop(el);
    setScrollTop(el, bottom);
    if (!followTailRef.current && anchorKey) {
      const anchorTop = getMessageTopWithinScroller(anchorKey);
      const canPark = anchorTop != null
        && Number.isFinite(anchorTop)
        && bottom > 0
        && bottom >= anchorTop - LATEST_MESSAGE_TOP_THRESHOLD_PX;
      if (canPark) {
        setScrollTop(el, Math.max(0, Math.min(bottom, anchorTop)));
        setMode({ kind: "parked", anchorKey, origin });
        refreshJumpVisibility(el);
        return;
      }
    }
    setMode({ kind: "following", ignoreParkKey: null });
    setShowJumpToLatest(false);
  }, [getMessageTopWithinScroller, refreshJumpVisibility, setMode, setScrollTop]);

  /** Jumps directly to the bottom and keeps following even across a tall streaming reply. */
  const jumpToLatest = useCallback((ignoreParkKey: string | null = latestAssistantKeyRef.current) => {
    setMode({ kind: "following", ignoreParkKey: followTailRef.current ? null : ignoreParkKey });
    setShowJumpToLatest(false);
    const el = scrollContainerRef.current;
    if (el && !disabledRef.current && el.clientHeight) {
      setScrollTop(el, getMaxScrollTop(el));
    }
  }, [setMode, setScrollTop]);

  /** Re-engages following for fresh local work (sending, resending, or retrying). */
  const resumeFollowing = useCallback(() => {
    setMode({ kind: "following", ignoreParkKey: null });
    setShowJumpToLatest(false);
    const el = scrollContainerRef.current;
    if (el && !disabledRef.current && el.clientHeight) {
      setScrollTop(el, getMaxScrollTop(el));
    }
  }, [setMode, setScrollTop]);

  /** Detaches following when the reader explicitly scrolls away or inspects earlier work. */
  const detach = useCallback(() => {
    setMode({ kind: "detached" });
    refreshJumpVisibility();
  }, [refreshJumpVisibility, setMode]);

  /** Resets mode and baseline atomically on session navigation. */
  const resetForNavigation = useCallback((following = true) => {
    lastScrollTopRef.current = 0;
    setMode(following ? { kind: "following", ignoreParkKey: null } : { kind: "detached" });
    setShowJumpToLatest(false);
  }, [setMode]);

  /** Processes a DOM scroll event; returns previous/current positions when movement occurred. */
  const processScrollEvent = useCallback((): {
    previousTop: number;
    top: number;
    heldOnPark: boolean;
  } | null => {
    const el = scrollContainerRef.current;
    if (!el || disabledRef.current || !el.clientHeight) return null;
    const top = getSafeScrollTop(el);
    const previousTop = lastScrollTopRef.current;
    // Leave previousTop unchanged on subpixel jitter so cumulative movement still registers.
    if (Math.abs(top - previousTop) < SUBPIXEL_SCROLL_DELTA_PX) return null;
    lastScrollTopRef.current = top;

    const currentMode = modeRef.current;
    const parkedTop = currentMode.kind === "parked"
      ? getMessageTopWithinScroller(currentMode.anchorKey)
      : null;
    const latestAssistantKey = latestAssistantKeyRef.current;
    const latestAssistantTop = latestAssistantKey
      ? getMessageTopWithinScroller(latestAssistantKey)
      : null;
    const threshold = getThreshold();
    const dist = getDistanceFromBottom(el);
    const nextMode = resolveUserScrollMode({
      mode: currentMode,
      previousScrollTop: previousTop,
      scrollTop: top,
      distanceFromBottom: dist,
      bottomEpsilonPx: BOTTOM_EPSILON_PX,
      reengageThresholdPx: threshold,
      parkedTop,
      parkThresholdPx: LATEST_MESSAGE_TOP_THRESHOLD_PX,
      latestAssistantKey,
      latestAssistantTop,
    });
    const heldOnPark = currentMode.kind === "parked"
      && nextMode === currentMode
      && isHeldOnParkedReply(parkedTop, top, LATEST_MESSAGE_TOP_THRESHOLD_PX);
    setMode(nextMode);
    setShowJumpToLatest(shouldShowJumpToLatest(nextMode, dist, threshold));
    return { previousTop, top, heldOnPark };
  }, [getMessageTopWithinScroller, getThreshold, setMode]);

  // Observe scroller and content in non-historical views (composer, keyboard, async layout).
  const observeTail = useCallback((el: HTMLDivElement | null) => {
    scrollContainerRef.current = el;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      syncScroll();
    });
    observer.observe(el);
    if (contentRef.current) observer.observe(contentRef.current);
    return () => {
      observer.disconnect();
      scrollContainerRef.current = null;
    };
  }, [syncScroll]);

  useEffect(() => {
    const viewport = typeof window !== "undefined" ? window.visualViewport : null;
    if (!viewport) return;
    const onResize = () => {
      if (viewport.scale > 1.01) return;
      syncScroll();
    };
    viewport.addEventListener("resize", onResize);
    return () => viewport.removeEventListener("resize", onResize);
  }, [syncScroll]);

  return {
    scrollContainerRef,
    contentRef,
    observeTail,
    modeRef,
    setMode,
    isFollowing,
    parkCandidateKeyRef,
    latestAssistantKeyRef,
    messageElementRefs,
    lastScrollTopRef,
    showJumpToLatest,
    setShowJumpToLatest,
    setScrollTop,
    getMessageTopWithinScroller,
    getThreshold,
    refreshJumpVisibility,
    syncScroll,
    landOnAnchor,
    jumpToLatest,
    resumeFollowing,
    detach,
    resetForNavigation,
    processScrollEvent,
  };
}
