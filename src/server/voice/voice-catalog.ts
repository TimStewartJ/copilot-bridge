// Pinned assets for the local speech engine.
import { join } from "node:path";
import type { RuntimePaths } from "../runtime-paths.js";
import { DEFAULT_SPEECH_MODEL_ID, type SpeechModelId } from "../../shared/chat-mic.js";

/** Bump when the on-disk layout or pinned asset set changes incompatibly. */
export const VOICE_ENGINE_LAYOUT_VERSION = 1;

export interface VoiceNpmPackageAsset {
  kind: "npm";
  id: string;
  name: string;
  version: string;
  /** npm registry `dist.integrity` (sha512, base64). */
  integrity: string;
  sizeBytes: number;
  /** `${process.platform}-${process.arch}` targets that need this package; omitted means all. */
  targets?: string[];
  /** Tarball members to extract; omitted extracts everything. */
  members?: (target: string) => string[];
}

export interface VoiceModelAsset {
  kind: "model";
  id: string;
  label: string;
  url: string;
  sha256: string;
  sizeBytes: number;
  archive?: "tar.bz2";
  /** File name for single-file downloads, relative to the models directory. */
  fileName?: string;
  /** Files that must exist (relative to the models directory) once installed. */
  verifyFiles: string[];
}

export type VoiceAsset = VoiceNpmPackageAsset | VoiceModelAsset;

const ORT_TARGET_DIRS: Record<string, string> = {
  "win32-x64": "win32/x64",
  "win32-arm64": "win32/arm64",
  "linux-x64": "linux/x64",
  "linux-arm64": "linux/arm64",
  "darwin-arm64": "darwin/arm64",
};

export const VOICE_ENGINE_PACKAGES: VoiceNpmPackageAsset[] = [
  {
    kind: "npm",
    id: "sherpa-onnx-node",
    name: "sherpa-onnx-node",
    version: "1.13.8",
    integrity: "sha512-MsDMBdhLFTZ1GwvcGSSQhnS7g/EA8OMH6IYysCVUOM7j8Icty9KRc0E6YT1A5fWBsZwRfKOeh88QC95aRvS8ag==",
    sizeBytes: 30_000,
  },
  {
    kind: "npm",
    id: "sherpa-onnx-win-x64",
    name: "sherpa-onnx-win-x64",
    version: "1.13.8",
    integrity: "sha512-oZF1c9VPOKtMwn83Bboc5XSWL+76BRoyB3eUuVnCknBKxwSULZU2Foia9VHWzU+n4I12rPsP6z6H9Rp1hD9o8g==",
    sizeBytes: 9_000_000,
    targets: ["win32-x64"],
  },
  {
    kind: "npm",
    id: "sherpa-onnx-linux-x64",
    name: "sherpa-onnx-linux-x64",
    version: "1.13.8",
    integrity: "sha512-6plnhjagsSeTntCgnlag86hWbs/uZE9Crms1LgOb68/1nKsIQjMd+WG519m+aPwT6TrsBOiEMzrx41t8sL5L5g==",
    sizeBytes: 12_000_000,
    targets: ["linux-x64"],
  },
  {
    kind: "npm",
    id: "sherpa-onnx-linux-arm64",
    name: "sherpa-onnx-linux-arm64",
    version: "1.13.8",
    integrity: "sha512-Tlg7a70b/Wge3OF8IgTHF9jhSVCsLyKQKhwc4BsJ5A+dL/SrFtGBjzuHp4XeLhiiOT7afCxX5PdSn/D4c8Lnuw==",
    sizeBytes: 14_000_000,
    targets: ["linux-arm64"],
  },
  {
    kind: "npm",
    id: "sherpa-onnx-darwin-arm64",
    name: "sherpa-onnx-darwin-arm64",
    version: "1.13.8",
    integrity: "sha512-FPNgJMgnWVl/KhRTIhG3KL3A4Om63Rn4YKXc9/uHY7SzLcvqLJLc/h7UBWJwduXvv7K18t5NpxHR6XgXn4sjWw==",
    sizeBytes: 12_000_000,
    targets: ["darwin-arm64"],
  },
  {
    kind: "npm",
    id: "onnxruntime-common",
    name: "onnxruntime-common",
    version: "1.30.0",
    integrity: "sha512-7fdVWjAID1dVhH/G8qK3APARunV4VkBFoCQAP7qp4Wkab0mrorvmc+sqiT+mKXOzDqdjN5j+/Z9nb4gzNPWcyA==",
    sizeBytes: 150_000,
  },
  {
    kind: "npm",
    id: "onnxruntime-node",
    name: "onnxruntime-node",
    version: "1.30.0",
    integrity: "sha512-twhs1C2C/BFkz1yc5OY0KIU2GUq6DURO7hD4bx5Q2Qy3nAMJwRXW8xU3NVczE29VA9lolLOYepoD8fjTGOfIqw==",
    sizeBytes: 110_000_000,
    // The package bundles binaries for every platform; extract only this host's.
    members: (target) => [
      "package/package.json",
      "package/dist",
      `package/bin/napi-v6/${ORT_TARGET_DIRS[target] ?? target.replace("-", "/")}`,
    ],
  },
];

