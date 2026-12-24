// Bridge-side client for the speech engine process: lazy start, routing, idle stop, crash recovery.
import { createRequire } from "node:module";
import { cpus } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getProcessHost, type HostChild } from "../process-host.js";
import type {
  VoiceClipTranscription,
  VoiceEngineInitOptions,
  VoiceEngineLoadResult,
  VoiceEngineReadyInfo,
  VoiceEngineRequest,
  VoiceEngineResponse,
} from "./voice-engine-protocol.js";
import type { VoicePaths } from "./voice-catalog.js";
import {
  currentVoiceTarget,
  resolveSpeechModel,
  type SpeechModel,
} from "./voice-catalog.js";

export type VoiceEngineState = "stopped" | "starting" | "ready" | "failed";

export interface VoiceEngineStatus {
  state: VoiceEngineState;
  detail?: string;
  info?: VoiceEngineReadyInfo;
  /** Whether speech recognition is loaded in the engine process. */
  loaded: boolean;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

const REQUEST_TIMEOUTS_MS = {
  init: 60_000,
  load: 180_000,
  transcribe_file: 600_000,
} as const;

const DEFAULT_IDLE_SHUTDOWN_MS = 10 * 60_000;

function clampThreads(value: number): number {
  return Math.max(1, Math.min(8, Math.round(value)));
}

export function defaultEngineThreads(logicalCpus = cpus().length): Pick<VoiceEngineInitOptions, "asrThreads"> {
  return { asrThreads: clampThreads(logicalCpus / 5) };
}

export function resolveEngineWorkerEntry(moduleUrl = import.meta.url): { entry: string; execArgv: string[] } {
  const isSource = moduleUrl.endsWith(".ts");
  const entry = join(dirname(fileURLToPath(moduleUrl)), `voice-engine-worker.${isSource ? "ts" : "js"}`);
  const execArgv = process.execArgv.filter((arg) => !arg.startsWith("--inspect"));
  if (isSource && !execArgv.some((arg) => arg.includes("tsx"))) {
    const tsxLoader = pathToFileURL(createRequire(moduleUrl).resolve("tsx/esm")).href;
    execArgv.push("--import", tsxLoader);
  }
  return { entry, execArgv };
}

export interface VoiceEngineOptions {
  paths: VoicePaths;
  env: NodeJS.ProcessEnv;
  idleShutdownMs?: number;
  logger?: Pick<Console, "log" | "warn" | "error">;
  spawn?: (entry: string, execArgv: string[], env: NodeJS.ProcessEnv) => HostChild;
}

export class VoiceEngine {
  private child?: HostChild;
  private stopCount = 0;
  private startPromise?: Promise<void>;
  private runtimeReady = false;
  private info?: VoiceEngineReadyInfo;
  private loaded = false;
  private loading?: Promise<void>;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly statusListeners = new Set<(status: VoiceEngineStatus) => void>();
  private requestSeq = 0;
  private statusValue: VoiceEngineStatus = { state: "stopped", loaded: false };
  private retainCount = 0;
  private idleTimer?: NodeJS.Timeout;
  private shuttingDown = false;
  private speechModelValue: SpeechModel = resolveSpeechModel();
  /** A retained engine finishes what it is doing before it reloads with another recognizer. */
  private reloadWhenReleased = false;
  private readonly logger: Pick<Console, "log" | "warn" | "error">;

  constructor(private readonly options: VoiceEngineOptions) {
    this.logger = options.logger ?? console;
  }

  get status(): VoiceEngineStatus {
    return this.statusValue;
  }

  get speechModel(): SpeechModel {
    return this.speechModelValue;
  }

  /** Only one recognizer loads at a time: a running engine stops and restarts on next use. */
  useSpeechModel(model: SpeechModel): void {
    if (model.id === this.speechModelValue.id) return;
    this.speechModelValue = model;
    if (!this.child) return;
    if (this.retainCount > 0) this.reloadWhenReleased = true;
    else void this.stop("speech model changed");
  }

