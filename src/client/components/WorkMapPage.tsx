import type { EnrichedWorkItem } from "../api";
import { useSettingsQuery } from "../hooks/queries/useSettings";
import { useWorkMapQuery } from "../hooks/queries/useWorkMap";
import { useWorkMapFilters } from "../work-map-filter-state";
import { DS, cx } from "../design/tokens";
import DashboardWorkMap from "./DashboardWorkMap";
import HomeLinks from "./HomeLinks";

export default function WorkMapPage({ onSelectTask, onCreateTaskForWorkItems }: {
  onSelectTask: (id: string) => void;
  onCreateTaskForWorkItems: (workItems: EnrichedWorkItem[]) => Promise<void>;
}) {
  const { data: settings } = useSettingsQuery();
  const [filters, changeFilters] = useWorkMapFilters();
  const map = useWorkMapQuery(!!settings?.providers?.ado, filters.includeArchived, filters.assignedToMeOnly);
  return <div className="flex flex-1 min-h-0 flex-col">
    <HomeLinks />
    <div className="flex-1 min-h-0 overflow-auto"><div className={cx(DS.layout.pageColumn, "max-w-7xl")}>
      <DashboardWorkMap map={map} filters={filters} onFiltersChange={changeFilters}
        onSelectTask={onSelectTask} onCreateTaskForWorkItems={onCreateTaskForWorkItems} />
    </div></div>
  </div>;
}
