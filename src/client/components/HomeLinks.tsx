import { useLocation, useNavigate } from "react-router-dom";
import { useSettingsQuery } from "../hooks/queries/useSettings";
import { useIsMobile } from "../useIsMobile";
import { HOME_PATH, WORK_MAP_PATH } from "../lib/dashboard-routes";
import { Button } from "../design/primitives";
import { DS, cx } from "../design/tokens";

/** Links Home and the work map when Azure DevOps is set up. A phone hides them in Talk. */
export default function HomeLinks() {
  const navigate = useNavigate(), { pathname } = useLocation();
  const { data: settings } = useSettingsQuery();
  const isMobile = useIsMobile();
  const mapActive = pathname === WORK_MAP_PATH;
  const talkActive = pathname === "/helm";
  if (!settings?.providers?.ado || (isMobile && talkActive)) return null;
  return <nav aria-label="Home and work map" className={cx(DS.surface.pane, "flex shrink-0 gap-2 border-b border-border px-4 py-2")}>
    <Button variant="ghost" size="sm" aria-current={!mapActive && !talkActive ? "page" : undefined} onClick={() => navigate(HOME_PATH)}>Home</Button>
    <Button variant="ghost" size="sm" aria-current={mapActive ? "page" : undefined} onClick={() => navigate(WORK_MAP_PATH)}>Work map</Button>
  </nav>;
}
