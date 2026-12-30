import { useEffect, useRef, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { useModalDialog } from "../components/shared/useModalDialog";
import { DS, cx } from "../design/tokens";
import { paneTitle, type HelmPane } from "./helm-panes";

/** The size every pop-up over the chats shares. */
export const FLOATING_FRAME = "h-[calc(80dvh-2px)] w-[calc(100vw-2rem-2px)] md:w-[calc(80vw-2px)]";

export function containTab(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== "Tab" || event.defaultPrevented) return;
  const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
    "a[href], button, input, select, textarea, summary, [tabindex], [contenteditable=true]",
  )).filter(el => el.tabIndex >= 0 && !el.matches(":disabled") && !el.closest("[inert]") && el.getClientRects().length);
  const first = controls[0];
  const last = controls.at(-1);
  if (first && last && document.activeElement === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

/** The same chat stays mounted when its frame floats out of its grid slot. */
export function PaneFrame({ preview, previewRef, onClose, menuOpen, children }: {
  preview?: HelmPane | null;
  previewRef: Ref<HTMLDivElement>;
  onClose(): void;
  menuOpen: boolean;
  children: ReactNode;
}) {
  const id = preview?.sessionId;
  const frame = useRef<HTMLDivElement>(null);
  const { dialogProps } = useModalDialog({ open: !!id, onDismiss: onClose, dismissible: !menuOpen,
    label: preview ? paneTitle(preview) : undefined });
  useEffect(() => {
    if (!id) return;
    frame.current?.querySelector?.<HTMLElement>("a[data-chat-header]")?.focus({ preventScroll: true });
    return () => {
      const buttons = document.querySelectorAll?.<HTMLElement>("button[data-chat-header]");
      Array.from(buttons ?? []).find(el => el.dataset.chatHeader === id)?.focus({ preventScroll: true });
    };
  }, [id]);
  return <div className={id ? DS.surface.scrim : "contents"}
    onClick={id ? event => { if (event.target === event.currentTarget) onClose(); } : undefined}>
    <div ref={id ? previewRef : undefined} {...(id ? dialogProps : {})} onKeyDown={id ? containTab : undefined}
      className={id ? cx(DS.surface.dialog, "flex-none overflow-clip") : "contents"}>
      <div ref={frame} className={cx("@container/helm-pane relative flex min-h-0 min-w-0 flex-col",
        id ? FLOATING_FRAME : "flex-1")}>
        {children}
      </div>
    </div>
  </div>;
}
