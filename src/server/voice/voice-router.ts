// REST routes for the local speech engine behind the chat mic (mounted under /api/voice).
import express from "express";
import { SPEECH_MODEL_IDS, type ChatMicSettings, type SpeechModelId } from "../../shared/chat-mic.js";
import { SettingsValidationError } from "../settings-store.js";
import type { SpeechSetup } from "./speech-setup.js";

/** Rejects requests a browser marks as cross-site (CSRF guard for side-effecting routes). */
function rejectCrossSite(req: express.Request, res: express.Response): boolean {
  const site = req.get("sec-fetch-site")?.toLowerCase();
  if (site && site !== "same-origin" && site !== "same-site" && site !== "none") {
    res.status(403).json({ error: "Voice requests must come from the Bridge UI." });
    return true;
  }
  return false;
}

export function createVoiceRouter(setup: SpeechSetup): express.Router {
  const router = express.Router();

  router.get("/status", (_req, res) => {
    res.json(setup.getStatus());
  });

  router.post("/install", (req, res) => {
    if (rejectCrossSite(req, res)) return;
    const status = setup.installer.getStatus();
    if (!status.supported) {
      return res.status(400).json({ error: `The local speech engine isn't supported on ${status.target}.`, status });
    }
    void setup.installer.install().catch(() => undefined);
    res.status(202).json(setup.installer.getStatus());
  });

  router.patch("/chat-mic", (req, res) => {
    if (rejectCrossSite(req, res)) return;
    const body = req.body && typeof req.body === "object" ? req.body as Record<string, unknown> : {};
    const patch: ChatMicSettings = {};
    if ("speechModel" in body) {
      if (!SPEECH_MODEL_IDS.includes(body.speechModel as SpeechModelId)) return res.status(400).json({ error: "Unknown speech model." });
      patch.speechModel = body.speechModel as SpeechModelId;
    }
    if ("keepHeldRecordings" in body) patch.keepHeldRecordings = body.keepHeldRecordings as boolean;
    try {
      setup.updateChatMic(patch);
      res.json(setup.getStatus());
    } catch (error) {
      res.status(error instanceof SettingsValidationError ? 400 : 409).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  return router;
}
