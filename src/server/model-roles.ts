import type { AppSettings } from "./settings-store.js";
import { canBeBestModel, modelMaker, modelMakerLabel, resolveBestModels, type BestModelCatalogEntry } from "../shared/best-models.js";
import { defaultRoleTier, isFamilyChoice, isTierChoice, MODEL_ROLE_GROUPS, MODEL_ROLE_INFO, MODEL_TIER_INFO, type ModelRole, type ModelRolesView, type ModelSettingsCatalog, type ResolvedModelRole } from "../shared/model-roles.js";
import { MODEL_PRESET_SLOTS, type ModelPresetSlot } from "../shared/model-presets.js";
import type { CopilotContextTier } from "../shared/copilot-context.js";
import { REASONING_EFFORT_LEVELS, resolveSupportedReasoningEffort } from "../shared/reasoning-effort.js";

/** What the role resolver needs of a model; the model list and sub-agent metadata both fit. */
export type RoleModelInfo = BestModelCatalogEntry;

// These run on an older setting that holds the tier's model, so they can't fall back.
const FIELD_BACKED_ROLES: ReadonlySet<ModelRole> = new Set(["chat", "background"]);

/** The effort the hands-free layer runs at on a tier (see voice/hands-free-model.ts). */
const HANDS_FREE_TIER_EFFORT = "low";

function enabled(model: RoleModelInfo): boolean {
  // The same rule session creation applies: only a model the policy disables is refused.
  return model.policy?.state !== "disabled";
}

/** The lowest effort a model supports, for jobs that should not think at all. */
export function lowestSupportedEffort(model: RoleModelInfo | undefined): string | undefined {
  const supported = model?.supportedReasoningEfforts;
  if (!supported?.length) return undefined;
  return [...supported].sort((a, b) => (REASONING_EFFORT_LEVELS as readonly string[]).indexOf(a) - (REASONING_EFFORT_LEVELS as readonly string[]).indexOf(b))[0];
}

/** Without `models` (still loading), a configured model is returned unchecked. */
export function resolveModelRole(settings: Pick<AppSettings, "modelRoles" | "modelPresets" | "bestModels">, role: ModelRole, models?: readonly RoleModelInfo[]): ResolvedModelRole {
  const saved = settings.modelRoles?.[role];
  const fallbackTier = saved ? undefined : defaultRoleTier(role);
  const choice = saved ?? (fallbackTier ? { tier: fallbackTier } : undefined);
  if (!choice) return { role, source: "automatic" };
  const isDefault = !saved ? { isDefault: true as const } : {};
  const fallback = MODEL_ROLE_INFO[role].automaticLabel === "Chat"
    ? "the chat's own model"
    : lowerFirst(MODEL_ROLE_INFO[role].automatic);
  if (isFamilyChoice(choice)) {
    const family = choice.family.trim().toLowerCase();
    if (models && models.length > 0) {
      const best = resolveBestModels(models, settings.bestModels).find((entry) => entry.maker === family);
      if (!best) {
        if (FIELD_BACKED_ROLES.has(role)) {
          return { role, source: "family", family, warning: `No ${modelMakerLabel(family)} models are available right now, so this work may fail until the role gets another model.` };
        }
        return { role, source: "automatic", family, ...isDefault, warning: `No ${modelMakerLabel(family)} models are available right now, so this uses ${fallback}.` };
      }
      const known = models.find((model) => model.id === best.model);
      const wanted = role === "handsFree" ? HANDS_FREE_TIER_EFFORT : best.reasoningEffort;
      const reasoningEffort = role === "helper"
        ? (known ? lowestSupportedEffort(known) : undefined)
        : known ? resolveSupportedReasoningEffort(wanted, known.supportedReasoningEfforts) : wanted;
      return {
        role,
        source: "family",
        family,
        ...isDefault,
        model: best.model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        contextTier: best.contextTier,
      };
    }
    const savedBest = settings.bestModels?.[family];
    if (savedBest?.model) {
      const reasoningEffort = role === "helper"
        ? undefined
        : role === "handsFree" ? HANDS_FREE_TIER_EFFORT : savedBest.reasoningEffort;
      return {
        role,
        source: "family",
        family,
        ...isDefault,
        model: savedBest.model,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(savedBest.contextTier ? { contextTier: savedBest.contextTier } : {}),
      };
    }
    return { role, source: "family", family, ...isDefault };
  }
  const tier = isTierChoice(choice) ? choice.tier : undefined;
  const target = isTierChoice(choice) ? settings.modelPresets?.[choice.tier] : choice;
  if (!target?.model) {
    return { role, source: "automatic", ...(tier ? { tier } : {}), ...isDefault, warning: `${tier ? `The ${MODEL_TIER_INFO[tier].label} tier` : "That choice"} has no model yet, so this uses ${fallback}.` };
  }
  const known = models && models.length > 0 ? models.find((model) => model.id === target.model) : undefined;
  if (models && models.length > 0 && (!known || !enabled(known))) {
    // These roles run on an older setting that holds the tier's model, so they don't fall back.
    if (FIELD_BACKED_ROLES.has(role)) {
      return { role, source: tier ? "tier" : "custom", ...(tier ? { tier } : {}), model: target.model, warning: `${target.model} isn't available right now, so this work may fail until the ${tier ? "tier gets" : "role gets"} another model.` };
    }
    return { role, source: "automatic", ...(tier ? { tier } : {}), ...isDefault, warning: `${target.model} isn't available, so this uses ${fallback}.` };
  }
  // Hands-free must answer in about a second, so on a tier it runs at low effort.
  const wanted = role === "handsFree" && tier ? HANDS_FREE_TIER_EFFORT : target.reasoningEffort;
  const reasoningEffort = role === "helper"
    ? (known ? lowestSupportedEffort(known) : undefined)
    : known ? resolveSupportedReasoningEffort(wanted, known.supportedReasoningEfforts) : wanted;
  return {
    role,
    source: tier ? "tier" : "custom",
    ...(tier ? { tier } : {}),
    ...isDefault,
    model: target.model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(target.contextTier ? { contextTier: target.contextTier } : {}),
  };
}

