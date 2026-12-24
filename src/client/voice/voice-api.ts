import { API_BASE } from "../api";
import type { ChatMicSettings, SpeechModelId } from "../../shared/chat-mic.js";

export interface VoiceInstallAsset {
  id: string;
  label: string;
  kind: "npm" | "model";
  sizeBytes: number;
  installed: boolean;
}

export interface VoiceInstallStatus {
  supported: boolean;
  target: string;
  installed: boolean;
  installing: boolean;
  progress?: {
    assetId: string;
    label: string;
    phase: "downloading" | "verifying" | "extracting";
    receivedBytes: number;
    totalBytes: number;
    overallFraction: number;
  };
  error?: string;
  totalBytes: number;
  remainingBytes: number;
  assets?: VoiceInstallAsset[];
}

export interface ChatMicStatus {
  speechModel: SpeechModelId;
  /** A model being downloaded; it takes over once it is verified. */
  pendingSpeechModel?: SpeechModelId;
  models: Array<{ id: SpeechModelId; label: string; installed: boolean; sizeBytes?: number }>;
  keepHeldRecordings: boolean;
}

export interface VoiceStatus {
  install: VoiceInstallStatus;
  engine: { state: "stopped" | "starting" | "ready" | "failed"; detail?: string; loaded: boolean };
  chatMic: ChatMicStatus;
}

async function readError(res: Response): Promise<string> {
  const body = await res.json().catch(() => undefined) as { error?: string } | undefined;
  return body?.error ?? res.statusText ?? `HTTP ${res.status}`;
}

export async function fetchVoiceStatus(): Promise<VoiceStatus> {
  const res = await fetch(`${API_BASE}/api/voice/status`, { cache: "no-store" });
  if (!res.ok) throw new Error(await readError(res));
  return res.json() as Promise<VoiceStatus>;
}

export async function startVoiceInstall(): Promise<VoiceInstallStatus> {
  const res = await fetch(`${API_BASE}/api/voice/install`, { method: "POST" });
  if (!res.ok) throw new Error(await readError(res));
  return res.json() as Promise<VoiceInstallStatus>;
}

export async function patchChatMic(patch: ChatMicSettings): Promise<VoiceStatus> {
  const res = await fetch(`${API_BASE}/api/voice/chat-mic`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(await readError(res));
  return res.json() as Promise<VoiceStatus>;
}
