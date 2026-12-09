// Panes switch by URL (Home brief, /helm talk) so Back works; phones switch with tabs instead.
import type { ReactNode } from "react";
import { MessageSquare, Newspaper, PanelLeftClose } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { IconButton, SegmentedControl } from "../design/primitives";
import { DS, cx } from "../design/tokens";
import { useIsMobile, useMediaQuery } from "../useIsMobile";
import { useHelmStateQuery } from "./helm-api";
import { HELM_BRIEF_FOLD_AT } from "./helm-layout";
import { updateHelmScreen, useHelmScreen } from "./helm-screen";

export const HELM_PAGE_WIDE_QUERY = "(min-width: 1280px)";

export type HelmPagePane = "brief" | "talk";

export default function HelmPage({ pane, brief, talk }: {
  pane: HelmPagePane;
  brief: (layout: "full" | "column") => ReactNode;
  talk: ReactNode;
}) {
  const wide = useMediaQuery(HELM_PAGE_WIDE_QUERY);
  const phone = useIsMobile();
  const navigate = useNavigate();
  const openCount = useHelmStateQuery().data?.open.length ?? 0;
  const { briefExpanded } = useHelmScreen();
  // On Helm's own page, many open Helms need the room more than the brief does.
  const crowded = pane === "talk" && openCount >= HELM_BRIEF_FOLD_AT;
  if (wide) {
    if (crowded && !briefExpanded) {
      return <div className="flex min-h-0 flex-1">
        <button
          type="button"
          onClick={() => updateHelmScreen({ briefExpanded: true })}
          aria-label="Show Helm's brief"
          title="Show Helm's brief"
          className={cx(DS.focus, "flex w-10 shrink-0 flex-col items-center gap-2 border-r border-border bg-bg-secondary pt-3 text-text-secondary transition-colors hover:bg-bg-hover/60 hover:text-text-primary")}
        >
          <Newspaper size={15} aria-hidden="true" />
          <span className="text-xs font-medium [writing-mode:vertical-rl] rotate-180">Brief</span>
        </button>
        <section aria-label="Talk to Helm" className="flex min-w-0 flex-1 flex-col">{talk}</section>
      </div>;
    }
    return <div className="flex min-h-0 flex-1">
      <section aria-label="Helm's brief" className="relative flex w-[30rem] shrink-0 flex-col border-r border-border 2xl:w-[34rem]">
        {crowded && (
          <IconButton label="Fold the brief" className="absolute right-2 top-2 z-10" onClick={() => updateHelmScreen({ briefExpanded: false })}>
            <PanelLeftClose size={15} />
          </IconButton>
        )}
        {brief("column")}
      </section>
      <section aria-label="Talk to Helm" className="flex min-w-0 flex-1 flex-col">{talk}</section>
    </div>;
  }
  return <div className="flex min-h-0 flex-1 flex-col">
    {/* Same bar as the Work tab's Tasks/Chats switch, so it stays still across tabs. */}
    {!phone && <div className="flex shrink-0 items-center border-b border-border bg-bg-secondary px-4 py-3">
      <SegmentedControl<HelmPagePane> ariaLabel="Brief or talk" value={pane} fullWidth
        options={[
          { value: "brief", label: "Brief", icon: <Newspaper size={14} aria-hidden="true" /> },
          { value: "talk", label: "Talk", icon: <MessageSquare size={14} aria-hidden="true" /> },
        ]}
        onChange={(next) => { if (next !== pane) navigate(next === "talk" ? "/helm" : "/dashboard/home", { replace: true }); }} />
    </div>}
    {pane === "talk" ? talk : brief("full")}
  </div>;
}