  onStatus(listener: (status: VoiceEngineStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  /** Keeps the engine alive while a transcription is using it. */
  retain(): () => void {
    this.retainCount++;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.retainCount = Math.max(0, this.retainCount - 1);
      if (this.retainCount === 0 && this.child && this.reloadWhenReleased) {
        this.reloadWhenReleased = false;
        void this.stop("speech model changed");
      } else if (this.retainCount === 0 && this.child) {
        this.idleTimer = setTimeout(() => void this.stop("idle"), this.options.idleShutdownMs ?? DEFAULT_IDLE_SHUTDOWN_MS);
        this.idleTimer.unref();
      }
    };
  }

  /** Starts the engine process and its native runtime without loading any models. */
  ensureStarted(): Promise<void> {
    if (this.runtimeReady && this.child) return Promise.resolve();
    if (this.startPromise) return this.startPromise;
    this.shuttingDown = false;
    const run = this.start().finally(() => {
      if (this.startPromise === run) this.startPromise = undefined;
    });
    this.startPromise = run;
    return run;
  }

  /** Starts the engine if needed and loads speech recognition. */
  async ensureLoaded(): Promise<void> {
    await this.ensureStarted();
    if (this.loaded) return;
    if (this.loading) return this.loading;
    const child = this.child;
    this.setStatus({ state: "starting", detail: "Loading speech recognition", info: this.info, loaded: false });
    const run: Promise<void> = this.request<VoiceEngineLoadResult>({ type: "load", id: 0 }).then((result) => {
      if (this.child !== child) throw new Error("Speech engine stopped while loading models");
      this.loaded = true;
      this.logger.log(`[voice-engine] Loaded speech recognition in ${result.loadMs}ms (+${result.warmupMs}ms warmup)`);
    }).finally(() => {
      if (this.loading === run) this.loading = undefined;
      if (this.child === child && this.runtimeReady) this.setStatus({ state: "ready", info: this.info, loaded: this.loaded });
    });
    this.loading = run;
    return run;
  }

  private setStatus(status: VoiceEngineStatus): void {
    this.statusValue = status;
    for (const listener of this.statusListeners) {
      try {
        listener(status);
      } catch {
        // Status observers must not break engine lifecycle handling.
      }
    }
  }

  private buildChildEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...this.options.env };
    const target = currentVoiceTarget();
    const sherpaPackage = target.startsWith("win32") ? `sherpa-onnx-win-${process.arch}` : `sherpa-onnx-${target}`;
    const nativeDir = join(this.options.paths.engineDir, "node_modules", sherpaPackage);
    if (process.platform === "linux") {
      env.LD_LIBRARY_PATH = [nativeDir, env.LD_LIBRARY_PATH].filter(Boolean).join(":");
    } else if (process.platform === "darwin") {
      env.DYLD_LIBRARY_PATH = [nativeDir, env.DYLD_LIBRARY_PATH].filter(Boolean).join(":");
    }
    return env;
  }

