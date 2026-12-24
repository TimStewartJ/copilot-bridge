import express from "express";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { SpeechSetup } from "../speech-setup.js";
import { createVoiceRouter } from "../voice-router.js";
import type { VoiceRuntime } from "../voice-runtime.js";

function createSetup({ installing = false } = {}) {
  const install = vi.fn(async () => undefined);
  const updateSettings = vi.fn();
  const runtime = {
    installer: {
      getStatus: () => ({ installed: false, supported: true, target: "win32-x64", installing, assets: [], speechModels: [], totalBytes: 0, remainingBytes: 0 }),
      install,
    },
    engine: { status: { state: "stopped", loaded: false }, useSpeechModel: vi.fn() },
  } as unknown as VoiceRuntime;
  const setup = new SpeechSetup({ getSettings: () => ({ mcpServers: {} }), updateSettings }, runtime);
  return { app: express().use(express.json()).use("/voice", createVoiceRouter(setup)), install, updateSettings };
}

it("refuses a speech model change while a download is running", async () => {
  const { app, updateSettings } = createSetup({ installing: true });
  const res = await request(app).patch("/voice/chat-mic").send({ speechModel: "parakeet-v3" });
  expect(res.status).toBe(409);
  expect(res.body.error).toContain("current download");
  expect(updateSettings).not.toHaveBeenCalled();
});

it("serves status and rejects cross-site installs", async () => {
  const { app, install } = createSetup();
  const status = await request(app).get("/voice/status");
  expect(status.body).toMatchObject({ install: { installed: false }, engine: { state: "stopped" }, chatMic: { speechModel: "parakeet-unified-en" } });
  await request(app).post("/voice/install").set("sec-fetch-site", "cross-site").expect(403);
  expect(install).not.toHaveBeenCalled();
  await request(app).post("/voice/install").set("sec-fetch-site", "same-origin").expect(202);
  expect(install).toHaveBeenCalled();
});
