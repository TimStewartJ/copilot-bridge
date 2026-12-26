import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { runConnection } from "../../annex/runtime.js";
import { CopilotBackend } from "../agent-backend/copilot-backend.js";
import { RUNTIME_FENCE_BUDGET_MS, RuntimeFenceError } from "../agent-backend/runtime-fence.js";
import { freezeLifecycleDeadlines, makeTestDir } from "./helpers.js";
import request from "supertest";
import { createChannel } from "../../annex/channel.js";
import { ANNEX_PROTOCOL } from "../../shared/annex.js";
import { isRecord } from "../../shared/is-record.js";
import { createAnnexService, type AnnexService } from "../annex-service.js";
import { createSessionManager } from "../session-manager.js";
import { SAFETY_SECTION } from "../session-instructions.js";
import { createTestApp } from "./test-app.js";

it.each(["interrupted startup", "lost acknowledgment", "late shutdown", "unsafe shutdown", "refused"] as const)(
  "gates worker reconnection on verified shutdown: %s", async scenario => {
    const start = vi.spyOn(CopilotBackend.prototype, "start").mockResolvedValue(undefined);
    vi.spyOn(CopilotBackend.prototype, "listModels").mockResolvedValue([{ id: "example", name: "Example" }]);
    const fence = vi.spyOn(CopilotBackend.prototype, "fence").mockResolvedValue();
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const stop = new AbortController();
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing listener port");
      const connected = once(server, "connection");
      const worker = new WebSocket(`ws://127.0.0.1:${address.port}`);
      await once(worker, "open");
      const [parent] = await connected as [WebSocket, unknown];
      const connect = () => runConnection(worker, makeTestDir("annex"), "pairing", stop.signal);
      if (scenario === "interrupted startup") {
        let finish!: () => void;
        const pending = new Promise<void>(resolve => { finish = resolve; });
        start.mockImplementation(() => { parent.terminate(); return pending; });
        fence.mockImplementation(async () => { finish(); await pending; });
        await expect(connect()).resolves.toBe(false);
        expect(CopilotBackend.prototype.listModels).not.toHaveBeenCalled();
        return;
      }
      const ready = once(parent, "message");
      const run = connect();
      const [frame] = await ready;
      const { id } = JSON.parse(String(frame));
      if (scenario === "refused") {
        parent.send(JSON.stringify({ id, error: "Invalid worker capabilities" }));
        await expect(run).rejects.toThrow("Invalid worker capabilities");
      } else if (scenario === "unsafe shutdown") {
        fence.mockRejectedValue(new RuntimeFenceError("Unknown owner", false));
        parent.terminate();
        await expect(run).rejects.toThrow("Unknown owner");
      } else if (scenario === "lost acknowledgment") {
        fence.mockRejectedValueOnce(new RuntimeFenceError("Snapshot unavailable", true));
        parent.terminate();
        await run;
        expect(fence.mock.instances[1]).toBe(fence.mock.instances[0]);
      } else {
        freezeLifecycleDeadlines();
        let confirm!: () => void;
        const pending = new Promise<void>(resolve => { confirm = resolve; });
        fence.mockReturnValue(pending);
        const outcome = vi.fn();
        void run.then(outcome, outcome);
        parent.send(JSON.stringify({ id }));
        parent.close();
        await vi.waitFor(() => expect(fence).toHaveBeenCalled());
        await vi.advanceTimersByTimeAsync(RUNTIME_FENCE_BUDGET_MS);
        expect(outcome).not.toHaveBeenCalled();
        confirm();
        stop.abort();
        await run;
      }
    } finally {
      stop.abort();
      vi.useRealTimers();
      vi.restoreAllMocks();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  },
);

function createParent(installerDir?: string) {
  const { ctx, db, cleanup } = createTestApp();
  const parent = createAnnexService(db, ctx, ctx.runtimePaths!.dataDir, installerDir);
  ctx.annex = parent;
  const manager = createSessionManager(ctx, { config: { sessionMcpServers: {} } });
  ctx.sessionManager = manager;
  return { ctx, db, parent, manager, cleanup };
}

async function inviteWorker(parent: AnnexService) {
  const { port, code } = await parent.invite();
  const key = randomBytes(32).toString("hex");
  const pair = (protocol: number) => fetch(`http://127.0.0.1:${port}/pair`, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ protocol, key, name: "Lab", code }) });
  const connect = () => new WebSocket(`ws://127.0.0.1:${port}/connect/${ANNEX_PROTOCOL}`,
    { headers: { Authorization: `Bearer ${key}` } });
  return { port, pair, connect };
}

