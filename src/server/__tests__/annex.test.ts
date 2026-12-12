import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { expect, it } from "vitest";
import WebSocket from "ws";
import request from "supertest";
import { createChannel } from "../../annex/channel.js";
import { ANNEX_PROTOCOL } from "../../shared/annex.js";
import { isRecord } from "../../shared/is-record.js";
import { createAnnexService } from "../annex-service.js";
import { createSessionManager } from "../session-manager.js";
import { createTestApp } from "./test-app.js";

it("keeps two native sessions on one device, their journals and authority separate after revoke", async () => {
  const { ctx, db, cleanup } = createTestApp();
  const parent = createAnnexService(db, ctx, ctx.runtimePaths!.dataDir);
  ctx.annex = parent;
  const manager = createSessionManager(ctx, { config: { sessionMcpServers: {} } });
  ctx.sessionManager = manager;
  try {
    expect((await parent.status()).port).toBeNull();
    const { port, code } = await parent.invite();
    const key = randomBytes(32).toString("hex");
    const pair = (protocol: number) => fetch(`http://127.0.0.1:${port}/pair`, { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ protocol, key, name: "Lab", code }) });
    expect((await pair(1)).status).toBe(400);
    const { id } = await (await pair(ANNEX_PROTOCOL)).json();
    expect((await pair(ANNEX_PROTOCOL)).status).toBe(403);
    expect((await fetch(`http://127.0.0.1:${port}/api/sessions`)).status).toBe(404);
    const connect = () => new WebSocket(`ws://127.0.0.1:${port}/connect/${ANNEX_PROTOCOL}`,
      { headers: { Authorization: `Bearer ${key}` } });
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
    const create = () => manager.createSession({ worker: "auto", model: "example" });
    const [a, b] = (await Promise.all([create(), create()])).map(c => c.sessionId);
    expect(handles.get(a)).not.toEqual(handles.get(b));
    // An older worker would apply an override whose function was lost in transit.
    expect(sentSections).toHaveLength(2);
    for (const sections of sentSections) {
      expect(isRecord(sections) && Object.values(sections).every(s => isRecord(s) && typeof s.action === "string")).toBe(true);
      expect(sections).not.toHaveProperty("runtime_instructions");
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
