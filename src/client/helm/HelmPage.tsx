// Panes switch by URL (Home brief, /helm talk) so Back works; phones switch with tabs instead.
import { Activity, createContext, useContext, type ReactNode } from "react";
import { MessageSquare, Newspaper, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { Button, SegmentedControl } from "../design/primitives";
import { useIsMobile, useMediaQuery } from "../useIsMobile";
import { useHelmStateQuery } from "./helm-api";
import { helmPaneIds, useHelmPins } from "./helm-pins";
import { isHelmBriefVisible, type HelmPagePane } from "./helm-layout";
import { updateHelmScreen, useHelmScreen } from "./helm-screen";

export const HELM_PAGE_WIDE_QUERY = "(min-width: 1280px)";

const BriefColumn = createContext<boolean | null>(null);

/** Stays in the chat header so the same button can bring the brief back. */
export function HelmBriefToggle() {
  const expanded = useContext(BriefColumn);
  if (expanded === null) return null;
  const Icon = expanded ? PanelLeftClose : PanelLeftOpen;
  const label = expanded ? "Collapse Helm's brief" : "Show Helm's brief";
  return <Button variant="ghost" size="sm" aria-label={label} title={label}
    aria-expanded={expanded} aria-controls="helm-brief"
    onClick={() => updateHelmScreen({ briefMode: expanded ? "collapsed" : "expanded" })}>
    <Icon size={15} aria-hidden="true" />Brief
  </Button>;
}

export default function HelmPage({ pane, brief, talk }: {
  pane: HelmPagePane;
  brief: (layout: "full" | "column") => ReactNode;
  talk: ReactNode;
}) {
  const wide = useMediaQuery(HELM_PAGE_WIDE_QUERY);
  const phone = useIsMobile();
  const navigate = useNavigate();
  const openCount = helmPaneIds(useHelmStateQuery().data?.open, useHelmPins().ids).size;
  const { briefMode } = useHelmScreen();
  const visible = isHelmBriefVisible({ pane, wide, openCount, mode: briefMode });
  if (wide) {
    return <div className="flex min-h-0 flex-1">
      <Activity mode={visible ? "visible" : "hidden"}>
        <section id="helm-brief" aria-label="Helm's brief" className="flex w-[30rem] shrink-0 flex-col border-r border-border 2xl:w-[34rem]">
          {brief("column")}
        </section>
      </Activity>
      <section aria-label="Talk to Helm" className="flex min-w-0 flex-1 flex-col">
        <BriefColumn value={visible}>{talk}</BriefColumn>
      </section>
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
    {visible ? brief("full") : talk}
  </div>;
}
