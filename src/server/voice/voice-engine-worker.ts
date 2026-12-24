// Speech engine child process, so a native crash or heavy CPU never takes down the Bridge.
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { preferHighPerformanceScheduling } from "../platform.js";
import {
  type VoiceClipChunk,
  type VoiceClipTranscription,
  type VoiceEngineInitOptions,
  type VoiceEngineLoadResult,
  type VoiceEngineReadyInfo,
  type VoiceEngineRequest,
  type VoiceEngineResponse,
} from "./voice-engine-protocol.js";
import { CLIP_CHUNK_PLAN, isLexicalToken, joinTranscripts, measureSpeechCoverage, planSpeechChunks, type SampleRange } from "./voice-clip.js";
import { decodeRecording } from "./voice-recording.js";
import { VOICE_MODEL_FILES } from "./voice-catalog.js";

const SAMPLE_RATE = 16_000;
const VAD_WINDOW = 512;
/** A clip scan yields after this many windows: about two seconds of audio. */
const VAD_YIELD_WINDOWS = 64;
/** Clips this short are decoded even with no speech detected, in case it missed quiet talking. */
const CLIP_FALLBACK_MAX_SAMPLES = 30 * SAMPLE_RATE;
/** Allocate per request instead of a growing arena: lower peak memory on long clips, same speed. */
const ASR_SESSION_CONFIG = "EnableCpuMemArena=0\nEnableMemPattern=0\n";

interface SherpaVad {
  acceptWaveform(samples: Float32Array): void;
  isEmpty(): boolean;
  front(enableExternalBuffer?: boolean): { start: number; samples: Float32Array };
  pop(): void;
  flush(): void;
  reset(): void;
}

interface SherpaOfflineStream {
  acceptWaveform(input: { sampleRate: number; samples: Float32Array }): void;
}

interface SherpaRecognizer {
  createStream(): SherpaOfflineStream;
  decodeAsync(stream: SherpaOfflineStream): Promise<void>;
  getResult(stream: SherpaOfflineStream): { text: string; tokens?: string[]; timestamps?: number[] };
}

/** What the recognizer returned for one piece of audio, with its timing when it gave any. */
interface RecognizedSpeech {
  text: string;
  tokens: string[];
  timestamps: number[];
}

interface SherpaModule {
  version?: string;
  onnxruntimeVersion?: string;
  Vad: new (config: Record<string, unknown>, bufferSeconds: number) => SherpaVad;
  LinearResampler: new (inputSampleRate: number, outputSampleRate: number) => { flush(samples: Float32Array): Float32Array };
  OfflineRecognizer: { createAsync(config: Record<string, unknown>): Promise<SherpaRecognizer> };
}

function send(message: VoiceEngineResponse): void {
  process.send?.(message);
}

function log(level: "info" | "warn" | "error", message: string): void {
  send({ type: "log", level, message });
}

let options: VoiceEngineInitOptions | undefined;
let sherpa: SherpaModule | undefined;
let recognizer: SherpaRecognizer | undefined;
let loading: Promise<number> | undefined;
/** Recordings run one at a time, file read to last chunk: they share one speech detector. */
let clipChain: Promise<unknown> = Promise.resolve();
let clipVad: SherpaVad | undefined;

function modelPath(...segments: string[]): string {
  return join(options!.modelsDir, ...segments);
}

function runtime(): SherpaModule {
  if (!sherpa || !options) throw new Error("Speech engine is not initialized");
  return sherpa;
}

function createVad(maxSpeechDuration: number): SherpaVad {
  return new (runtime().Vad)({
    sileroVad: {
      model: modelPath(VOICE_MODEL_FILES.vad),
      threshold: 0.5,
      minSilenceDuration: 0.3,
      minSpeechDuration: 0.1,
      windowSize: VAD_WINDOW,
      maxSpeechDuration,
    },
    sampleRate: SAMPLE_RATE,
    numThreads: 1,
    provider: "cpu",
    debug: false,
  }, 60);
}

