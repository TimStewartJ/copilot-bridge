// Model tools for triggers: one family for every kind of automation.

import type { AppContext } from "../app-context.js";
import { defineBridgeTool, registerBridgeToolDefinitions } from "../agent-tools-mcp/adapter.js";
import type { BridgeToolDefinition, BridgeToolsMcpServer } from "../agent-tools-mcp/server.js";
import { toolFailure } from "../tool-results.js";
import type { ModelPresetSlot } from "../../shared/model-presets.js";
import type { TriggerDecisionSpec } from "../../shared/trigger-decision.js";
import { MAX_DECISION_MESSAGE, MAX_DECISION_QUESTION } from "./decision.js";
import { TRIGGER_CHECK_EXIT_FIRE, TRIGGER_CHECK_EXIT_FIRE_AND_STOP, TRIGGER_CHECK_MAX_TIMEOUT_SECONDS } from "./check.js";
import { triggerDeliverySourceIds } from "./messages.js";
import { TRIGGER_MAX_NEW_TASK_RUNS, type TriggerResult, type TriggerCreateInput, type TriggerService, type TriggerThen } from "./service.js";
import { describeTriggerWhen, TRIGGER_MIN_CHECKED_INTERVAL_SECONDS, TRIGGER_MIN_UNCHECKED_INTERVAL_SECONDS } from "./timing.js";
import type { Trigger } from "./types.js";

// Agents name tiers as Settings › Models shows them; triggers keep the preset slot.
const TOOL_MODEL_TIERS = { fast: "preset1", standard: "preset2", deep: "preset3" } as const satisfies Record<string, ModelPresetSlot>;

function toolTierName(slot: ModelPresetSlot | undefined): string | undefined {
  return (Object.keys(TOOL_MODEL_TIERS) as Array<keyof typeof TOOL_MODEL_TIERS>).find((name) => TOOL_MODEL_TIERS[name] === slot);
}

function mapTier(args: Record<string, unknown>): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(args, "modelTier") || args.modelTier === null || args.modelTier === "") return undefined;
  const value = args.modelTier;
  if (typeof value !== "string" || !Object.prototype.hasOwnProperty.call(TOOL_MODEL_TIERS, value)) return "modelTier must be fast, standard or deep.";
  args.modelTier = TOOL_MODEL_TIERS[value as keyof typeof TOOL_MODEL_TIERS];
  return undefined;
}

/** What a model sees of a trigger. */
export function formatTriggerForTool(trigger: Trigger, parentDelivery?: { status: string; error?: string }) {
  const action = trigger.action;
  return {
    triggerId: trigger.id,
    ...(trigger.name ? { name: trigger.name } : {}),
    then: action.kind === "chat" ? action.via : action.kind,
    ...(trigger.sessionId ? { sessionId: trigger.sessionId } : {}),
    ...(trigger.taskId ? { taskId: trigger.taskId } : {}),
    when: describeTriggerWhen(trigger.when),
    status: trigger.status,
    ...(trigger.nextRunAt ? { nextRunAt: trigger.nextRunAt } : {}),
    runCount: trigger.runCount,
    fireCount: trigger.fireCount,
    ...(trigger.maxRuns !== undefined ? { maxRuns: trigger.maxRuns } : {}),
    ...(trigger.expiresAt ? { expiresAt: trigger.expiresAt } : {}),
    prompt: trigger.prompt,
    ...(action.kind === "new_task" ? { title: action.title } : {}),
    ...((action.kind === "new_chat" || action.kind === "new_task") && action.modelTier ? { modelTier: toolTierName(action.modelTier) } : {}),
    ...((action.kind === "new_chat" || action.kind === "new_task") && action.playbook ? { playbook: action.playbook } : {}),
    ...(action.kind === "new_chat" && action.keepChats !== undefined ? { keepChats: action.keepChats } : {}),
    ...(trigger.check ? { check: trigger.check } : {}),
    ...("decision" in action && action.decision ? { decision: action.decision } : {}),
    ...(trigger.lastCheck ? { lastCheck: { at: trigger.lastCheck.at, outcome: trigger.lastCheck.outcome, exitCode: trigger.lastCheck.output?.exitCode, decision: trigger.lastCheck.decision } } : {}),
    ...(trigger.checkPending ? { checkPending: { at: trigger.checkPending.at, exitCode: trigger.checkPending.exitCode, decision: trigger.checkPending.decision } } : {}),
    ...(trigger.checkpoint ? { checkpoint: trigger.checkpoint } : {}),
    ...(trigger.lastRunAt ? { lastRunAt: trigger.lastRunAt } : {}),
    ...(trigger.lastSessionId && action.kind !== "chat" ? { lastSessionId: trigger.lastSessionId } : {}),
    ...(trigger.lastTaskId ? { lastTaskId: trigger.lastTaskId } : {}),
    ...(trigger.lastError ? { lastError: trigger.lastError } : {}),
    ...(parentDelivery ? { parentDelivery } : {}),
  };
}

