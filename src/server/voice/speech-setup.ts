// Install status and chat mic settings of the local speech engine, behind /api/voice.
import type { SettingsStore } from "../settings-store.js";
import type { ChatMicSettings, SpeechModelId } from "../../shared/chat-mic.js";
import { SPEECH_MODELS } from "./voice-catalog.js";
import type { VoiceInstaller } from "./voice-installer.js";
import { applySelectedSpeechModel, resolveUsableSpeechModel, type VoiceRuntime } from "./voice-runtime.js";

export class SpeechSetup {
  readonly installer: VoiceInstaller;
  private pendingSpeechModel?: SpeechModelId;

  constructor(
    private readonly settingsStore: Pick<SettingsStore, "getSettings" | "updateSettings">,
    private readonly runtime: VoiceRuntime,
  ) {
    this.installer = runtime.installer;
  }

  getStatus() {
    const chatMic = this.settingsStore.getSettings().chatMic;
    const install = this.installer.getStatus();
    const downloading = install.speechModels.find((asset) => asset.id === install.progress?.assetId)?.id as SpeechModelId | undefined;
    return {
      install,
      engine: this.runtime.engine.status,
      chatMic: {
        speechModel: resolveUsableSpeechModel(this.runtime, chatMic).id,
        pendingSpeechModel: this.pendingSpeechModel ?? downloading,
        models: SPEECH_MODELS.map((model) => {
          const asset = install.speechModels.find((candidate) => candidate.id === model.id);
          return { id: model.id, label: model.label, installed: asset?.installed === true, ...(asset ? { sizeBytes: asset.sizeBytes } : {}) };
        }),
        keepHeldRecordings: chatMic?.keepHeldRecordings === true,
      },
    };
  }

  /** A model not on disk is installed beside the current one and takes over once verified. */
  updateChatMic(patch: ChatMicSettings): void {
    const { speechModel, ...rest } = patch;
    const save = (changes: ChatMicSettings) => {
      this.settingsStore.updateSettings({ chatMic: { ...this.settingsStore.getSettings().chatMic, ...changes } });
    };
    if (Object.keys(rest).length > 0) save(rest);
    if (!speechModel) return;
    // Otherwise an install finishing later would overwrite this choice with its own model.
    if (this.installer.getStatus().installing) throw new Error("Wait for the current download to finish.");
    const applyModel = () => {
      save({ speechModel });
      applySelectedSpeechModel(this.runtime, this.settingsStore.getSettings().chatMic);
    };
    const asset = this.installer.getStatus().speechModels.find((candidate) => candidate.id === speechModel);
    if (!asset || asset.installed) {
      applyModel();
      return;
    }
    this.pendingSpeechModel = speechModel;
    void this.installer.install([speechModel]).then(applyModel).catch(() => undefined).finally(() => {
      this.pendingSpeechModel = undefined;
    });
  }
}
