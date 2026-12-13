import { useCallback, useLayoutEffect, useRef } from "react";
import { prefersReducedMotion } from "../lib/motion";

function slotRect(frame: HTMLElement, id: string) {
  // Overflow's floating section has no box; its list row or phone tile does.
  const slots = frame.ownerDocument.querySelectorAll<HTMLElement>("[data-helm-slot]");
  for (const slot of slots) {
    if (slot.dataset.helmSlot !== id) continue;
    const rect = slot.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    const list = slot.closest(".overflow-y-auto")?.getBoundingClientRect();
    if (rect.bottom > Math.max(0, list?.top ?? 0) && rect.top < Math.min(window.innerHeight, list?.bottom ?? Infinity)) return rect;
  }
  return null;
}

function bounds(slot: DOMRect, center: DOMRect, progress: number): Keyframe {
  const remaining = 1 - progress;
  const x = (slot.left + slot.right - center.left - center.right) * remaining / 2;
  const y = (slot.top + slot.bottom - center.top - center.bottom) * remaining / 2;
  return {
    transform: `translate(${x}px, ${y}px)`,
    width: `${center.width + (slot.width - center.width) * remaining}px`,
    height: `${center.height + (slot.height - center.height) * remaining}px`,
  };
}

/** Keep the transcript at its final size while the clipping frame moves between rectangles. */
function spring(frame: HTMLElement, id: string, entering: boolean) {
  const scrim = frame.parentElement!;
  let panel: Animation | undefined;
  let shade: Animation | undefined;
  let closing = false;
  const cancel = () => {
    if (panel) panel.onfinish = null;
    panel?.cancel();
    shade?.cancel();
    if (closing) frame.inert = false;
    closing = false;
  };

  const origin = () => typeof frame.animate === "function" && !prefersReducedMotion() ? slotRect(frame, id) : null;
  const start = entering ? origin() : null;
  if (start) {
    const center = frame.getBoundingClientRect();
    panel = frame.animate([
      { ...bounds(start, center, 0), easing: "cubic-bezier(.24,0,.22,1)" },
      { ...bounds(start, center, 1.023), offset: .63, easing: "ease-in-out" },
      bounds(start, center, 1),
    ], 400);
    shade = scrim.animate([{ backgroundColor: "transparent" }, {}], { duration: 230, easing: "ease-out" });
  }

  function close(done: () => boolean) {
    if (closing) return;
    const slot = origin();
    if (!slot) { cancel(); done(); return; }
    // Dismissal can interrupt the spring. Start from where it actually is, not the endpoint.
    const from = frame.getBoundingClientRect();
    const backgroundColor = getComputedStyle(scrim).backgroundColor;
    cancel();
    const center = frame.getBoundingClientRect();
    const options = { duration: 240, easing: "cubic-bezier(.6,0,.6,1)", fill: "forwards" } as const;
    panel = frame.animate([bounds(from, center, 0), bounds(slot, center, 0)], options);
    shade = scrim.animate([{ backgroundColor }, { backgroundColor: "transparent" }], options);
    closing = true;
    frame.inert = true;
    const address = window.location.href;
    panel.onfinish = () => {
      // Hold the last frame until React removes the preview, unless dismissal was vetoed.
      if (!frame.isConnected || window.location.href !== address || !done()) cancel();
    };
  }
  return { cancel, close };
}

export function usePreviewSpring(id: string | null, canClose: () => boolean, dismiss: () => void) {
  const motion = useRef<ReturnType<typeof spring> | null>(null);
  const latest = useRef({ id, canClose, dismiss });
  useLayoutEffect(() => { latest.current = { id, canClose, dismiss }; });
  const previewRef = useCallback((frame: HTMLDivElement | null) => {
    if (!frame || !id) return;
    // A phone swipe replaces the chat in an already open frame.
    const active = spring(frame, id, !latest.current.id || latest.current.id === id);
    motion.current = active;
    return () => {
      active.cancel();
      motion.current = null;
    };
  }, [id]);
  const closePreview = () => {
    if (!canClose()) return;
    if (!motion.current) return dismiss();
    motion.current.close(() => {
      if (!latest.current.canClose()) return false;
      latest.current.dismiss();
      return true;
    });
  };
  return { previewRef, closePreview };
}