async function init(initOptions: VoiceEngineInitOptions): Promise<VoiceEngineReadyInfo> {
  const started = performance.now();
  options = initOptions;
  const scheduling = await preferHighPerformanceScheduling();
  const requireFromEngine = createRequire(join(initOptions.engineDir, "package.json"));
  // Load ort first, always: Windows reuses the first onnxruntime DLL and sherpa's is older.
  requireFromEngine("onnxruntime-node");
  sherpa = requireFromEngine("sherpa-onnx-node") as SherpaModule;
  return {
    runtimeMs: Math.round(performance.now() - started),
    sherpaVersion: sherpa.version,
    onnxruntimeVersion: sherpa.onnxruntimeVersion,
    scheduling: scheduling.detail,
  };
}

/** Loads the recognizer and warms it up; resolves with the warmup time. */
async function loadRecognizer(): Promise<number> {
  const sherpaModule = runtime();
  const settings = options!;
  const asrDir = settings.asr.dir;
  const sessionConfig = join(settings.engineDir, "asr-session.conf");
  await writeFile(sessionConfig, ASR_SESSION_CONFIG);
  const created = await sherpaModule.OfflineRecognizer.createAsync({
    featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: modelPath(asrDir, "encoder.int8.onnx"),
        decoder: modelPath(asrDir, "decoder.int8.onnx"),
        joiner: modelPath(asrDir, "joiner.int8.onnx"),
      },
      tokens: modelPath(asrDir, "tokens.txt"),
      numThreads: settings.asrThreads,
      provider: `cpu:${sessionConfig}`,
      debug: 0,
      modelType: "nemo_transducer",
    },
  });
  const warmupStarted = performance.now();
  await decodeNow(created, new Float32Array(SAMPLE_RATE));
  recognizer = created;
  return performance.now() - warmupStarted;
}

async function load(): Promise<VoiceEngineLoadResult> {
  runtime();
  const started = performance.now();
  if (!recognizer) loading ??= loadRecognizer().finally(() => { loading = undefined; });
  const warmupMs = await loading ?? 0;
  return { loadMs: Math.round(performance.now() - started), warmupMs: Math.round(warmupMs) };
}

async function decodeNow(target: SherpaRecognizer, samples: Float32Array): Promise<RecognizedSpeech> {
  const stream = target.createStream();
  stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
  await target.decodeAsync(stream);
  const result = target.getResult(stream);
  return { text: result.text.trim(), tokens: result.tokens ?? [], timestamps: result.timestamps ?? [] };
}

/** Feeds only chunk-sized pieces: on much longer input the recognizer drops whole sentences. */
async function decodeSpeech(
  samples: Float32Array,
  speech: readonly SampleRange[],
): Promise<{ text: string; chunks: number; chunkDetails: VoiceClipChunk[]; tokenStarts: number[] | null }> {
  const chunks = planSpeechChunks(speech, samples.length, {
    sampleRate: SAMPLE_RATE,
    ...CLIP_CHUNK_PLAN,
    maxChunkSeconds: options!.asr.maxChunkSeconds,
    samples,
  });
  const parts: string[] = [];
  const chunkDetails: VoiceClipChunk[] = [];
  let tokenStarts: number[] | null = [];
  for (const chunk of chunks) {
    const part = await decodeNow(recognizer!, samples.slice(chunk.start, chunk.end));
    parts.push(part.text);
    chunkDetails.push({
      startSeconds: Math.round((chunk.start / SAMPLE_RATE) * 100) / 100,
      endSeconds: Math.round((chunk.end / SAMPLE_RATE) * 100) / 100,
      words: part.text.split(/\s+/).filter(Boolean).length,
    });
    // Text with no timing to match cannot be checked against the detected speech.
    if (part.text && (part.tokens.length === 0 || part.tokens.length !== part.timestamps.length)) tokenStarts = null;
    if (tokenStarts) {
      for (let i = 0; i < part.tokens.length; i++) {
        if (isLexicalToken(part.tokens[i]!)) tokenStarts.push(chunk.start / SAMPLE_RATE + part.timestamps[i]!);
      }
    }
  }
  return { text: joinTranscripts(parts), chunks: chunks.length, chunkDetails, tokenStarts };
}