export type ResolvedModelTier =
  | { model: string; reasoningEffort?: string; contextTier?: CopilotContextTier }
  | { model?: undefined; warning: string };

/** A tier's current model for work that follows it (schedules), or why it can't be used. */
export function resolveModelTier(settings: Pick<AppSettings, "modelPresets"> | undefined, tier: ModelPresetSlot, models?: readonly RoleModelInfo[]): ResolvedModelTier {
  const label = MODEL_TIER_INFO[tier].label;
  const target = settings?.modelPresets?.[tier];
  if (!target?.model) return { warning: `The ${label} tier has no model yet.` };
  const known = models && models.length > 0 ? models.find((model) => model.id === target.model) : undefined;
  if (models && models.length > 0 && (!known || !enabled(known))) {
    return { warning: `The ${label} tier's model ${target.model} isn't available.` };
  }
  const reasoningEffort = known ? resolveSupportedReasoningEffort(target.reasoningEffort, known.supportedReasoningEfforts) : target.reasoningEffort;
  return {
    model: target.model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(target.contextTier ? { contextTier: target.contextTier } : {}),
  };
}

/** Whether a model can start a session per the live list; true when the list is missing. */
export function isModelUsable(modelId: string, models?: readonly RoleModelInfo[]): boolean {
  if (!models || models.length === 0) return true;
  const known = models.find((model) => model.id === modelId);
  return !!known && enabled(known);
}

export function describeModelRoles(settings: AppSettings, models: readonly RoleModelInfo[] | undefined, roles: readonly ModelRole[]): ModelRolesView {
  const tiers: ModelRolesView["tiers"] = {};
  for (const slot of MODEL_PRESET_SLOTS) {
    const preset = settings.modelPresets?.[slot];
    if (preset) tiers[slot] = { ...preset };
  }
  return { tiers, roles: roles.map((role) => resolveModelRole(settings, role, models)), catalog: describeModelCatalog(models) };
}

export function describeModelCatalog(models: readonly RoleModelInfo[] | undefined): ModelSettingsCatalog {
  const families = new Map<string, string[]>();
  for (const model of models ?? []) {
    if (!canBeBestModel(model)) continue;
    const maker = modelMaker(model.id);
    families.set(maker, [...(families.get(maker) ?? []), model.id]);
  }
  return {
    tiers: MODEL_PRESET_SLOTS.map((id) => ({ id, label: MODEL_TIER_INFO[id].label })),
    roles: MODEL_ROLE_GROUPS.flatMap((group) => group.roles.map((id) => {
      const info = MODEL_ROLE_INFO[id];
      const tier = defaultRoleTier(id);
      return {
        id,
        label: info.label,
        description: [info.description, info.effortNote].filter(Boolean).join(" "),
        group: group.label,
        defaultLabel: info.emptyLabel ?? (tier ? `Default (${MODEL_TIER_INFO[tier].label})` : "Same as chat"),
        accepts: info.ownModelPath ? ["tier", "model"] : ["tier", "family", "model"],
        ...(info.ownModelPath ? { ownModelPath: info.ownModelPath } : {}),
      };
    })),
    families: [...families].map(([id, ids]) => ({ id, label: modelMakerLabel(id), models: ids })),
  };
}

function lowerFirst(text: string): string {
  return text ? text[0]!.toLowerCase() + text.slice(1) : text;
}