function toToolResult(result: TriggerResult, message: (trigger: Trigger) => string) {
  if (!result.ok) return toolFailure(result.error);
  return { success: true, message: message(result.trigger), trigger: formatTriggerForTool(result.trigger) };
}

const CHECK_SCHEMA = {
  type: "object",
  description:
    `Prefer a command for machine-checkable conditions (no model or shell). [executable, ...args]; absolute cwd (chat/task default); timeoutSeconds 1–${TRIGGER_CHECK_MAX_TIMEOUT_SECONDS} (default 60). ` +
    "fireOn change (default): fire when stdout/exit code differs from last check; first is baseline (also fires if fireOnFirstRun). " +
    `exit_code: 0 no-op, ${TRIGGER_CHECK_EXIT_FIRE} fire, ${TRIGGER_CHECK_EXIT_FIRE_AND_STOP} fire+stop; others fail. Action gets output.`,
  properties: {
    command: { type: "array", items: { type: "string" } },
    cwd: { type: "string" },
    timeoutSeconds: { type: "number" },
    fireOn: { type: "string", enum: ["change", "exit_code"] },
    fireOnFirstRun: { type: "boolean" },
  },
  required: ["command"],
} as const;

const DECISION_SCHEMA = {
  type: "object",
  description:
    "Recurring worker/new_chat/new_task with check, fresh non-final fires only. Send narrow, safe stdout to the account's decision model. " +
    "Clear no: continue silently. Clear yes: notify with notifyMessage and quoted current stdout. Ambiguity/refusal/failure: normal action. " +
    "Exact conditions use code. Run now skips check/decision.",
  properties: {
    question: { type: "string", minLength: 1, maxLength: MAX_DECISION_QUESTION, description: "Yes/no from current and previous stdout." },
    notifyMessage: { type: "string", minLength: 1, maxLength: MAX_DECISION_MESSAGE, description: "Fixed yes message; changing source links go in stdout." },
  },
  required: ["question", "notifyMessage"],
  additionalProperties: false,
} as const;

const TIMING_PROPERTIES = {
  delaySeconds: { type: "number" },
  runAt: { type: "string" },
  intervalSeconds: { type: "number", description: `Min ${TRIGGER_MIN_CHECKED_INTERVAL_SECONDS}s with check, ${TRIGGER_MIN_UNCHECKED_INTERVAL_SECONDS}s without.` },
  cron: { type: "string" },
  timezone: { type: "string", description: "IANA for cron; default Bridge zone." },
} as const;

const ACTION_PROPERTIES = {
  title: { type: "string" },
  modelTier: { type: "string", enum: ["fast", "standard", "deep"], description: "new_chat/new_task; defaults to Settings › Models › New chats." },
  playbook: { type: "string", description: "new_chat/new_task; watch/sweep get the previous report." },
  keepChats: { type: "integer", minimum: 0, description: "new_chat: archive older started chats beyond this count." },
} as const;

