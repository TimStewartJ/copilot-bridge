import { createHash, randomBytes, randomUUID } from "node:crypto";
import { open as openFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getProcessHost } from "./process-host.js";
import express from "express";
import { WebSocketServer } from "ws";
import { ANNEX_PROTOCOL, MAX_ANNEX_INSTALLER_BYTES, annexInstallerRelease, isAnnexRelease,
  type AnnexDevice, type AnnexOffer, type AnnexStatus } from "../shared/annex.js";
import { createChannel, MAX_FRAME, type Channel } from "../annex/channel.js";
import { createListedSessionId } from "./unlisted-sessions.js";
import { AnnexBackend } from "./annex-backend.js";
import type { AppContext } from "./app-context.js";
import type { DatabaseSync } from "./db.js";
import type { SessionManager } from "./session-manager.js";
import type { DiskSession } from "./session-disk-reader.js";

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
type Device = { id: string; name: string; approved: number; keyHash: string | null };
type Chat = { id: string; device: string; title: string | null; created: string };
type Link = Pick<AnnexDevice, "platform" | "models" | "update" | "release"> & {
  channel: Channel; backend: AnnexBackend; manager?: SessionManager; retired?: Promise<void>;
};
type Platform = "linux" | "win32";
type Installer = Extract<AnnexOffer, { kind: "install" }>;

async function readInstaller(dir: string, platform: Platform): Promise<Installer> {
  const file = await openFile(join(dir, platform === "linux" ? "install-annex.sh" : "install-annex.ps1"));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_ANNEX_INSTALLER_BYTES) throw new Error("Invalid installer size.");
    const bytes = await file.readFile();
    if (bytes.length !== stat.size) throw new Error("Installer changed while reading.");
    const release = annexInstallerRelease(platform, new TextDecoder("utf8", { fatal: true }).decode(bytes));
    if (!release) throw new Error("Missing installer release.");
    return { kind: "install", release, sha256: hash(bytes), installer: bytes.toString("base64") };
  } finally { await file.close(); }
}