  private async start(): Promise<void> {
    this.setStatus({ state: "starting", detail: "Starting speech engine", loaded: false });
    const { entry, execArgv } = resolveEngineWorkerEntry();
    const env = this.buildChildEnv();
    const stopsBeforeFork = this.stopCount;
    const child = this.options.spawn
      ? this.options.spawn(entry, execArgv, env)
      : await getProcessHost().fork(entry, [], {
        execArgv,
        env,
        serialization: "advanced",
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
    if (this.stopCount !== stopsBeforeFork) {
      // stop() ran while the process was being created and had nothing to stop yet.
      this.killChild(child);
      throw new Error("Speech engine stopped while starting");
    }
    this.child = child;
    child.stdout?.on("data", (chunk) => this.logger.log(`[voice-engine] ${String(chunk).trimEnd()}`));
    child.stderr?.on("data", (chunk) => this.logger.warn(`[voice-engine] ${String(chunk).trimEnd()}`));
    child.on("message", (message: VoiceEngineResponse) => this.onMessage(message));
    child.on("exit", (code, signal) => this.onExit(child, code, signal));
    child.on("error", (error) => this.logger.error("[voice-engine] Child process error:", error));

    try {
      const info = await this.request<VoiceEngineReadyInfo>({
        type: "init",
        id: 0,
        options: {
          engineDir: this.options.paths.engineDir,
          modelsDir: this.options.paths.modelsDir,
          asr: { dir: this.speechModelValue.dir, maxChunkSeconds: this.speechModelValue.maxChunkSeconds },
          ...defaultEngineThreads(),
        },
      });
      if (this.child !== child) throw new Error("Speech engine stopped while starting");
      this.logger.log(`[voice-engine] Runtime ready in ${info.runtimeMs}ms (${info.scheduling ?? "default scheduling"})`);
      this.info = info;
      this.runtimeReady = true;
      this.setStatus({ state: "ready", info, loaded: this.loaded });
      if (this.retainCount === 0) this.retain()();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.logger.error(`[voice-engine] Failed to start: ${detail}`);
      this.runtimeReady = false;
      this.setStatus({ state: "failed", detail, loaded: false });
      this.killChild(child);
      throw error;
    }
  }

  private onMessage(message: VoiceEngineResponse): void {
    switch (message.type) {
      case "log":
        this.logger[message.level === "info" ? "log" : message.level](`[voice-engine] ${message.message}`);
        return;
      case "result": {
        const request = this.pending.get(message.id);
        if (!request) return;
        this.pending.delete(message.id);
        clearTimeout(request.timer);
        if (message.ok) request.resolve(message.value);
        else request.reject(new Error(message.error));
        return;
      }
    }
  }

  private onExit(child: HostChild, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return;
    this.child = undefined;
    this.runtimeReady = false;
    this.info = undefined;
    this.loaded = false;
    this.loading = undefined;
    const detail = `Speech engine exited (${signal ?? code ?? "unknown"})`;
    for (const [id, request] of this.pending) {
      clearTimeout(request.timer);
      request.reject(new Error(detail));
      this.pending.delete(id);
    }
    if (this.shuttingDown || this.statusValue.state === "stopped") {
      this.setStatus({ state: "stopped", loaded: false });
      return;
    }
    this.logger.warn(`[voice-engine] ${detail}`);
    this.setStatus({ state: "failed", detail, loaded: false });
  }

  private request<T>(
    message: VoiceEngineRequest & { id: number },
    timeoutOverrideMs?: number,
  ): Promise<T> {
    const child = this.child;
    if (!child || !child.connected) return Promise.reject(new Error("Speech engine is not running"));
    const id = ++this.requestSeq;
    const timeoutMs = timeoutOverrideMs ?? REQUEST_TIMEOUTS_MS[message.type as keyof typeof REQUEST_TIMEOUTS_MS] ?? 30_000;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Speech engine ${message.type} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      child.send({ ...message, id }, (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  /** Transcribes a recorded WAV file, loading speech recognition first if needed. */
  async transcribeFile(filePath: string, options: { timeoutMs?: number } = {}): Promise<VoiceClipTranscription> {
    await this.ensureLoaded();
    return this.request<VoiceClipTranscription>({ type: "transcribe_file", id: 0, filePath }, options.timeoutMs);
  }

  private killChild(child: HostChild): void {
    if (this.child === child) this.child = undefined;
    try {
      child.kill();
    } catch {
      // Already exited.
    }
  }

  async stop(reason: string): Promise<void> {
    this.stopCount += 1;
    const child = this.child;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (!child) {
      this.setStatus({ state: "stopped", loaded: false });
      return;
    }
    this.shuttingDown = true;
    this.logger.log(`[voice-engine] Stopping (${reason})`);
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    try {
      child.disconnect();
    } catch {
      // Channel already closed.
    }
    const timer = setTimeout(() => this.killChild(child), 3_000);
    await exited;
    clearTimeout(timer);
    if (this.child === child) this.child = undefined;
    this.runtimeReady = false;
    this.loaded = false;
    this.setStatus({ state: "stopped", loaded: false });
  }
}
