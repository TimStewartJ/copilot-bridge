import { useEffect, useRef, useCallback, useState, useLayoutEffect, type ReactNode } from "react";
import { AlertTriangle, Check, Copy } from "lucide-react";
import { DS, cx } from "../design/tokens";
import { writeClipboardText } from "../lib/clipboard";

export interface ContextMenuPosition {
  x: number;
  y: number;
}

interface ContextMenuProps {
  position: ContextMenuPosition;
  onClose: () => void;
  children: React.ReactNode;
  /** "above" opens upward, for controls at the bottom where a phone keyboard may cover the menu. */
  placement?: "below" | "above";
  /** Space kept clear around the point, such as a fingertip; with a gap "above" flips below. */
  anchorGap?: number;
}

const VIEWPORT_PADDING = 8;

interface MenuPlacementInput {
  position: ContextMenuPosition;
  size: { width: number; height: number };
  viewport: { width: number; height: number };
  placement: "below" | "above";
  anchorGap: number;
}

/** Top-left corner that keeps the menu on screen and clear of the anchor gap where it fits. */
export function placeContextMenu({ position, size, viewport, placement, anchorGap }: MenuPlacementInput) {
  const upward = position.y - anchorGap - size.height;
  const downward = position.y + anchorGap;
  let top: number;
  if (placement === "above") {
    top = anchorGap > 0 && upward < VIEWPORT_PADDING ? downward : upward;
  } else {
    top = downward + size.height > viewport.height - VIEWPORT_PADDING ? upward : downward;
  }
  top = Math.max(VIEWPORT_PADDING, Math.min(top, viewport.height - size.height - VIEWPORT_PADDING));
  let left = position.x;
  if (left + size.width > viewport.width - VIEWPORT_PADDING) {
    left = Math.max(VIEWPORT_PADDING, viewport.width - size.width - VIEWPORT_PADDING);
  }
  return { top, left };
}

export default function ContextMenu({ position, onClose, children, placement = "below", anchorGap = 0 }: ContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [adjusted, setAdjusted] = useState<{ top: number; left: number } | null>(null);

  const stableClose = useCallback(() => onClose(), [onClose]);

  const { x, y } = position;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setAdjusted(placeContextMenu({
      position: { x, y },
      // Layout size: the open animation's scale would shrink a bounding-rect measurement.
      size: { width: el.offsetWidth, height: el.offsetHeight },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      placement,
      anchorGap,
    }));
  }, [x, y, placement, anchorGap]);

  useEffect(() => {
    const dismiss = (e: MouseEvent | TouchEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) stableClose();
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        stableClose();
      }
    };
    document.addEventListener("mousedown", dismiss);
    document.addEventListener("touchstart", dismiss);
    // A menu inside a dialog consumes Escape before the dialog's bubbling listener.
    document.addEventListener("keydown", esc, true);
    return () => {
      document.removeEventListener("mousedown", dismiss);
      document.removeEventListener("touchstart", dismiss);
      document.removeEventListener("keydown", esc, true);
    };
  }, [stableClose]);

  return (
    <div
      ref={ref}
      className={cx(DS.surface.floating, "fixed z-50 min-w-[180px] max-w-[calc(100vw-16px)] max-h-[calc(100dvh-16px)] overflow-y-auto overscroll-contain select-none cursor-default py-1 text-sm animate-ctx-menu-in")}
      style={{
        top: adjusted?.top ?? position.y,
        left: adjusted?.left ?? position.x,
        // Hide until measured to prevent flash at wrong position
        visibility: adjusted ? "visible" : "hidden",
      }}
    >
      {children}
    </div>
  );
}

export function CtxItem({
  icon,
  label,
  onClick,
  tone,
  singleLine,
  feedback,
  disabled,
  title,
}: {
  icon?: ReactNode;
  label: string;
  onClick: () => void;
  tone?: "danger" | "warning" | "current";
  singleLine?: boolean;
  /** Self-reporting actions stay open without latching the tapped highlight. */
  feedback?: "polite" | "inline" | "alert";
  disabled?: boolean;
  title?: string;
}) {
  const [tapped, setTapped] = useState(false);
  return (
    <button
      type="button"
      className={cx(DS.menu.item, tapped && DS.menu.selected, disabled && "pointer-events-none opacity-40",
        tone === "current" ? "text-accent font-medium" : tone && DS.tone[tone], singleLine && "whitespace-nowrap")}
      onClick={() => {
        if (!feedback) setTapped(true);
        // Synchronous, to keep the user gesture that showPicker() needs on mobile.
        onClick();
      }}
      aria-live={feedback === "polite" ? "polite" : undefined}
      disabled={disabled}
      title={title}
    >
      {icon}
      {feedback === "alert" ? <span role="alert" className={DS.tone.danger}>{label}</span> : label}
    </button>
  );
}

export function CtxCopyId({ id, label, onClose, onError }: {
  id: string;
  label: string;
  onClose: () => void;
  /** A menu with its own alert takes the detailed error instead of replacing the row label. */
  onError?: (message: string | null) => void;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const pending = useRef<Promise<void> | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useLayoutEffect(() => {
    setState("idle");
    return () => {
      pending.current = null;
      clearTimeout(timer.current);
    };
  }, [id]);

  function copy() {
    clearTimeout(timer.current);
    setState("idle");
    onError?.(null);
    const write = writeClipboardText(id);
    pending.current = write;
    void write.then(() => {
      if (pending.current !== write) return;
      setState("copied");
      timer.current = setTimeout(onClose, 600);
    }, (error) => {
      if (pending.current !== write) return;
      if (onError) onError(`Copy failed: ${error instanceof Error ? error.message : String(error)}`);
      else setState("failed");
    });
  }

  return <CtxItem
    icon={state === "copied" ? <Check size={14} className={DS.tone.success} />
      : state === "failed" ? <AlertTriangle size={14} className={DS.tone.danger} /> : <Copy size={14} />}
    label={state === "copied" ? "Copied!" : state === "failed" ? "Copy failed" : label}
    feedback={onError ? "polite" : state === "failed" ? "alert" : "inline"}
    onClick={copy}
  />;
}

export function CtxDivider() {
  return <div className={DS.menu.divider} />;
}
