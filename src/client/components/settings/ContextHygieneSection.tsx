import { resolveContextHygieneSettings } from "../../../shared/context-hygiene.js";
import type { AppSettings } from "../../api";
import { SettingList, SettingRow, Switch } from "../../design/primitives";
import { useSettingsWriter } from "../../hooks/queries/useSettings";
import { formatCompactTokens } from "../SessionContextHelpers";
import { SettingsSection } from "./SettingsSection";

/** Controls automatic compaction without changing a chat's model or context tier. */
export function ContextHygieneSection({ draft, setDraft }: {
  draft: AppSettings;
  setDraft: (draft: AppSettings) => void;
}) {
  const { pendingKeys } = useSettingsWriter();
  const settings = resolveContextHygieneSettings(draft.contextHygiene);
  const threshold = formatCompactTokens(settings.minTokens);
  const saving = pendingKeys.has("contextHygiene");

  return (
    <SettingsSection title="Context hygiene">
      <SettingList>
        <SettingRow
          label="Compact at phase boundaries"
          htmlFor="settings-compact-phase-boundaries"
          hint={`Compacts idle chats over ${threshold} tokens after verified phases`}
          control={
            <Switch
              id="settings-compact-phase-boundaries"
              checked={settings.autoCompactAtPhaseBoundaries}
              disabled={saving}
              onChange={(event) => setDraft({
                ...draft,
                contextHygiene: { ...draft.contextHygiene, autoCompactAtPhaseBoundaries: event.target.checked },
              })}
            />
          }
        />
        <SettingRow
          label="Compact before cold wakes"
          htmlFor="settings-compact-cold-wakes"
          hint={`Compacts idle chats over ${threshold} tokens after cache expiry`}
          control={
            <Switch
              id="settings-compact-cold-wakes"
              checked={settings.autoCompactOnColdWake}
              disabled={saving}
              onChange={(event) => setDraft({
                ...draft,
                contextHygiene: { ...draft.contextHygiene, autoCompactOnColdWake: event.target.checked },
              })}
            />
          }
        />
      </SettingList>
    </SettingsSection>
  );
}
