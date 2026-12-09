// Settings › Voice: hands-free settings, the same fields as the sheet in the hands-free dock.
import { useEffect } from "react";
import { useHandsFree } from "../../voice/HandsFreeProvider";
import { HandsFreeSettingsFields } from "../../voice/VoiceSettingsSheet";
import { SettingsSection } from "./SettingsSection";
import { settingsSectionAnchor } from "./settings-layout";

export function HandsFreeSettingsSection() {
  const handsFree = useHandsFree();
  const { refreshStatus } = handsFree;
  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);
  return <SettingsSection id={settingsSectionAnchor("hands-free")} title="Hands-free" description="Shared by every chat and Tether.">
    <HandsFreeSettingsFields controller={handsFree} />
  </SettingsSection>;
}
