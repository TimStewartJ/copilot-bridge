import { Fragment, useState } from "react";
import {
  getCategoryMeta,
  normalizeCategory,
  searchSettings,
  SETTINGS_CATEGORIES,
  type CategoryId,
  type CategoryMeta,
  type SettingsSectionMeta,
} from "./settings-layout";
import { DS, cx } from "../../design/tokens";
import { EmptyHint, Select, TextInput } from "../../design/primitives";

export interface SettingsCategoryNavProps {
  activeCategory: CategoryId;
  onSelectCategory: (category: CategoryId) => void;
  onSelectSection: (section: SettingsSectionMeta) => void;
  categories?: readonly CategoryMeta[];
  ariaLabel?: string;
  className?: string;
  desktopStickyTopClassName?: string;
}

function SearchResults({ results, onSelect }: { results: SettingsSectionMeta[]; onSelect: (section: SettingsSectionMeta) => void }) {
  if (results.length === 0) return <EmptyHint className="px-2 py-2">No settings match.</EmptyHint>;
  return (
    <ul aria-label="Matching settings" className="space-y-0.5">
      {results.map((section) => (
        <li key={section.id}>
          <button type="button" onClick={() => onSelect(section)} className={cx(DS.menu.item, "flex-col items-start gap-0")}>
            <span className="truncate">{section.title}</span>
            <span className={cx(DS.text.meta, "truncate")}>{getCategoryMeta(section.category)?.label}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export function SettingsCategoryNav({
  activeCategory,
  onSelectCategory,
  onSelectSection,
  categories = SETTINGS_CATEGORIES,
  ariaLabel = "Settings categories",
  className,
  desktopStickyTopClassName = "@[44rem]/settings-layout:top-6",
}: SettingsCategoryNavProps) {
  const [query, setQuery] = useState("");
  const searching = query.trim().length > 0;
  const results = searching ? searchSettings(query) : [];
  const select = (section: SettingsSectionMeta) => {
    setQuery("");
    onSelectSection(section);
  };

  return (
    <div className={cx("min-w-0 space-y-2 @[44rem]/settings-layout:sticky", desktopStickyTopClassName, className)}>
      <TextInput
        type="search"
        aria-label="Search settings"
        placeholder="Search settings"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") setQuery("");
          if (event.key === "Enter" && results[0]) select(results[0]);
        }}
      />

      {searching ? <SearchResults results={results} onSelect={select} /> : (
        <>
          <nav aria-label={ariaLabel} className="@[44rem]/settings-layout:hidden">
            <Select
              aria-label="Settings category"
              value={activeCategory}
              onChange={(event) => onSelectCategory(normalizeCategory(event.target.value))}
            >
              {categories.map((category) => <option key={category.id} value={category.id}>{category.label}</option>)}
            </Select>
          </nav>

          <nav aria-label={ariaLabel} className="hidden @[44rem]/settings-layout:block">
            <div className="space-y-0.5">
              {categories.map((category, index) => {
                const active = category.id === activeCategory;
                const startsGroup = index > 0 && categories[index - 1]?.group !== category.group;
                return (
                  <Fragment key={category.id}>
                    {startsGroup && <div role="separator" className={DS.menu.divider} />}
                    <button
                      type="button"
                      onClick={() => onSelectCategory(category.id)}
                      aria-pressed={active}
                      aria-current={active ? "page" : undefined}
                      className={cx(DS.menu.item, active && DS.menu.selected)}
                    >
                      {category.label}
                    </button>
                  </Fragment>
                );
              })}
            </div>
          </nav>
        </>
      )}
    </div>
  );
}