type TriggerCheckArgs = {
  command: string[];
  cwd?: string;
  timeoutSeconds?: number;
  fireOn?: "change" | "exit_code";
  fireOnFirstRun?: boolean;
};
type TriggerTimingArgs = { delaySeconds?: number; runAt?: string; intervalSeconds?: number; cron?: string; timezone?: string };
type TriggerActionArgs = { title?: string; modelTier?: "fast" | "standard" | "deep"; playbook?: string; keepChats?: number };
type TriggerCreateArgs = TriggerTimingArgs & TriggerActionArgs & {
  prompt: string;
  name?: string;
  then?: TriggerThen;
  taskId?: string;
  check?: TriggerCheckArgs;
  decision?: TriggerDecisionSpec;
  maxRuns?: number;
  expiresAt?: string;
};
type TriggerListArgs = { taskId?: string; includeInactive?: boolean };
type TriggerUpdateArgs = TriggerTimingArgs & TriggerActionArgs & {
  triggerId: string;
  prompt?: string;
  name?: string;
  check?: TriggerCheckArgs | null;
  decision?: TriggerDecisionSpec | null;
  maxRuns?: number | null;
  expiresAt?: string | null;
  active?: boolean;
};
type TriggerIdArgs = { triggerId: string };

export interface RegisterTriggerToolsOptions {
  hiddenTools?: ReadonlySet<string>;
}