export function createAnnexService(db: DatabaseSync, ctx: AppContext, dataDir: string,
  installerDir = fileURLToPath(new URL("../../dist/", import.meta.url))) {
  // Protocol 1 approvals never grant shell access. Staging must not accept production keys.
  const scope = `${ANNEX_PROTOCOL}:${ctx.isStaging ? dataDir : "live"}`;
  const home = join(dataDir, "annex-mirror");
  db.exec(`
    CREATE TABLE IF NOT EXISTS annex_listener (scope TEXT PRIMARY KEY, port INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS annex_devices (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, name TEXT NOT NULL, keyHash TEXT UNIQUE, approved INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS annex_chats (
      id TEXT PRIMARY KEY, device TEXT NOT NULL, title TEXT, created TEXT NOT NULL, requestId TEXT UNIQUE
    );
  `);
  const connections = new Map<string, Link>();
  const changed = (sessionId?: string) => ctx.globalBus.emit({ type: "sessions:changed", sessionId });
  const lookup = db.prepare(`SELECT c.* FROM annex_chats c JOIN annex_devices d ON d.id=c.device WHERE c.id=? AND d.scope=?`);
  const chat = (id: string) => lookup.get(id, scope) as Chat | undefined;
  function requireChat(id: string) {
    const row = chat(id);
    if (!row) throw new Error("Chat not found on this Bridge.");
    return row;
  }
  const installers: Partial<Record<Platform, Promise<Installer>>> = {};
  async function offer(link: Link, { platform, release, blocked }: Record<string, unknown>): Promise<AnnexOffer> {
    if (link.manager || (platform !== "linux" && platform !== "win32") || !isAnnexRelease(release)
      || (blocked !== undefined && !isAnnexRelease(blocked))) throw new Error("Invalid worker update request.");
    const target = await (installers[platform] ??= readInstaller(installerDir, platform).catch(error => {
      delete installers[platform];
      console.warn("[annex] Installer unavailable:", error);
      throw new Error("Worker installer unavailable.");
    }));
    // The link may have become ready or been revoked during the read.
    if (link.manager || !link.channel.online()) throw new Error("Worker updates require a new connection.");
    if (target.release === release) return { kind: "current", release };
    if (target.release === blocked) return { kind: "blocked", release: target.release };
    link.update = "updating";
    return target;
  }
  function devices(): AnnexDevice[] {
    const rows = db.prepare("SELECT * FROM annex_devices WHERE scope=? ORDER BY name").all(scope) as Device[];
    return rows.map(({ id, name, approved, keyHash }) => {
      const link = connections.get(id);
      if (!keyHash || !approved || !link?.channel.online()) {
        return { id, name, state: !keyHash ? "revoked" : !approved ? "pending" : "offline" };
      }
      if (!link.manager) return { id, name, state: "offline", update: link.update };
      const { capacity } = link.manager.getRuntimeActivity();
      return { id, name, state: link.manager.getSessionCapacityWait() ? "full" : "ready",
        active: link.manager.getActiveSessions().length, capacity: capacity.contexts,
        platform: link.platform, models: link.models, update: link.update, release: link.release };
    });
  }
  const savedPort = () => (db.prepare("SELECT port FROM annex_listener WHERE scope=?").get(scope) as { port: number } | undefined)?.port;
  let server: Server | undefined;
  let opening: Promise<number> | undefined;
  let invitation: { code: string; expires: number } | undefined;
  const listener = express();
  listener.use(express.json({ limit: "4kb", inflate: false }));
  listener.post("/pair", (req, res) => {
    const { code, name, key, protocol } = req.body ?? {};
    if (protocol !== ANNEX_PROTOCOL || typeof name !== "string" || !/^[a-z0-9][a-z0-9 ._-]{0,47}$/i.test(name)
      || typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key) || name.trim() === "auto") return res.sendStatus(400);
    if (!invitation || Date.now() >= invitation.expires || code !== invitation.code) return res.sendStatus(403);
    if (devices().some(d => d.state !== "revoked" && d.name.toLowerCase() === name.trim().toLowerCase())) return res.sendStatus(409);
    const id = randomUUID();
    db.prepare("INSERT INTO annex_devices(id,scope,name,keyHash) VALUES(?,?,?,?)").run(id, scope, name.trim(), hash(key));
    invitation = undefined;
    res.json({ id });
  });
  listener.use(((error, _req, res, _next) => {
    console.warn("[annex] Request failed:", error instanceof Error ? error.name : "unknown");
    res.sendStatus(400);
  }) satisfies express.ErrorRequestHandler);

  function open() {
    return opening ??= new Promise<number>((resolve, reject) => {
      const http = createServer(listener);
      server = http;
      const gateway = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });
      gateway.on("headers", headers => headers.push("X-Annex-Updates: 1"));
      http.on("upgrade", (req, socket, head) => {
        const refuse = (status: number) => socket.end(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\n\r\n`);
        if (req.url !== `/connect/${ANNEX_PROTOCOL}`) return refuse(426);
        const key = req.headers.authorization;
        if (!key?.startsWith("Bearer ") || req.headers.origin) return refuse(403);
        const row = db.prepare("SELECT * FROM annex_devices WHERE scope=? AND keyHash=?").get(scope, hash(key.slice(7))) as Device | undefined;
        if (!row) return refuse(403);
        if (!row.approved) return refuse(425);
        const { id } = row;
        if (connections.has(id)) return refuse(409);
        gateway.handleUpgrade(req, socket, head, ws => {
          const channel = createChannel(ws, async (method, data) => {
            if (method === "update") return offer(link, data);
            if (method !== "ready") return backend.dispatch(method, data);
            const { platform, models, localServers, update, release } = data;
            if (link.manager || !Array.isArray(models) || !models.length || models.length > 256
              || !models.every(m => typeof m === "string" && m.length <= 128)
              || (platform !== "linux" && platform !== "win32") || typeof localServers !== "number"
              || !Number.isInteger(localServers) || localServers < 0 || localServers > 256
              || (release !== undefined && !isAnnexRelease(release))
              || (update !== undefined && update !== "current" && update !== "manual" && update !== "failed" && update !== "unavailable")) {
              throw new Error("Invalid worker capabilities.");
            }
            link.platform = platform;
            link.models = models;
            link.manager = ctx.sessionManager.attachAnnex(backend, home, localServers);
            link.update = update ?? "legacy";
            link.release = release;
            const rows = db.prepare("SELECT id FROM annex_chats WHERE device=? ORDER BY created DESC").all(id) as { id: string }[];
            void backend.catchUp(rows.map(row => row.id), s => ctx.eventBusRegistry.getBus(s)?.announceHistoryChange());
            changed();
          });
          const backend: AnnexBackend = new AnnexBackend(channel, home, s => chat(s)?.device === id && channel.online());
          const link: Link = { channel, backend };
          connections.set(id, link);
          link.retired = channel.closed.then(async () => {
            try { await link.manager?.detachAnnex(); await backend.drained(); }
            finally { connections.delete(id); changed(); }
          }).catch(error => console.error("[annex] Closing runtime:", error));
        });
      });
      http.once("error", reject);
      http.listen(savedPort() ?? 0, "127.0.0.1", () => {
        const address = http.address();
        if (!address || typeof address === "string") return reject(new Error("Worker endpoint did not start."));
        http.unref();
        try {
          db.prepare("INSERT OR REPLACE INTO annex_listener VALUES(?,?)").run(scope, address.port);
          resolve(address.port);
        } catch (error) { http.close(); reject(error); }
      });
    }).catch(error => { opening = undefined; throw error; });
  }
  if (savedPort()) void open().catch(error => console.error("[annex] Listener unavailable:", error));
  const connection = (id: string) => connections.get(chat(id)?.device ?? "");
  return {
    home, chat,
    live(id: string): SessionManager | undefined {
      const link = connection(id);
      return link?.channel.online() ? link.manager : undefined;
    },
    async status(): Promise<AnnexStatus> { return { port: savedPort() ? await open() : null, devices: devices() }; },
    async invite() {
      const port = await open();
      invitation = { code: randomBytes(18).toString("base64url"), expires: Date.now() + 300_000 };
      return { port, ...invitation };
    },
    approve(id: string) {
      if (!db.prepare("UPDATE annex_devices SET approved=1 WHERE scope=? AND id=? AND keyHash IS NOT NULL").run(scope, id).changes) {
        throw new Error("No pairing request for this device.");
      }
    },
    revoke(id: string) {
      if (!db.prepare("UPDATE annex_devices SET keyHash=NULL WHERE scope=? AND id=?").run(scope, id).changes) throw new Error("No such device.");
      connections.get(id)?.channel.terminate();
      changed();
    },
    async close() {
      if (opening) await opening;
      const links = [...connections.values()];
      for (const link of links) link.channel.terminate();
      if (server?.listening) {
        const http = server;
        await new Promise<void>(resolve => http.close(() => resolve()));
      }
      await Promise.all(links.map(l => l.retired));
    },
    async create(target: string, model: string | undefined, requestId: string | undefined,
      launch: (manager: SessionManager, id: string) => Promise<{ sessionId: string }>): Promise<{ sessionId: string }> {
      if (requestId) {
        const prior = db.prepare("SELECT id FROM annex_chats WHERE requestId=?").get(requestId) as { id: string } | undefined;
        if (prior) return { sessionId: requireChat(prior.id).id };
      }
      const device = devices().filter(d => d.state === "ready" && (target === "auto" || d.id === target || d.name === target)
        && (!model || d.models?.includes(model))).sort((a, b) => (a.active ?? 0) - (b.active ?? 0))[0];
      if (!device) throw new Error("No matching worker is ready. Check device capacity and model availability.");
      const uuid = createListedSessionId();
      const id = uuid.slice(0, 14) + "8aee" + uuid.slice(18);
      db.prepare("INSERT INTO annex_chats(id,device,created,requestId) VALUES(?,?,?,?)")
        .run(id, device.id, new Date().toISOString(), requestId ?? null);
      try { return await launch(connections.get(device.id)!.manager!, id); }
      catch (error) {
        db.prepare("DELETE FROM annex_chats WHERE id=?").run(id);
        changed(id);
        throw error;
      }
    },
    ownsPeerRuntime(id: string) { return [...connections.values()].some(link => link.manager?.ownsPeerRuntime(id)); },
    active(): string[] { return [...connections.values()].flatMap(link => link.manager?.getActiveSessions() ?? []); },
    location(id: string) {
      const row = requireChat(id);
      return devices().find(d => d.id === row.device)!;
    },
    title(id: string, value: string, fallback = false) {
      db.prepare(`UPDATE annex_chats SET title=? WHERE id=? ${fallback ? "AND title IS NULL" : ""}`).run(value, requireChat(id).id);
      changed(id);
    },
    async remove(id: string) {
      requireChat(id);
      const manager = this.live(id);
      if (manager?.isSessionBusy(id)) throw new Error("Stop the remote turn before deleting this chat.");
      if (manager?.isSessionWarm(id) && !await manager.unloadIdleSession(id, "deleted")) {
        throw new Error("The worker still owns the session. Wait before deleting it.");
      }
      const link = connection(id);
      db.prepare("DELETE FROM annex_chats WHERE id=?").run(id);
      await link?.backend.drained();
      await getProcessHost().removeTree(join(home, "session-state", id));
      ctx.eventBusRegistry.deleteBus(id);
      changed(id);
    },
    list(ids?: readonly string[]): DiskSession[] {
      const rows = db.prepare(`SELECT c.*, d.name FROM annex_chats c JOIN annex_devices d ON d.id=c.device
        WHERE d.scope=? ${ids ? "AND c.id IN (SELECT value FROM json_each(?))" : ""}`)
        .all(scope, ...(ids ? [JSON.stringify(ids)] : [])) as (Chat & { name: string })[];
      return rows.map(row => ({ sessionId: row.id, startTime: row.created, modifiedTime: row.created,
        summary: row.title || `Chat on ${row.name}`, annexName: row.name, workspace: {} }));
    },
  };
}

export type AnnexService = ReturnType<typeof createAnnexService>;
