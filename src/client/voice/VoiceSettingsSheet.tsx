// Hands-free settings: one set per Bridge, shared with Tether; voice changes apply at once.
import { Link } from "react-router-dom";
import { useEffect, useState } from "react";
import { X } from "lucide-react";
import type { VoiceModeController } from "./useVoiceMode";
import type { VoiceSettings } from "./voice-api";
import { patchHelmSettings, useHelmPreferences } from "../helm/helm-settings";
import { DS, cx } from "../design/tokens";
import { Select, SettingList, SettingRow, Switch, TextArea } from "../design/primitives";

/** The names list: words speech recognition mishears, given to the hands-free layer and to Helm. */
function GlossaryField() {
  const preferences = useHelmPreferences();
  const saved = preferences.data?.settings.glossary ?? "";
  const [draft, setDraft] = useState(saved);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setDraft(saved), [saved]);
  if (!preferences.data) return null;
  return (
    <SettingRow label="Names to know" htmlFor="hands-free-setting-glossary" hint="Names you say, and how they sound.">
      <TextArea
        id="hands-free-setting-glossary"
        rows={3}
        maxLength={2000}
        className="resize-y"
        placeholder="devbox = my PC (sounds like dev box); Tether = my iPhone app"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          if (draft.trim() === saved.trim()) return;
          setError(null);
          void patchHelmSettings({ glossary: draft }).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
        }}
      />
      {error && <div role="alert" className="mt-1 text-xs text-error">{error}</div>}
    </SettingRow>
  );
}

const SELECT_WIDTH = "w-full @[30rem]/setting-row:w-72";

/** Every hands-free setting, for a sheet or a settings page. */
export function HandsFreeSettingsFields({ controller }: { controller: VoiceModeController }) {
  const { settings, status } = controller;
  const update = (patch: Partial<VoiceSettings>) => controller.updateSettings(patch);
  const voicesByAccent = ["American", "British"].map((accent) => ({
    accent,
    voices: (status?.voices ?? []).filter((voice) => voice.accent === accent),
  }));
  return (
    <div className="space-y-3">
      {controller.error && <div role="alert" className="text-xs text-error">{controller.error}</div>}
      <SettingList>
        {settings && status ? (
          <>
            <SettingRow
              label="Voice"
              htmlFor="voice-setting-voice"
              control={(
                <Select id="voice-setting-voice" className={SELECT_WIDTH} value={settings.voice}
                  onChange={(event) => update({ voice: event.target.value })}>
                  {voicesByAccent.map(({ accent, voices }) => (
                    <optgroup key={accent} label={accent}>
                      {voices.map((voice) => <option key={voice.id} value={voice.id}>{voice.name} · {voice.gender}</option>)}
                    </optgroup>
                  ))}
                </Select>
              )}
            />
            <SettingRow label="Speaking speed" hint={`${settings.speed.toFixed(2)}×`}>
              <input aria-label="Speaking speed" className="w-full" type="range" min={0.75} max={1.4} step={0.05}
                value={settings.speed} onChange={(event) => update({ speed: Number(event.target.value) })} />
            </SettingRow>
            <SettingRow label="Patience">
              <input aria-label="Patience" className="w-full" type="range" min={0} max={1} step={0.05}
                value={settings.patience} onChange={(event) => update({ patience: Number(event.target.value) })} />
              <div className={cx(DS.setting.hint, "flex justify-between")}><span>Answers quickly</span><span>Waits while you think</span></div>
            </SettingRow>
            <SettingRow
              label="Interrupt by talking"
              htmlFor="voice-setting-barge-in"
              hint="Short reactions like “yeah” won't cut it off."
              control={<Switch id="voice-setting-barge-in" checked={settings.bargeIn} onChange={(event) => update({ bargeIn: event.target.checked })} />}
            />
            <SettingRow
              label="Announce Bridge updates"
              htmlFor="voice-setting-announce"
              control={(
                <Select id="voice-setting-announce" className={SELECT_WIDTH} value={settings.announce}
                  onChange={(event) => update({ announce: event.target.value as VoiceSettings["announce"] })}>
                  <option value="watched">Chats Helm started or messaged</option>
                  <option value="all">All chats</option>
                  <option value="off">Off</option>
                </Select>
              )}
            />
            <SettingRow
              label="Echo-safe playback"
              htmlFor="voice-setting-echo-safe"
              hint="Browser only. Applies the next time hands-free starts."
              control={<Switch id="voice-setting-echo-safe" checked={controller.echoSafe} onChange={(event) => controller.setEchoSafe(event.target.checked)} />}
            />
            <SettingRow
              label="Connection"
              htmlFor="voice-setting-connection"
              hint="Browser only. Use HTTP streaming for strict proxies."
              control={(
                <Select id="voice-setting-connection" className={SELECT_WIDTH} value={controller.transportPreference}
                  onChange={(event) => controller.setTransportPreference(event.target.value as "auto" | "websocket" | "http")}>
                  <option value="auto">Automatic</option>
                  <option value="websocket">WebSocket only</option>
                  <option value="http">HTTP streaming</option>
                </Select>
              )}
            />
          </>
        ) : (
          <SettingRow label="Voice" hint="Appears once the speech engine status has loaded." />
        )}
        <GlossaryField />
        <SettingRow
          label="Model"
          hint={<>Hands-free row in <Link to="/settings?group=models&section=models" className="text-accent hover:underline">Settings › Models</Link>.</>}
        />
      </SettingList>
    </div>
  );
}

/** Hands-free settings in a side sheet, opened from the dock. */
export function VoiceSettingsSheet({ controller, onClose }: { controller: VoiceModeController; onClose(): void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-[70] flex justify-end bg-black/40 backdrop-blur-sm" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Hands-free settings"
        className="flex h-full min-w-0 w-full flex-col overflow-hidden bg-bg-secondary text-text-primary sm:max-w-sm sm:border-l sm:border-border"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between px-5 pt-5" style={{ paddingTop: "max(1.25rem, env(safe-area-inset-top))", paddingLeft: "max(1.25rem, env(safe-area-inset-left))", paddingRight: "max(1.25rem, env(safe-area-inset-right))" }}>
          <div className="text-sm font-semibold">Hands-free settings</div>
          <button type="button" onClick={onClose} aria-label="Close settings" className={cx(DS.button.base, DS.button.icon.sm, DS.button.variant.ghost)}>
            <X size={16} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-5" style={{ paddingBottom: "max(1.25rem, env(safe-area-inset-bottom))", paddingLeft: "max(1.25rem, env(safe-area-inset-left))", paddingRight: "max(1.25rem, env(safe-area-inset-right))" }}>
          <p className="mb-5 text-xs text-text-muted">Shared by every chat and Tether.</p>
          <HandsFreeSettingsFields controller={controller} />
        </div>
      </div>
    </div>
  );
}
