// Messages exchanged between Bridge and the isolated speech engine child process.
import type { SpeechCoverage } from "../../shared/chat-mic.js";

export interface VoiceEngineInitOptions {
  engineDir: string;
  modelsDir: string;
  /** The recognizer to load: its directory under modelsDir and the window it was tested with. */
  asr: { dir: string; maxChunkSeconds: number };
  asrThreads: number;
}

export type VoiceEngineRequest =
  | { type: "init"; id: number; options: VoiceEngineInitOptions }
  | { type: "load"; id: number }
  | { type: "transcribe_file"; id: number; filePath: string };

export interface VoiceEngineReadyInfo {
  runtimeMs: number;
  sherpaVersion?: string;
  onnxruntimeVersion?: string;
  scheduling?: string;
}

export interface VoiceEngineLoadResult {
  loadMs: number;
  warmupMs: number;
}

export interface VoiceClipChunk {
  startSeconds: number;
  endSeconds: number;
  words: number;
}

export interface VoiceClipTranscription {
  text: string;
  audioSeconds: number;
  speechSeconds: number;
  chunks: number;
  /** Where each recognizer chunk sat in the recording and how many words it returned. */
  chunkDetails?: VoiceClipChunk[];
  /** How well the words cover the speech; null when the recognizer gave no usable timing. */
  coverage: SpeechCoverage | null;
  /** The engine process's highest resident memory so far, in bytes. */
  peakMemoryBytes?: number;
  ms: number;
  /** How the recording arrived: compressed by the browser, or the WAV every browser can send. */
  format: "wav" | "opus";
  /** Size of the uploaded recording. */
  bytes: number;
}

export type VoiceEngineResponse =
  | { type: "result"; id: number; ok: true; value: unknown }
  | { type: "result"; id: number; ok: false; error: string }
  | { type: "log"; level: "info" | "warn" | "error"; message: string };