const UNIFIED_ENGLISH_DIR = "sherpa-onnx-nemo-parakeet-unified-en-0.6b-int8-non-streaming";

export const VOICE_MODELS: VoiceModelAsset[] = [
  {
    kind: "model",
    id: "silero-vad",
    label: "Silero voice activity detector",
    url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
    sha256: "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6",
    sizeBytes: 643_854,
    fileName: "silero_vad.onnx",
    verifyFiles: ["silero_vad.onnx"],
  },
  {
    kind: "model",
    id: "parakeet-unified-en",
    label: "Parakeet Unified English speech recognition",
    url: `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${UNIFIED_ENGLISH_DIR}.tar.bz2`,
    sha256: "99f63605b3a85a54c250c0869670a687b7d6598a47bf2421515e1f839a76e150",
    sizeBytes: 501_350_460,
    archive: "tar.bz2",
    verifyFiles: [
      `${UNIFIED_ENGLISH_DIR}/encoder.int8.onnx`,
      `${UNIFIED_ENGLISH_DIR}/decoder.int8.onnx`,
      `${UNIFIED_ENGLISH_DIR}/joiner.int8.onnx`,
      `${UNIFIED_ENGLISH_DIR}/tokens.txt`,
    ],
  },
];

export const VOICE_MODEL_FILES = {
  vad: "silero_vad.onnx",
  asrDir: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
} as const;

/** Models installed only when someone chooses them, so they never join the required set. */
export const OPTIONAL_VOICE_MODELS: VoiceModelAsset[] = [
  {
    kind: "model",
    id: "parakeet-v3",
    label: "Parakeet TDT 0.6B v3 speech recognition",
    url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2",
    sha256: "5793d0fd397c5778d2cf2126994d58e9d56b1be7c04d13c7a15bb1b4eafb16bf",
    sizeBytes: 487_170_055,
    archive: "tar.bz2",
    verifyFiles: [
      "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/encoder.int8.onnx",
      "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/decoder.int8.onnx",
      "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/joiner.int8.onnx",
      "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/tokens.txt",
    ],
  },
];

/** Every recognizer that can be chosen. A setup needs one of them on disk to run. */
export const SPEECH_MODEL_ASSETS: VoiceModelAsset[] = [
  VOICE_MODELS.find((asset) => asset.id === DEFAULT_SPEECH_MODEL_ID)!,
  ...OPTIONAL_VOICE_MODELS,
];

export interface SpeechModel {
  id: SpeechModelId;
  /** The model's name in the transcription status. */
  label: string;
  /** Where its files are, under the models directory. */
  dir: string;
  /** Longest piece of speech the recognizer sees at once. The window was tested with this model. */
  maxChunkSeconds: number;
}

export const SPEECH_MODELS: readonly SpeechModel[] = [
  { id: "parakeet-v3", label: "Parakeet v3 (local)", dir: VOICE_MODEL_FILES.asrDir, maxChunkSeconds: 20 },
  { id: "parakeet-unified-en", label: "Parakeet Unified English (local)", dir: UNIFIED_ENGLISH_DIR, maxChunkSeconds: 12 },
];

export function resolveSpeechModel(id: SpeechModelId = DEFAULT_SPEECH_MODEL_ID): SpeechModel {
  return SPEECH_MODELS.find((model) => model.id === id)!;
}

export function currentVoiceTarget(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return `${platform}-${arch}`;
}

export function isVoiceTargetSupported(target = currentVoiceTarget()): boolean {
  return Object.hasOwn(ORT_TARGET_DIRS, target)
    && VOICE_ENGINE_PACKAGES.some((asset) => asset.targets?.includes(target) && asset.name.startsWith("sherpa-onnx-"));
}

export function selectVoiceEnginePackages(target = currentVoiceTarget()): VoiceNpmPackageAsset[] {
  return VOICE_ENGINE_PACKAGES.filter((asset) => !asset.targets || asset.targets.includes(target));
}

export interface VoicePaths {
  voiceDir: string;
  engineDir: string;
  modelsDir: string;
  downloadsDir: string;
}

export function resolveVoicePaths(runtimePaths: Pick<RuntimePaths, "dataDir" | "env">): VoicePaths {
  const override = runtimePaths.env.BRIDGE_VOICE_DIR?.trim();
  const voiceDir = override || join(runtimePaths.dataDir, "voice");
  return {
    voiceDir,
    engineDir: join(voiceDir, "engine"),
    modelsDir: join(voiceDir, "models"),
    downloadsDir: join(voiceDir, "downloads"),
  };
}
