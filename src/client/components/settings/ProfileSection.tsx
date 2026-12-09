import type { AppSettings } from "../../api";
import { useSettingsWriter } from "../../hooks/queries/useSettings";
import { MAX_USER_NAME_LENGTH } from "../../../shared/user-name.js";
import { DraftTextField } from "./DraftTextField";
import { SettingsSection } from "./SettingsSection";
import { settingsSectionAnchor } from "./settings-layout";

/** Who the user is; agents address them by this name. */
export function ProfileSection({ draft, setDraft }: { draft: AppSettings; setDraft: (draft: AppSettings) => void }) {
  const { failedKeys, pendingKeys, error: writeError } = useSettingsWriter();
  return (
    <SettingsSection id={settingsSectionAnchor("profile")} title="Profile">
      <DraftTextField
        storageKey="userName"
        label="Your name"
        value={draft.userName ?? ""}
        maxLength={MAX_USER_NAME_LENGTH}
        error={failedKeys.has("userName") ? writeError?.message : null}
        pending={pendingKeys.has("userName")}
        onCommit={(userName) => setDraft({ ...structuredClone(draft), userName })}
      />
    </SettingsSection>
  );
}
