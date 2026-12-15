import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { annexInstallerRelease, isAnnexRelease, MAX_ANNEX_INSTALLER_BYTES } from "../shared/annex.js";
import { isRecord } from "../shared/is-record.js";
import type { Channel } from "./channel.js";

type Platform = "linux" | "win32";
const execute = promisify(execFile);
const UPDATE_RETRY_MS = 60 * 60_000;

async function readMarker(path: string) {
  try { return (await readFile(path, "utf8")).trim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function point(home: string, name: string, release: string) {
  const temp = join(home, `.annex-${randomUUID()}`);
  try {
    await writeFile(temp, release, { mode: 0o600, flag: "wx" });
    await rename(temp, join(home, name));
  } finally { await rm(temp, { force: true }); }
}

function installerBytes(platform: Platform, offer: Record<string, unknown>) {
  if (typeof offer.installer !== "string" || offer.installer.length > 4 * Math.ceil(MAX_ANNEX_INSTALLER_BYTES / 3)) {
    throw new Error("Invalid Annex installer size.");
  }
  const bytes = Buffer.from(offer.installer, "base64");
  if (bytes.length > MAX_ANNEX_INSTALLER_BYTES || createHash("sha256").update(bytes).digest("hex") !== offer.sha256
    || annexInstallerRelease(platform, bytes.toString("utf8")) !== offer.release) {
    throw new Error("Annex installer verification failed.");
  }
  return bytes;
}

async function stage(home: string, platform: Platform, bytes: Buffer, signal: AbortSignal) {
  const windows = platform === "win32";
  const script = join(home, `.annex-${randomUUID()}.${windows ? "ps1" : "sh"}`);
  // A candidate must not depend on PowerShell from a slot that can later be removed.
  const env = { ...process.env };
  const path = Object.keys(env).find(key => key.toUpperCase() === "PATH");
  if (path) env[path] = env[path]?.split(delimiter).filter(p => !p.startsWith(join(home, "releases"))).join(delimiter);
  delete env.ANNEX_SUPERVISOR;
  delete env.ANNEX_TRIAL;
  const command = windows ? join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "/bin/bash";
  try {
    await writeFile(script, bytes, { flag: "wx", mode: 0o600 });
    await execute(command, [...(windows ? ["-NoProfile", "-NonInteractive", "-File"] : []), script, "stage"],
      { cwd: home, env: { ...env, ANNEX_HOME: home }, windowsHide: true, timeout: 600_000, signal });
  } finally { await rm(script, { force: true }); }
}

export class WorkerRelease {
  private trialBase?: string;
  get trial() { return this.trialBase !== undefined; }

  private constructor(private home: string, private platform: Platform, readonly id: string) {}

  static async installed(home: string, entry = fileURLToPath(import.meta.url)) {
    const platform = process.platform;
    if (process.env.ANNEX_SUPERVISOR !== "1" || (platform !== "win32" && platform !== "linux")) return;
    const id = basename(dirname(dirname(entry)));
    if (!isAnnexRelease(id) || relative(join(home, "releases", id, "package", "worker.mjs"), entry)) return;
    const release = new WorkerRelease(home, platform, id);
    const current = await readMarker(join(home, "current"));
    if (current !== id) {
      if (process.env.ANNEX_TRIAL !== "1" || !isAnnexRelease(current) || await readMarker(join(home, "update-target")) !== id) {
        throw new Error("Annex release changed. Restart the worker.");
      }
      release.trialBase = current;
    }
    return release;
  }

  async check(channel: Pick<Channel, "call" | "online">, supported: boolean, signal: AbortSignal) {
    const { home, platform, id } = this;
    try {
      if (process.env.ANNEX_AUTO_UPDATE === "0" || await readMarker(join(home, "manual-updates")) !== undefined) return "manual";
      if (!supported) return "unavailable";
      const marker = join(home, "update-target");
      const attempted = await readMarker(marker);
      const blocked = attempted && attempted !== id && (await readMarker(join(home, "trial-pending")) === attempted
        || Date.now() - (await stat(marker)).mtimeMs < UPDATE_RETRY_MS) ? attempted : undefined;
      const offer = await channel.call("update", { platform, release: id, blocked });
      if (!isRecord(offer) || !isAnnexRelease(offer.release)) throw new Error("Invalid Annex update offer.");
      if (offer.kind === "current" && offer.release === id) return "current";
      if (offer.kind === "blocked" && offer.release === blocked) return "failed";
      if (offer.kind !== "install" || offer.release === id || offer.release === blocked || this.trial) {
        throw new Error("Unexpected Annex release.");
      }
      const bytes = installerBytes(platform, offer);
      if (!channel.online() || signal.aborted) return "unavailable";
      if (await readMarker(join(home, "current")) !== id) throw new Error("Annex release changed. Restart the worker.");
      // A crash or failed trial must not try the same build on every reconnect.
      await point(home, "update-target", offer.release);
      console.log(`[annex] Installing ${offer.release.slice(0, 8)} from the paired Bridge.`);
      try { await stage(home, platform, bytes, signal); }
      finally {
        if (signal.aborted && await readMarker(marker) === offer.release) await rm(marker);
      }
      if (signal.aborted) return "unavailable";
      const slot = join(home, "releases", offer.release);
      const entry = join(slot, "package", "worker.mjs");
      if (relative(entry, await realpath(entry))) throw new Error("Invalid Annex release path.");
      if (await readMarker(join(home, "update-target")) !== offer.release || await readMarker(join(home, "current")) !== id) {
        throw new Error("Annex release changed during installation.");
      }
      // Remains if the candidate dies before it can acknowledge readiness or safe fallback.
      await point(home, "trial-pending", offer.release);
      return "restart";
    } catch (error) {
      console.warn("[annex] Update failed; keeping the installed release:", error);
      return "failed";
    }
  }

  async clearTrial() {
    const marker = join(this.home, "trial-pending");
    if (await readMarker(marker) === this.id) await rm(marker, { force: true });
  }

  async confirm() {
    const { home, id, trialBase } = this;
    if (!trialBase) return;
    if (await readMarker(join(home, "current")) !== trialBase || await readMarker(join(home, "update-target")) !== id) {
      throw new Error("Annex release changed during trial.");
    }
    await point(home, "previous", trialBase);
    await point(home, "current", id);
    this.trialBase = undefined;
    console.log(`[annex] Activated ${id.slice(0, 8)}.`);
    try {
      await this.clearTrial();
      const slots = join(home, "releases");
      for (const dir of await readdir(slots, { withFileTypes: true })) {
        if (!dir.isDirectory() || !isAnnexRelease(dir.name) || dir.name === id || dir.name === trialBase) continue;
        const slot = join(slots, dir.name);
        try {
          if (await readMarker(join(slot, ".automatic")) !== dir.name) continue;
          const trash = join(slots, `.old-${randomUUID()}`);
          await rename(slot, trash);
          await rm(trash, { recursive: true, maxRetries: 3 });
        } catch (error) { console.warn(`[annex] Could not remove ${dir.name}:`, error); }
      }
    } catch (error) { console.warn("[annex] Could not remove an old release:", error); }
  }
}
