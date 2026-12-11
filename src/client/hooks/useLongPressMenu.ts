import { useState, useRef, useCallback } from "react";
import { haptic } from "../lib/haptics";

interface MenuState<T> {
  x: number;
  y: number;
  id: T;
  /** Opened by a finger, which covers the point it opened at. */
  touch?: boolean;
}

export interface LongPressBindings {
  onContextMenu: (e: React.MouseEvent) => void;
  onTouchStart: (e: React.TouchEvent) => void;
  onTouchMove: (e: React.TouchEvent) => void;
  onTouchEnd: (e: React.TouchEvent) => void;
  onTouchCancel: () => void;
  onClick: (e?: React.MouseEvent) => void;
}

interface UseLongPressMenuReturn<T> {
  /** Spread onto a button to wire up long-press + right-click + click guard */
  bind: (id: T, onClick: () => void) => LongPressBindings;
  /** Current context menu state, or null when closed */
  menu: MenuState<T> | null;
  /** Programmatically open the context menu at a given position */
  openMenu: (x: number, y: number, id: T) => void;
  /** Close the context menu */
  closeMenu: () => void;
  /** Whether this id is currently being long-pressed (for visual feedback) */
  isTarget: (id: T) => boolean;
  /** Forget the swallow-next-click guard when long-pressed rows were swapped out (reorder mode). */
  resetClickGuard: () => void;
  /** Close the menu and forget any press in progress, for when the pressed control goes away. */
  reset: () => void;
}

const LONG_PRESS_MS = 500;
const MOVE_THRESHOLD_SQ = 100; // 10px squared

/** Long-press and right-click context menus: touch timing, move cancel, click guard, menu state. */
export default function useLongPressMenu<T>(): UseLongPressMenuReturn<T> {
  const [menu, setMenu] = useState<MenuState<T> | null>(null);
  const [longPressTarget, setLongPressTarget] = useState<T | null>(null);

  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const triggered = useRef(false);
  const origin = useRef<{ x: number; y: number } | null>(null);

  const cancelLongPress = useCallback(() => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    origin.current = null;
    setLongPressTarget(null);
  }, []);

  const closeMenu = useCallback(() => setMenu(null), []);
  const resetClickGuard = useCallback(() => {
    triggered.current = false;
  }, []);
  const openMenu = useCallback((x: number, y: number, id: T) => setMenu({ x, y, id }), []);
  const reset = useCallback(() => {
    cancelLongPress();
    triggered.current = false;
    setMenu(null);
  }, [cancelLongPress]);

  const fireLongPress = useCallback((x: number, y: number, id: T) => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    triggered.current = true;
    haptic("medium");
    setLongPressTarget(null);
    setMenu({ x, y, id, touch: true });
  }, []);

  const bind = useCallback(
    (id: T, onClick: () => void): LongPressBindings => ({
      onClick: (e) => {
        if (triggered.current) {
          e?.preventDefault();
          e?.stopPropagation();
          triggered.current = false;
          return;
        }
        onClick();
      },
      onContextMenu: (e: React.MouseEvent) => {
        e.preventDefault();
        // Android also fires contextmenu on a long press: open the touch menu once.
        const press = origin.current;
        if (press && timer.current) {
          fireLongPress(press.x, press.y, id);
          return;
        }
        const pointerType = (e.nativeEvent as Partial<PointerEvent> | undefined)?.pointerType;
        if (pointerType === "touch") {
          if (!triggered.current) fireLongPress(e.clientX, e.clientY, id);
          return;
        }
        setMenu({ x: e.clientX, y: e.clientY, id });
      },
      onTouchStart: (e: React.TouchEvent) => {
        const touch = e.touches[0];
        if (!touch) return;
        if (timer.current) clearTimeout(timer.current);
        const { clientX, clientY } = touch;
        origin.current = { x: clientX, y: clientY };
        triggered.current = false;
        setLongPressTarget(id);
        timer.current = setTimeout(() => fireLongPress(clientX, clientY, id), LONG_PRESS_MS);
      },
      onTouchMove: (e: React.TouchEvent) => {
        if (!origin.current) return;
        const touch = e.touches[0];
        if (!touch) return;
        const dx = touch.clientX - origin.current.x;
        const dy = touch.clientY - origin.current.y;
        if (dx * dx + dy * dy > MOVE_THRESHOLD_SQ) cancelLongPress();
      },
      onTouchEnd: (e: React.TouchEvent) => {
        // A synthetic mousedown can dismiss the menu before the row's click guard runs.
        if (triggered.current && e.cancelable) {
          e.preventDefault();
          triggered.current = false;
        }
        cancelLongPress();
      },
      onTouchCancel: () => {
        cancelLongPress();
        // A cancelled touch gets no click, so a kept guard would eat the next tap.
        triggered.current = false;
      },
    }),
    [cancelLongPress, fireLongPress],
  );

  const isTarget = useCallback(
    (id: T) => longPressTarget === id,
    [longPressTarget],
  );

  return { bind, menu, openMenu, closeMenu, isTarget, resetClickGuard, reset };
}
