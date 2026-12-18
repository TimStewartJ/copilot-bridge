import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReactDomHarness, type Act } from "../../test-react-harness";
import {
  getDistanceFromBottom,
  getMaxScrollTop,
  getSafeScrollTop,
  useChatScroll,
} from "./useChatScroll";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function stubResizeObserver() {
  const callbacks: Array<() => void> = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { callbacks.push(callback); }
    observe() {}
    disconnect() {}
  });
  return { notifyAll: () => { for (const callback of callbacks) callback(); } };
}

function setGeometry(el: HTMLElement, geometry: { scrollHeight: number; clientHeight: number; scrollTop: number }) {
  Object.defineProperties(el, {
    scrollHeight: { configurable: true, value: geometry.scrollHeight },
    clientHeight: { configurable: true, value: geometry.clientHeight },
    scrollTop: { configurable: true, writable: true, value: geometry.scrollTop },
  });
}

async function withScroll(
  run: (helpers: {
    get: () => ReturnType<typeof useChatScroll>;
    scroller: HTMLDivElement;
    notifyResize: () => void;
    act: Act;
  }) => Promise<void>,
  options: { followTail?: boolean; disabled?: boolean } = {},
) {
  const resizes = stubResizeObserver();
  const harness = await createReactDomHarness();
  let value!: ReturnType<typeof useChatScroll>;
  function Probe() {
    value = useChatScroll({
      followTail: options.followTail ?? false,
      disabled: options.disabled ?? false,
      isTouching: () => false,
    });
    return createElement(
      "div",
      { ref: value.observeTail },
      createElement("div", { ref: value.contentRef }),
    );
  }
  try {
    await harness.render(createElement(Probe));
    const scroller = value.scrollContainerRef.current;
    if (!scroller) throw new Error("Scroll test did not mount its scroller");
    setGeometry(scroller, { scrollHeight: 1_000, clientHeight: 200, scrollTop: 800 });
    await run({
      get: () => value,
      scroller,
      notifyResize: resizes.notifyAll,
      act: harness.act,
    });
  } finally {
    await harness.cleanup();
  }
}

describe("chat scrolling", () => {
  it("detaches on reader intent, keeps jump visibility current on growth, and follows after jump", async () => {
    await withScroll(async ({ get, scroller, notifyResize, act }) => {
      setGeometry(scroller, { scrollHeight: 1_000, clientHeight: 200, scrollTop: 780 });
      await act(async () => get().detach());
      expect(get().modeRef.current.kind).toBe("detached");
      expect(get().showJumpToLatest).toBe(false);

      // Content grows while detached without any scroll event; jump button must appear.
      setGeometry(scroller, { scrollHeight: 1_120, clientHeight: 200, scrollTop: 780 });
      await act(async () => notifyResize());
      expect(scroller.scrollTop).toBe(780);
      expect(get().showJumpToLatest).toBe(true);

      // Jumping to bottom on a tall reply ignores re-parking on that reply for subsequent growth.
      const replyEl = document.createElement("div");
      replyEl.getBoundingClientRect = () => ({ top: -300, bottom: 300, left: 0, right: 0, width: 0, height: 600, x: 0, y: -300, toJSON: () => ({}) });
      scroller.getBoundingClientRect = () => ({ top: 0, bottom: 200, left: 0, right: 0, width: 0, height: 200, x: 0, y: 0, toJSON: () => ({}) });
      get().messageElementRefs.current.set("live-1", replyEl);
      get().parkCandidateKeyRef.current = "live-1";
      get().latestAssistantKeyRef.current = "live-1";

      await act(async () => get().jumpToLatest());
      expect(scroller.scrollTop).toBe(920);
      expect(get().showJumpToLatest).toBe(false);

      setGeometry(scroller, { scrollHeight: 1_300, clientHeight: 200, scrollTop: 920 });
      await act(async () => get().syncScroll());
      expect(scroller.scrollTop).toBe(1_100);
      expect(get().modeRef.current).toEqual({ kind: "following", ignoreParkKey: "live-1" });
    });
  });

  it("pins bottom on container resize and visualViewport resize, ignoring pinch zoom", async () => {
    const viewportListeners: Array<() => void> = [];
    const viewport = {
      scale: 1,
      addEventListener: (_type: string, listener: () => void) => { viewportListeners.push(listener); },
      removeEventListener: () => {},
    };
    const resizes = stubResizeObserver();
    const harness = await createReactDomHarness();
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
    let hook!: ReturnType<typeof useChatScroll>;
    function ViewportProbe() {
      hook = useChatScroll({ followTail: false, disabled: false, isTouching: () => false });
      return createElement("div", { ref: hook.observeTail }, createElement("div", { ref: hook.contentRef }));
    }
    try {
      await harness.render(createElement(ViewportProbe));
      const el = hook.scrollContainerRef.current!;
      setGeometry(el, { scrollHeight: 1_000, clientHeight: 200, scrollTop: 800 });

      // Composer shrinks scroller height in normal chat; ResizeObserver keeps bottom pinned.
      setGeometry(el, { scrollHeight: 1_000, clientHeight: 120, scrollTop: 800 });
      await harness.act(async () => resizes.notifyAll());
      expect(el.scrollTop).toBe(880);

      // Pinch-zoom visualViewport resize is ignored; virtual-keyboard resize pins bottom.
      setGeometry(el, { scrollHeight: 1_000, clientHeight: 100, scrollTop: 880 });
      viewport.scale = 1.5;
      await harness.act(async () => { for (const fn of viewportListeners) fn(); });
      expect(el.scrollTop).toBe(880);

      viewport.scale = 1;
      await harness.act(async () => { for (const fn of viewportListeners) fn(); });
      expect(el.scrollTop).toBe(900);
    } finally {
      await harness.cleanup();
    }
  });

  it("preserves baseline across subpixel deltas so cumulative upward scrolls still detach", async () => {
    await withScroll(async ({ get, scroller, act }) => {
      get().setScrollTop(scroller, 800);
      scroller.scrollTop = 799.7;
      await act(async () => { expect(get().processScrollEvent()).toBeNull(); });
      expect(get().lastScrollTopRef.current).toBe(800);

      scroller.scrollTop = 794;
      await act(async () => { expect(get().processScrollEvent()).not.toBeNull(); });
      expect(get().modeRef.current.kind).toBe("detached");
    });
  });

  it("keeps scroll arithmetic finite for incomplete layout measurements", async () => {
    await withScroll(async ({ scroller }) => {
      scroller.scrollTop = Number.NaN;
      Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: Number.NaN });
      expect(getSafeScrollTop(scroller)).toBe(0);
      expect(getMaxScrollTop(scroller)).toBe(0);
      expect(getDistanceFromBottom(scroller)).toBe(0);
    });
  });
});
