// Helm conversation routes under /api/helm; messages use the ordinary chat routes.
import express from "express";
import { parseHelmCard } from "../../shared/helm-card.js";
import { HELM_PIN_IMPORT_BATCH, isHelmPinId } from "../../shared/helm-pins.js";
import { HelmError, type HelmService } from "./helm-service.js";

function sendError(res: express.Response, error: unknown): void {
  if (error instanceof HelmError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  res.status(/restart/i.test(message) ? 503 : 500).json({ error: message });
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() && value.length <= 200 ? value.trim() : undefined;
}

export function createHelmRouter(helm: HelmService): express.Router {
  const router = express.Router();

  router.get("/settings", async (_req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      res.json(await helm.getSettings());
    } catch (error) {
      sendError(res, error);
    }
  });

  router.patch("/settings", async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      res.json(await helm.patchSettings(req.body));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/", async (_req, res) => {
    try {
      res.json(await helm.getState());
    } catch (error) {
      sendError(res, error);
    }
  });

  router.get("/pins", (_req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      res.json(helm.listPins());
    } catch (error) {
      sendError(res, error);
    }
  });

  router.put("/pins/:id", (req, res) => {
    const pinned: unknown = req.body?.pinned;
    if (!isHelmPinId(req.params.id) || typeof pinned !== "boolean") {
      return res.status(400).json({ error: "Provide a full chat ID and a boolean pinned value." });
    }
    try {
      helm.setPin(req.params.id, pinned);
      res.json({ ok: true });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/pins/import", (req, res) => {
    const ids: unknown = req.body?.sessionIds;
    if (!Array.isArray(ids) || ids.length > HELM_PIN_IMPORT_BATCH || !ids.every(isHelmPinId)) {
      return res.status(400).json({ error: "Invalid list of pinned chats." });
    }
    try {
      helm.importPins(ids);
      res.json({ ok: true });
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/conversations", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body as Record<string, unknown> : {};
    try {
      const card = parseHelmCard(body.card);
      if (body.card !== undefined && !card) throw new HelmError("Invalid or oversized card. Refresh Home and try again.", 400);
      const conversation = await helm.createConversation({ model: optionalString(body.model), card });
      res.status(201).json(conversation);
    } catch (error) {
      sendError(res, error);
    }
  });

  /** Reset: clears the current conversation without deleting anything. */
  router.post("/fresh", async (_req, res) => {
    try {
      res.json(await helm.startFresh());
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post("/conversations/:id/resume", async (req, res) => {
    try {
      res.json(await helm.resumeConversation(req.params.id));
    } catch (error) {
      sendError(res, error);
    }
  });

  /** Takes a conversation off the web's open set; nothing is deleted. */
  router.post("/conversations/:id/close", async (req, res) => {
    try {
      res.json(await helm.closeConversation(req.params.id));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.patch("/conversations/:id", async (req, res) => {
    const kept = (req.body as { kept?: unknown } | undefined)?.kept;
    if (typeof kept !== "boolean") return res.status(400).json({ error: "kept must be a boolean" });
    try {
      res.json(await helm.setKept(req.params.id, kept));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.delete("/conversations/:id", async (req, res) => {
    try {
      await helm.deleteConversation(req.params.id);
      res.json({ ok: true });
    } catch (error) {
      sendError(res, error);
    }
  });

  return router;
}
