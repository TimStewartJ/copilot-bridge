#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import WebSocket from "ws";
import { ANNEX_PROTOCOL, isWireId } from "../shared/annex.js";
import { isRecord } from "../shared/is-record.js";
import { MAX_FRAME } from "./channel.js";
import { runConnection, UnconfirmedWorkerShutdown, waitToRetry } from "./runtime.js";
import { WorkerRelease } from "./update.js";

const home = resolve(process.env.ANNEX_HOME ?? join(homedir(), ".bridge-annex"));
const identity = join(home, "pairing.json");
const shutdownGuard = join(home, "shutdown-unconfirmed");

function endpoint(input: string) {
  const url = new URL(input);
  if (url.username || url.password || url.search || url.hash || !(url.protocol === "https:"
    || (url.protocol === "http:" && url.hostname === "127.0.0.1"))) {
    throw new Error("Use a private HTTPS worker address (HTTP only for 127.0.0.1).");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url.href;
}

async function pair(address: string, name: string) {
  const url = endpoint(address);
  const key = randomBytes(32).toString("hex");
  await mkdir(home, { recursive: true, mode: 0o700 });
  console.log(`Pair only a trusted Bridge. ${url} can run commands, access files and install worker updates as this OS user.`);
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const code = await input.question("To grant access, enter the pairing code: ");
  input.close();
  const response = await fetch(`${url}pair`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: code.trim(), name, key, protocol: ANNEX_PROTOCOL }) });
  if (!response.ok) throw new Error(`Pairing refused (${response.status}). Check name, address and code.`);
  const result: unknown = await response.json();
  if (!isRecord(result) || !isWireId(result.id)) throw new Error("Not an Annex endpoint.");
  await writeFile(identity, JSON.stringify({ url, key, protocol: ANNEX_PROTOCOL }), { mode: 0o600, flag: "wx" });
  console.log(`Match ${name} (${result.id.slice(0, 8)}) and approve execution on the parent. Then start the worker.`);
}

async function start() {
  const dir = await realpath(home);
  if (await stat(shutdownGuard).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  })) {
    console.error(`Verify the old Copilot runtime is gone, then remove ${shutdownGuard} and restart.`);
    process.exitCode = 77;
    return;
  }
  const config: unknown = JSON.parse(await readFile(identity, "utf8"));
  if (!isRecord(config) || config.protocol !== ANNEX_PROTOCOL || typeof config.url !== "string" || typeof config.key !== "string") {
    throw new Error("Revoke the old pairing, remove pairing.json and pair again to allow execution.");
  }
  const url = new URL(`connect/${ANNEX_PROTOCOL}`, endpoint(config.url));
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const pairing = createHash("sha256").update(config.key).digest("hex");
  let release: WorkerRelease | undefined;
  try { release = await WorkerRelease.installed(dir); }
  catch (error) {
    if (process.env.ANNEX_TRIAL !== "1") throw error;
    console.error("[annex] Could not start trial:", error);
    process.exitCode = 76;
    return;
  }
  const stop = new AbortController();
  let connection: WebSocket | undefined;
  const close = () => { stop.abort(); connection?.terminate(); };
  process.once("SIGINT", close);
  // A service stop can reach both this process and the wrapper that forwards SIGTERM.
  process.on("SIGTERM", close);
  let retryMs = 3000;
  while (!stop.signal.aborted) {
    const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${config.key}` },
      handshakeTimeout: 10_000, maxPayload: MAX_FRAME, perMessageDeflate: false });
    connection = socket;
    let supportsUpdates = false;
    socket.once("upgrade", response => { supportsUpdates = response.headers["x-annex-updates"] === "1"; });
    const connected = await new Promise<boolean>(resolve => {
      socket.once("open", () => resolve(true));
      socket.once("error", err => { console.warn(err.message); resolve(false); });
      socket.once("unexpected-response", (_req, response) => {
        const status = response.statusCode;
        console.warn(`Parent refused connection (${status}).`);
        if (status === 403 || status === 426) stop.abort();
        socket.terminate();
        resolve(false);
      });
    });
    if (connected) {
      const registered = await runConnection(socket, dir, pairing, stop.signal, release, supportsUpdates);
      if (release?.trial && (registered === "fallback" || stop.signal.aborted)) await release.clearTrial();
      if (stop.signal.aborted) return;
      if (registered === "restart" || registered === "fallback") {
        if (registered === "fallback") console.warn("[annex] Trial failed. Returning to the installed release.");
        process.exitCode = registered === "restart" ? 75 : 76;
        return;
      }
      retryMs = registered ? 3000 : Math.min(30_000, retryMs * 2);
      if (!stop.signal.aborted) console.warn(`[annex] Copilot shutdown verified. Reconnecting in ${retryMs}ms.`);
    }
    if (!stop.signal.aborted) await waitToRetry(retryMs, stop.signal);
  }
}

const [action, address, name] = process.argv.slice(2);
try {
  if (action === "pair" && address && name) await pair(address, name);
  else if (action === "start") await start();
  else if (action === "login" || action === "check") {
    if (action === "login") await mkdir(home, { recursive: true, mode: 0o700 });
    if (action === "check") await import("koffi");
    const path = createRequire(import.meta.url).resolve("@github/copilot/npm-loader.js");
    const parameters = action === "login" ? ["login", "--device-code"] : ["--no-auto-update", "--version"];
    const login = spawn(process.execPath, [path, ...parameters], {
      cwd: action === "login" ? home : undefined, env: { ...process.env, COPILOT_HOME: join(home, "copilot") }, stdio: "inherit",
    });
    login.once("error", err => { console.error(err.message); process.exitCode = 1; });
    login.once("exit", code => { process.exitCode = code ?? 1; });
  } else console.log('bridge-annex login | bridge-annex pair <worker-url> "Device name" | bridge-annex start');
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  if (error instanceof UnconfirmedWorkerShutdown) {
    process.exitCode = 77;
    await writeFile(shutdownGuard, error.message, { mode: 0o600 });
    console.error(`Verify the old Copilot runtime is gone, then remove ${shutdownGuard} and restart.`);
  } else process.exitCode = 1;
}
