// HTTP routes for triggers, mounted under /api by the API router.

import type express from "express";
import type { AppContext } from "../app-context.js";
import { isCanonicalSessionId } from "../outbound-attachments.js";
import {
  listTriggerDeliveries,
  listTriggerWorkerRuns,
  sortTriggerViews,
  toTriggerView,
  triggerDeliveryView,
} from "./activity.js";
import { triggerDeliveryText } from "./messages.js";
import { findUnknownFields, formatUnknownFieldsError } from "../request-fields.js";
import { normalizeTriggerId, type TriggerResult } from "./service.js";

type RejectCrossSite = (req: express.Request, res: express.Response, actionLabel: string) => boolean;

const CREATE_FIELDS = [
  "name", "prompt", "then", "sessionId", "taskId", "title", "modelTier", "playbook", "keepChats",
  "delaySeconds", "runAt", "intervalSeconds", "cron", "timezone", "check", "decision", "maxRuns", "expiresAt",
];
const UPDATE_FIELDS = [
  "name", "prompt", "title", "modelTier", "playbook", "keepChats",
  "delaySeconds", "runAt", "intervalSeconds", "cron", "timezone", "check", "decision", "maxRuns", "expiresAt", "active",
];

export function registerTriggerRoutes(router: express.Router, ctx: AppContext, rejectCrossSite: RejectCrossSite): void {
  const service = () => ctx.triggerService;
  const store = () => ctx.triggerStore;

  const isRetired = (sessionId?: string) => !!sessionId && store()?.chatGeneration(sessionId) === null;

  function send(res: express.Response, result: TriggerResult, status = 200) {
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    return res.status(status).json(toTriggerView(result.trigger, { retired: isRetired(result.trigger.sessionId) }));
  }

  // History survives removal of a trigger. Never return other mail from the shared outbox.
  router.get("/sessions/:id/trigger-deliveries/:deliveryId", (req, res) => {
    const item = ctx.deferredPromptStore?.get(req.params.deliveryId);
    if (item?.sessionId !== req.params.id || triggerDeliveryView(item)?.status !== "cancelled") {
      return res.status(404).json({ error: "This result is no longer available." });
    }
    return res.json({ text: triggerDeliveryText(item.prompt) });
  });

  // A chat's triggers, a task's triggers, or this Bridge's Helm triggers (?scope=helm).
  router.get("/triggers", (req, res) => {
    const triggerStore = store();
    if (!triggerStore) return res.status(503).json({ error: "Triggers are unavailable." });
    const scope = typeof req.query.scope === "string" ? req.query.scope.trim() : undefined;
    const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : undefined;
    const taskId = typeof req.query.taskId === "string" ? req.query.taskId.trim() : undefined;
    if (scope !== undefined && scope !== "helm") return res.status(400).json({ error: 'scope must be "helm".' });
    if (!scope && !sessionId && !taskId) return res.status(400).json({ error: "sessionId, taskId, or scope=helm is required." });
    if (sessionId && !isCanonicalSessionId(sessionId)) return res.status(400).json({ error: "Valid sessionId is required." });
    const includeInactive = req.query.includeInactive !== "false";
    if (scope === "helm") {
      return res.json({
        scope: "helm",
        triggers: sortTriggerViews(triggerStore.list({ lane: "helm", includeInactive }).map((trigger) => toTriggerView(trigger))),
        recentRuns: listTriggerWorkerRuns(ctx.telemetryStore, "helm"),
      });
    }
    if (sessionId) {
      const recentDeliveries = listTriggerDeliveries(ctx.deferredPromptStore, sessionId);
      const failed = new Set(recentDeliveries.filter(item => item.status === "failed").map(item => item.triggerId));
      const retired = isRetired(sessionId);
      return res.json({
        sessionId,
        triggers: sortTriggerViews(triggerStore.list({ sessionId, includeInactive })
          .map((trigger) => toTriggerView(trigger, { retired, failedDelivery: failed.has(trigger.id) }))),
        recentRuns: listTriggerWorkerRuns(ctx.telemetryStore, sessionId, { deferredPromptStore: ctx.deferredPromptStore }),
        recentDeliveries,
      });
    }
    return res.json({
      taskId,
      triggers: sortTriggerViews(triggerStore.list({ taskId, includeInactive }).map((trigger) => toTriggerView(trigger))),
      recentRuns: listTriggerWorkerRuns(ctx.telemetryStore, `task:${taskId}`),
    });
  });

  router.get("/triggers/:id", (req, res) => {
    const trigger = service()?.get(req.params.id);
    if (!trigger) return res.status(404).json({ error: "Trigger not found." });
    return res.json(toTriggerView(trigger, { retired: isRetired(trigger.sessionId) }));
  });

  // Worker runs and messages of one trigger (chat, task decision gate, or Helm decision gate).
  router.get("/triggers/:id/runs", (req, res) => {
    const trigger = service()?.get(req.params.id);
    if (!trigger) return res.status(404).json({ error: "Trigger not found." });
    const scope = trigger.sessionId
      ?? (trigger.action.kind === "helm" ? "helm" : trigger.taskId ? `task:${trigger.taskId}` : undefined);
    if (!scope) return res.json({ triggerId: trigger.id, runs: [], deliveries: [] });
    return res.json({
      triggerId: trigger.id,
      runs: listTriggerWorkerRuns(ctx.telemetryStore, scope, {
        triggerId: trigger.id,
        limit: 200,
        ...(trigger.sessionId ? { deferredPromptStore: ctx.deferredPromptStore } : {}),
      }),
      deliveries: trigger.sessionId ? listTriggerDeliveries(ctx.deferredPromptStore, trigger.sessionId, { triggerId: trigger.id, limit: 200 }) : [],
    });
  });

  router.post("/triggers", (req, res) => {
    if (rejectCrossSite(req, res, "Trigger creation")) return;
    const triggerService = service();
    if (!triggerService) return res.status(503).json({ error: "Triggers are unavailable." });
    const unknown = findUnknownFields(req.body, CREATE_FIELDS);
    if (unknown.length > 0) return res.status(400).json({ error: formatUnknownFieldsError(unknown) });
    return send(res, triggerService.create(req.body ?? {}, { allowHelm: true }), 201);
  });

  router.patch("/triggers/:id", (req, res) => {
    if (rejectCrossSite(req, res, "Trigger changes")) return;
    const triggerService = service();
    if (!triggerService) return res.status(503).json({ error: "Triggers are unavailable." });
    const unknown = findUnknownFields(req.body, UPDATE_FIELDS);
    if (unknown.length > 0) return res.status(400).json({ error: formatUnknownFieldsError(unknown) });
    return send(res, triggerService.update(normalizeTriggerId(req.params.id), req.body ?? {}));
  });

  router.delete("/triggers/:id", (req, res) => {
    if (rejectCrossSite(req, res, "Trigger deletion")) return;
    const triggerService = service();
    if (!triggerService) return res.status(503).json({ error: "Triggers are unavailable." });
    const result = triggerService.remove(req.params.id);
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    return res.json({ ok: true, id: result.trigger.id });
  });

  router.post("/triggers/:id/run", (req, res) => {
    if (rejectCrossSite(req, res, "Running a trigger")) return;
    const triggerService = service();
    if (!triggerService) return res.status(503).json({ error: "Triggers are unavailable." });
    return send(res, triggerService.runNow(req.params.id));
  });

  router.post("/triggers/:id/test", async (req, res) => {
    if (rejectCrossSite(req, res, "Testing a trigger")) return;
    const triggerService = service();
    if (!triggerService) return res.status(503).json({ error: "Triggers are unavailable." });
    const tested = await triggerService.testCheck(req.params.id, (trigger) => (
      trigger.sessionId ? ctx.sessionManager.getEffectiveSessionCwd?.(trigger.sessionId) : undefined
    ));
    if (!tested.ok) return res.status(tested.status).json({ error: tested.error });
    return res.json(tested.result);
  });

  router.post("/triggers/:id/cancel", (req, res) => {
    if (rejectCrossSite(req, res, "Trigger cancellation")) return;
    const triggerService = service();
    if (!triggerService) return res.status(503).json({ error: "Triggers are unavailable." });
    return send(res, triggerService.cancel(req.params.id));
  });

  router.post("/triggers/:id/reactivate", (req, res) => {
    if (rejectCrossSite(req, res, "Trigger reactivation")) return;
    const triggerService = service();
    if (!triggerService) return res.status(503).json({ error: "Triggers are unavailable." });
    const result = triggerService.reactivate(req.params.id);
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    return res.json({ ...toTriggerView(result.trigger), ...(result.deliveryRetried ? { deliveryRetried: true } : {}) });
  });
}