export function createTriggerToolDefinitions(ctx: AppContext): BridgeToolDefinition[] {
  const service = (): TriggerService => {
    if (!ctx.triggerService) throw new Error("Triggers are unavailable.");
    return ctx.triggerService;
  };
  const callerTaskId = (sessionId: string | undefined) => (sessionId ? ctx.taskStore.findTaskBySessionId(sessionId)?.id : undefined);
  /** A chat manages its own chat triggers and task triggers; Helm triggers are UI-only. */
  const notOwned = (triggerId: unknown, sessionId: string | undefined) => {
    const trigger = service().get(String(triggerId ?? ""));
    if (!trigger) return toolFailure(`Trigger ${String(triggerId)} not found.`);
    if (trigger.action.kind === "helm") {
      return toolFailure("Helm triggers can only be managed in Settings › Helm.");
    }
    if (trigger.sessionId && sessionId && trigger.sessionId !== sessionId) {
      return toolFailure(`Trigger ${trigger.id} belongs to another chat.`);
    }
    return undefined;
  };

  return [
    defineBridgeTool("trigger_create", {
      description: [
        "Trigger once (delaySeconds from now or runAt ISO) or recur (intervalSeconds/cron, never chained one-shots). Optional check gates then:",
        "- worker (default): temporary model runs prompt as one bounded check. For recurring runs specify quiet/notify and continue/stop. Each result wakes and re-reads this chat; notify only for actionable or requested changes. No trigger_cancel, task_complete, sleep or polling.",
        "- message: prompt and check output to this chat; no worker. Best with exact checks. Pending questions are set aside and asked again.",
        "- new_chat: fresh task chat with prompt for durable work.",
        `- new_task: create task (title) in taskId's group and start its first chat. Needs maxRuns (max ${TRIGGER_MAX_NEW_TASK_RUNS}) or expiresAt; waits while its last task is open.`,
        "Recurring chat triggers default to 7 days without maxRuns or expiresAt. decision handles clear interpretations without a worker; keep prompt usable for fallback.",
      ].join("\n"),
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string" },
          name: { type: "string", description: "Short list label." },
          then: { type: "string", enum: ["worker", "message", "new_chat", "new_task"] },
          taskId: { type: "string", description: "new_chat/new_task; default this chat's task." },
          ...TIMING_PROPERTIES,
          check: CHECK_SCHEMA,
          decision: DECISION_SCHEMA,
          maxRuns: { type: "integer", minimum: 1, description: "Includes checks." },
          expiresAt: { type: "string", description: "ISO stop time." },
          ...ACTION_PROPERTIES,
        },
        required: ["prompt"],
        additionalProperties: false,
      },
      handler: async (rawArgs: TriggerCreateArgs, invocation) => {
        // mapTier rewrites modelTier from a tier name to a preset slot.
        const args: Record<string, unknown> = { ...rawArgs };
        const tierError = mapTier(args);
        if (tierError) return toolFailure(tierError);
        const sessionId: string | undefined = invocation?.sessionId;
        const ownTaskId = callerTaskId(sessionId);
        const then = args.then ?? "worker";
        const input: TriggerCreateInput = then === "worker" || then === "message"
          ? { ...args, then, sessionId }
          : { ...args, then, taskId: args.taskId ?? ownTaskId };
        if (input.taskId === undefined && (then === "new_chat" || then === "new_task")) {
          return toolFailure("This chat has no task; give taskId.");
        }
        const result = service().create(input, { sessionId, ...(ownTaskId ? { taskId: ownTaskId } : {}) });
        return toToolResult(result, (trigger) => `Trigger ${trigger.id} created: ${describeTriggerWhen(trigger.when)}, next run ${trigger.nextRunAt}.`);
      },
    }),

    defineBridgeTool("trigger_list", {
      description: "List triggers: this chat's, plus those of this chat's task. Give taskId for another task's. Shows timing, status, the check's last result and the worker's private checkpoint. Active ones only unless includeInactive.",
      parameters: {
        type: "object",
        properties: {
          taskId: { type: "string", description: "List this task's triggers instead." },
          includeInactive: { type: "boolean", description: "Also list completed, cancelled, expired and failed triggers." },
        },
        additionalProperties: false,
      },
      handler: async (args: TriggerListArgs, invocation) => {
        const store = ctx.triggerStore;
        if (!store) return toolFailure("Triggers are unavailable.");
        const includeInactive = args?.includeInactive === true;
        const sessionId: string | undefined = invocation?.sessionId;
        const taskId: string | undefined = args?.taskId ?? callerTaskId(sessionId);
        const own = !args?.taskId && sessionId ? store.list({ sessionId, includeInactive }) : [];
        const forTask = taskId ? store.list({ taskId, includeInactive }) : [];
        const deliveries = new Map<string, { status: string; error?: string }>();
        if (sessionId && ctx.deferredPromptStore) {
          for (const delivery of ctx.deferredPromptStore.listDeliveriesForSession(sessionId)) {
            if (!delivery.sourceId || delivery.status === "cancelled" || deliveries.has(delivery.sourceId)) continue;
            deliveries.set(delivery.sourceId, { status: delivery.status, ...(delivery.lastError ? { error: delivery.lastError } : {}) });
          }
        }
        const parentDelivery = (trigger: Trigger) => triggerDeliverySourceIds(trigger.id).map((id) => deliveries.get(id)).find(Boolean);
        return { triggers: [...own, ...forTask].map((trigger) => formatTriggerForTool(trigger, parentDelivery(trigger))) };
      },
    }),

    defineBridgeTool("trigger_update", {
      description:
        "Edit between runs; then is fixed. Once: delaySeconds or runAt (ISO); recur: intervalSeconds or cron, not chained one-shots. " +
        "worker: bounded check; no trigger_cancel, task_complete, sleep or poll. message: send prompt/output to its chat, no worker. new_chat: start in its task. " +
        `new_task: title in its task's group; waits while last task is open and needs maxRuns (max ${TRIGGER_MAX_NEW_TASK_RUNS}) or expiresAt. ` +
        "Recurring chat triggers default to 7 days without limits. Null clears check/decision/maxRuns/expiresAt; remove any decision with its check. " +
        "active: false pauses; true resumes or restarts a cancelled, expired, failed or completed trigger.",
      parameters: {
        type: "object",
        properties: {
          triggerId: { type: "string", description: "Trigger or once_/interval_ defer ID." },
          prompt: { type: "string" },
          name: { type: "string" },
          ...TIMING_PROPERTIES,
          check: { ...CHECK_SCHEMA, type: ["object", "null"] },
          decision: { ...DECISION_SCHEMA, type: ["object", "null"] },
          maxRuns: { type: ["integer", "null"], minimum: 1 },
          expiresAt: { type: ["string", "null"] },
          active: { type: "boolean" },
          ...ACTION_PROPERTIES,
        },
        required: ["triggerId"],
        additionalProperties: false,
      },
      handler: async (rawArgs: TriggerUpdateArgs, invocation) => {
        const { triggerId, ...rest } = rawArgs;
        // mapTier rewrites modelTier from a tier name to a preset slot.
        const args: Record<string, unknown> = rest;
        const denied = notOwned(triggerId, invocation?.sessionId);
        if (denied) return denied;
        const tierError = mapTier(args);
        if (tierError) return toolFailure(tierError);
        const result = args.active === true && Object.keys(args).length === 1
          ? service().reactivate(String(triggerId))
          : service().update(String(triggerId), args);
        if (result.ok && "deliveryRetried" in result && result.deliveryRetried) {
          return { success: true, message: `The last result of trigger ${result.trigger.id} was queued for this chat again.`, trigger: formatTriggerForTool(result.trigger) };
        }
        return toToolResult(result, (trigger) => `Trigger ${trigger.id} is ${trigger.status}${trigger.nextRunAt && trigger.status === "active" ? `, next run ${trigger.nextRunAt}` : ""}.`);
      },
    }),

    defineBridgeTool("trigger_run", {
      description: "Run an active trigger now, skipping its check. A cron trigger keeps its next slot; an interval starts counting again.",
      parameters: {
        type: "object",
        properties: { triggerId: { type: "string" } },
        required: ["triggerId"],
        additionalProperties: false,
      },
      handler: async (args: TriggerIdArgs, invocation) => notOwned(args.triggerId, invocation?.sessionId)
        ?? toToolResult(service().runNow(String(args.triggerId)), (trigger) => `Trigger ${trigger.id} will run now.`),
    }),

    defineBridgeTool("trigger_cancel", {
      description: "Stop a trigger. It stays listed as cancelled and can be restarted with trigger_update active: true.",
      parameters: {
        type: "object",
        properties: { triggerId: { type: "string", description: "The trigger's id (a once_ or interval_ defer id also works)." } },
        required: ["triggerId"],
        additionalProperties: false,
      },
      handler: async (args: TriggerIdArgs, invocation) => notOwned(args.triggerId, invocation?.sessionId)
        ?? toToolResult(service().cancel(String(args.triggerId)), (trigger) => `Trigger ${trigger.id} cancelled.`),
    }),

    defineBridgeTool("trigger_delete", {
      description: "Delete a trigger and its run history. Chats and tasks it started stay.",
      parameters: {
        type: "object",
        properties: { triggerId: { type: "string" } },
        required: ["triggerId"],
        additionalProperties: false,
      },
      handler: async (args: TriggerIdArgs, invocation) => notOwned(args.triggerId, invocation?.sessionId)
        ?? toToolResult(service().remove(String(args.triggerId)), (trigger) => `Trigger ${trigger.id} deleted.`),
    }),
  ];
}

export function registerTriggerTools(server: BridgeToolsMcpServer, ctx: AppContext, options: RegisterTriggerToolsOptions = {}): void {
  registerBridgeToolDefinitions(server, createTriggerToolDefinitions(ctx).filter((tool) => !options.hiddenTools?.has(tool.name)));
}