async function detectSpeech(samples: Float32Array): Promise<SampleRange[]> {
  const vad = clipVad ??= createVad(options!.asr.maxChunkSeconds);
  vad.reset();
  const segments: SampleRange[] = [];
  const drain = () => {
    while (!vad.isEmpty()) {
      const segment = vad.front(false);
      segments.push({ start: segment.start, end: segment.start + segment.samples.length });
      vad.pop();
    }
  };
  const window = new Float32Array(VAD_WINDOW);
  for (let offset = 0, scanned = 1; offset < samples.length; offset += VAD_WINDOW, scanned++) {
    const part = samples.subarray(offset, Math.min(offset + VAD_WINDOW, samples.length));
    window.fill(0);
    window.set(part);
    vad.acceptWaveform(window);
    drain();
    // A long clip is thousands of windows; a closed channel must still end the process promptly.
    if (scanned % VAD_YIELD_WINDOWS === 0) await yieldToEventLoop();
  }
  vad.flush();
  drain();
  return segments;
}

function transcribeFile(filePath: string): Promise<VoiceClipTranscription> {
  const run = clipChain.then(() => transcribeClip(filePath));
  clipChain = run.catch(() => undefined);
  return run;
}

async function transcribeClip(filePath: string): Promise<VoiceClipTranscription> {
  if (!recognizer) throw new Error("Speech recognition is not loaded");
  const started = performance.now();
  const file = await readFile(filePath);
  const recording = await decodeRecording(file, SAMPLE_RATE);
  const samples = recording.sampleRate === SAMPLE_RATE
    ? recording.samples
    : new (runtime().LinearResampler)(recording.sampleRate, SAMPLE_RATE).flush(recording.samples);
  const segments = await detectSpeech(samples);
  let speech = await decodeSpeech(samples, segments);
  if (speech.chunks === 0 && samples.length >= SAMPLE_RATE / 10 && samples.length <= CLIP_FALLBACK_MAX_SAMPLES) {
    speech = await decodeSpeech(samples, [{ start: 0, end: samples.length }]);
  }
  return {
    text: speech.text,
    audioSeconds: Math.round((samples.length / SAMPLE_RATE) * 100) / 100,
    speechSeconds: Math.round((segments.reduce((sum, segment) => sum + segment.end - segment.start, 0) / SAMPLE_RATE) * 100) / 100,
    chunks: speech.chunks,
    chunkDetails: speech.chunkDetails,
    coverage: speech.tokenStarts ? measureSpeechCoverage(segments, speech.tokenStarts, samples.length, SAMPLE_RATE) : null,
    peakMemoryBytes: process.resourceUsage().maxRSS * 1024,
    ms: Math.round(performance.now() - started),
    format: recording.format,
    bytes: file.length,
  };
}

async function handle(message: VoiceEngineRequest): Promise<void> {
  const id = message.id;
  try {
    let value: unknown;
    switch (message.type) {
      case "init":
        value = await init(message.options);
        break;
      case "load":
        value = await load();
        break;
      case "transcribe_file":
        value = await transcribeFile(message.filePath);
        break;
    }
    send({ type: "result", id, ok: true, value });
  } catch (error) {
    send({ type: "result", id, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}

process.on("message", (message: VoiceEngineRequest) => {
  void handle(message).catch((error) => log("error", `Unhandled engine error: ${String(error)}`));
});

// Exit with the parent: when Bridge stops or crashes the IPC channel closes.
process.on("disconnect", () => process.exit(0));
