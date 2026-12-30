// A phone has a tab each for the brief and the chats; wider screens open the brief over the chats.
import { Activity, createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { Newspaper, X } from "lucide-react";
import { useLocation } from "react-router-dom";
import { useModalDialog } from "../components/shared/useModalDialog";
import { Button, IconButton, StatusIcon } from "../design/primitives";
import { DS, cx } from "../design/tokens";
import { useIsMobile } from "../useIsMobile";
import { updateHelmScreen, useHelmScreen } from "./helm-screen";
import { FLOATING_FRAME, containTab } from "./PaneFrame";
import { usePreviewSpring } from "./preview-spring";
import { useHelmBriefStatusQuery } from "./thinker-api";

/** The brief grows out of its button, as a chat preview grows out of its slot. */
const BRIEF_SLOT = "brief";

const BriefPopup = createContext(false);

export function HelmBriefToggle() {
  return useContext(BriefPopup) ? <BriefButton /> : null;
}

function BriefButton() {
  const { briefOpen } = useHelmScreen();
  const status = useHelmBriefStatusQuery().data;
  const fresh = !!status?.runId && !status.seen;
  const label = fresh ? "Open Helm's brief, new" : "Open Helm's brief";
  return <Button variant="ghost" size="sm" aria-label={label} title={label} aria-haspopup="dialog" aria-expanded={briefOpen}
    data-helm-slot={BRIEF_SLOT} onClick={() => updateHelmScreen({ briefOpen: true })}>
    <span className="relative flex">
      <Newspaper size={15} aria-hidden="true" />
      {fresh && <span className={DS.status.corner}><StatusIcon kind="unread" decorative /></span>}
    </span>Brief
  </Button>;
}

function BriefDialog({ open, children }: { open: boolean; children: ReactNode }) {
  const closeButton = useRef<HTMLDivElement>(null);
  const { previewRef, closePreview } = usePreviewSpring(open ? BRIEF_SLOT : null, () => true, () => updateHelmScreen({ briefOpen: false }));
  const { dialogProps } = useModalDialog({ open, onDismiss: closePreview, label: "Helm's brief" });
  useEffect(() => {
    if (!open) return;
    closeButton.current?.querySelector?.<HTMLElement>("button")?.focus({ preventScroll: true });
    return () => document.querySelector?.<HTMLElement>(`button[data-helm-slot="${BRIEF_SLOT}"]`)?.focus({ preventScroll: true });
  }, [open]);
  return <div className={DS.surface.scrim} onClick={event => { if (event.target === event.currentTarget) closePreview(); }}>
    <div ref={open ? previewRef : undefined} {...(open ? dialogProps : {})} onKeyDown={containTab} className={cx(DS.surface.dialog, "flex-none overflow-clip")}>
      <div className={cx("relative flex min-h-0 min-w-0 flex-col bg-surface-canvas", FLOATING_FRAME)}>
        <div ref={closeButton} className="flex min-h-9 shrink-0 items-center gap-2 border-b border-border bg-bg-secondary pl-3 pr-1">
          <Newspaper size={15} aria-hidden="true" className="shrink-0 text-text-secondary" />
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-text-primary">Brief</span>
          <IconButton label="Close brief" onClick={closePreview}><X size={16} /></IconButton>
        </div>
        {children}
      </div>
    </div>
  </div>;
}

export default function HelmPage({ briefRoute, brief, talk }: {
  /** The address is Home's, which on a phone shows the brief by itself. */
  briefRoute: boolean;
  brief: ReactNode;
  talk: ReactNode;
}) {
  const phone = useIsMobile();
  const { briefOpen } = useHelmScreen();
  const { key } = useLocation();
  // Asking Helm about a card, or pressing Home, goes to the chats behind the brief.
  useEffect(() => () => updateHelmScreen({ briefOpen: false }), [key, phone]);
  if (phone) return <div className="flex min-h-0 flex-1 flex-col">{briefRoute ? brief : talk}</div>;
  return <div className="flex min-h-0 flex-1">
    <section aria-label="Talk to Helm" inert={briefOpen} className="flex min-w-0 flex-1 flex-col">
      <BriefPopup value={true}>{talk}</BriefPopup>
    </section>
    {/* Hidden rather than removed, so a half-written answer survives closing it. */}
    <Activity mode={briefOpen ? "visible" : "hidden"}><BriefDialog open={briefOpen}>{brief}</BriefDialog></Activity>
  </div>;
}
