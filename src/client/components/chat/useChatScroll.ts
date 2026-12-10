import { useCallback, useEffect, useRef, useState } from "react";
import { prefersReducedMotion } from "../../lib/motion";

export const FOLLOW_BOTTOM_THRESHOLD_PX = 96;
export const TAIL_THRESHOLD_PX = 1;
export const LATEST_MESSAGE_TOP_THRESHOLD_PX = 8;
const FOLLOW_SCROLL_EASE = 0.35;
const FOLLOW_SCROLL_SETTLE_PX = 1.5;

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

/** Owns live-tail following and programmatic movement; paging decides when entries change. */
export function useChatScroll(offerJump: boolean) {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const anchoredMessageKeyRef = useRef<string | null>(null);
  const messageElementRefs = useRef(new Map<string, HTMLDivElement>());
  const lastScrollTopRef = useRef(0);
  const followScrollFrameRef = useRef<number | null>(null);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);

  const cancelFollowScroll = useCallback(() => {
    if (followScrollFrameRef.current != null) {
      window.cancelAnimationFrame(followScrollFrameRef.current);
      followScrollFrameRef.current = null;
    }
  }, []);

  // The browser can round or clamp a write and report it several frames later.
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

  const scrollToLatest = useCallback((
    opts: { immediate?: boolean; force?: boolean; anchorKey?: string | null } = {},
  ) => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (opts.force) {
      stickToBottomRef.current = true;
      anchoredMessageKeyRef.current = null;
      setShowJumpToLatest(false);
    } else if (!stickToBottomRef.current) {
      return;
    }
    cancelFollowScroll();
    const immediate = opts.immediate || prefersReducedMotion();
    const anchorKey = opts.anchorKey ?? null;
    const step = () => {
      const top = getSafeScrollTop(el);
      const bottom = getMaxScrollTop(el);
      const anchorTop = anchorKey ? getMessageTopWithinScroller(anchorKey) : null;
      const canPark = anchorTop != null && Number.isFinite(anchorTop)
        && bottom > 0 && bottom >= anchorTop - LATEST_MESSAGE_TOP_THRESHOLD_PX;
      const target = canPark ? Math.max(0, Math.min(bottom, anchorTop)) : bottom;
      const delta = target - top;
      const nextTop = top + delta * FOLLOW_SCROLL_EASE;
      const atReply = canPark && nextTop >= anchorTop - LATEST_MESSAGE_TOP_THRESHOLD_PX;
      if (immediate || atReply || Math.abs(delta) <= FOLLOW_SCROLL_SETTLE_PX) {
        // A live reply can already start above the reader. Only navigation may rewind it.
        if (opts.force || !canPark || top <= anchorTop + LATEST_MESSAGE_TOP_THRESHOLD_PX) {
          setScrollTop(el, target);
        }
        followScrollFrameRef.current = null;
        anchoredMessageKeyRef.current = canPark ? anchorKey : null;
        setShowJumpToLatest(false);
        return;
      }
      anchoredMessageKeyRef.current = null;
      setScrollTop(el, nextTop);
      followScrollFrameRef.current = window.requestAnimationFrame(step);
    };
    if (immediate) step();
    else followScrollFrameRef.current = window.requestAnimationFrame(step);
  }, [cancelFollowScroll, getMessageTopWithinScroller, setScrollTop]);

  // Either the pane or its contents can resize without a new entry (zoom, wrapping, images).
  const observeTail = useCallback((el: HTMLDivElement | null) => {
    scrollContainerRef.current = el;
    if (!el || !contentRef.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (!stickToBottomRef.current || !el.clientHeight) return;
      // A shrinking row may already have clamped scrollTop; its event can arrive after regrowth.
      lastScrollTopRef.current = getSafeScrollTop(el);
      if (getDistanceFromBottom(el) > TAIL_THRESHOLD_PX) scrollToLatest({ immediate: true });
    });
    observer.observe(el);
    observer.observe(contentRef.current);
    return () => {
      observer.disconnect();
      scrollContainerRef.current = null;
    };
  }, [scrollToLatest]);

  const handleUserScrollIntent = useCallback(() => {
    cancelFollowScroll();
    stickToBottomRef.current = false;
    anchoredMessageKeyRef.current = null;
    if (offerJump) setShowJumpToLatest(true);
  }, [offerJump, cancelFollowScroll]);

  useEffect(() => cancelFollowScroll, [cancelFollowScroll]);

  return {
    scrollContainerRef, contentRef, observeTail, stickToBottomRef, anchoredMessageKeyRef,
    messageElementRefs, lastScrollTopRef, showJumpToLatest, setShowJumpToLatest,
    cancelFollowScroll, setScrollTop, getMessageTopWithinScroller, scrollToLatest, handleUserScrollIntent,
  };
}