it("offers the paired Bridge's installer only before ready, without selecting an updating worker", async () => {
  const dir = makeTestDir("annex-installers");
  const release = "a".repeat(64);
  const target = "b".repeat(64);
  const script = `$release = '${target}'\r\nWrite-Output 'Example'\r\n`;
  await writeFile(join(dir, "install-annex.sh"), "release=__RELEASE__\n");
  await writeFile(join(dir, "install-annex.ps1"), script);
  const { parent, manager, cleanup } = createParent(dir);
  try {
    const { port, pair, connect } = await inviteWorker(parent);
    const { id } = await (await pair(ANNEX_PROTOCOL)).json();
    parent.approve(id);
    await expect(once(new WebSocket(`ws://127.0.0.1:${port}/connect/${ANNEX_PROTOCOL}`), "open")).rejects.toThrow("403");
    const ws = connect();
    const [upgrade] = await Promise.all([once(ws, "upgrade"), once(ws, "open")]);
    expect(upgrade[0].headers["x-annex-updates"]).toBe("1");
    const wire = createChannel(ws, async () => {});
    const installed = { platform: "win32", release };
    const status = async () => (await parent.status()).devices[0];
    await expect(wire.call("update", { platform: "../install-annex.ps1", release })).rejects.toThrow();
    await expect(wire.call("update", { ...installed, blocked: "invalid" })).rejects.toThrow();
    await expect(wire.call("update", { platform: "linux", release })).rejects.toThrow("installer unavailable");
    await writeFile(join(dir, "install-annex.sh"), `release=${release}\n`);
    expect(await wire.call("update", { platform: "linux", release })).toEqual({ kind: "current", release });
    expect(await wire.call("update", { ...installed, blocked: target })).toEqual({ kind: "blocked", release: target });
    expect(await wire.call("update", installed)).toEqual({ kind: "install", release: target,
      sha256: createHash("sha256").update(script).digest("hex"), installer: Buffer.from(script).toString("base64") });
    expect(await status()).toMatchObject({ state: "offline", update: "updating" });
    await expect(manager.createSession({ worker: "auto" })).rejects.toThrow("No matching worker");
    const ready = { ...installed, models: ["example"], localServers: 0 };
    await expect(wire.call("ready", { ...ready, update: "updating" })).rejects.toThrow();
    await wire.call("ready", { ...ready, update: "failed" });
    expect(await status()).toMatchObject({ state: "ready", update: "failed", release });
    await expect(wire.call("update", installed)).rejects.toThrow();
    ws.close();
    await wire.closed;
    await vi.waitFor(async () => expect(await status()).toEqual({ id, name: "Lab", state: "offline" }));
  } finally {
    await manager.shutdown();
    await cleanup();
  }
});

it("keeps two native sessions on one device, their journals and authority separate after revoke", async () => {
  const { ctx, db, parent, manager, cleanup } = createParent();
  try {
    expect((await parent.status()).port).toBeNull();
    const { port, pair, connect } = await inviteWorker(parent);
    expect((await pair(1)).status).toBe(400);
    const { id } = await (await pair(ANNEX_PROTOCOL)).json();
    expect((await pair(ANNEX_PROTOCOL)).status).toBe(403);
    expect((await fetch(`http://127.0.0.1:${port}/api/sessions`)).status).toBe(404);
    await expect(once(connect(), "open")).rejects.toThrow("425");
    const ui = createTestApp({ annex: parent });
    try {
      const approve = () => request(ui.app).post(`/api/annex/${id}/approve`);
      await approve().send({}).expect(400);
      await approve().send({ grant: "execution" }).expect(200);
    } finally { await ui.cleanup(); }
    const ws = connect();
    await once(ws, "open");
    const handles = new Map<string, string>();
    const sentSections: unknown[] = [];
    const logs = new Map<string, Buffer>();
    const wire = createChannel(ws, async (method, data) => {
      const s = String(data.id);
      if (method === "models") return [{ id: "example" }];
      if (method === "create") {
        handles.set(s, String(data.handle));
        const config = isRecord(data.config) ? data.config : {};
        if (isRecord(config.systemMessage)) sentSections.push(config.systemMessage.sections);
        logs.set(s, Buffer.from(JSON.stringify({ id: randomUUID(), type: "user.message",
          timestamp: new Date().toISOString(), data: { content: s } }) + "\n"));
        return { excluded: [] };
      }
      if (method === "journal") {
        const log = logs.get(s)!;
        return { size: log.length, bytes: log.subarray(Number(data.offset)).toString("base64") };
      }
      return undefined;
    });
    await wire.call("ready", { platform: "linux", models: ["example"], localServers: 0 });
    expect((await parent.status()).devices[0]).toMatchObject({ state: "ready", update: "legacy" });
    const create = () => manager.createSession({ worker: "auto", model: "example" });
    const [a, b] = (await Promise.all([create(), create()])).map(c => c.sessionId);
    expect(handles.get(a)).not.toEqual(handles.get(b));
    // An older worker would apply an override whose function was lost in transit.
    expect(sentSections).toHaveLength(2);
    for (const sections of sentSections) {
      expect(isRecord(sections) && Object.values(sections).every(s => isRecord(s) && typeof s.action === "string")).toBe(true);
      expect(sections).not.toHaveProperty("runtime_instructions");
      expect(sections).toHaveProperty("safety", { action: "replace", content: SAFETY_SECTION });
    }
    expect(manager.isSessionWarm(a)).toBe(true);
    expect(manager.isSessionWarm(b)).toBe(true);
    await expect(wire.call("tool", { handle: handles.get(a), name: "self_restart", args: {}, toolCallId: "one" })).rejects.toThrow();
    const copy = createAnnexService(db, { ...ctx, isStaging: true }, "other");
    expect(await copy.status()).toEqual({ port: null, devices: [] });
    parent.revoke(id);
    await wire.closed;
    await expect(once(connect(), "open")).rejects.toThrow("403");
    for (const s of [a, b]) {
      expect(manager.isSessionBusy(s)).toBe(false);
      expect(() => manager.startWork(s, "offline")).toThrow();
      expect((await manager.readMessagesFromDisk(s)).messages[0]).toMatchObject({ content: s });
    }
    await expect(create()).rejects.toThrow();
  } finally {
    await manager.shutdown();
    await cleanup();
  }
});
