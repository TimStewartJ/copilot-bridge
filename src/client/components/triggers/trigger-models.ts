import type { ModelInfo } from "../../api";
import { useModelsQuery } from "../../hooks/queries/useModels";
import type { ModelPresetSlot } from "../../../shared/model-presets.js";
import { MODEL_TIER_INFO, type ModelRolesView } from "../../../shared/model-roles.js";

export const SAME_AS_NEW_CHATS = "Same as new chats";

export type ModelTiers = ModelRolesView["tiers"];

export interface TriggerTierSummary {
  /** The tier's model now; unset when the tier can't be used and runs follow New chats. */
  model?: string;
  label: string;
}

/** What a tier runs on now. `models` is the available list; empty while it loads. */
export function describeTriggerTier(slot: ModelPresetSlot, tiers: ModelTiers | undefined, models: readonly ModelInfo[]): TriggerTierSummary {
  const tierLabel = `${MODEL_TIER_INFO[slot].label} tier`;
  const preset = tiers?.[slot];
  if (!preset?.model) return { label: `${tierLabel} (no model yet)` };
  const known = models.find((model) => model.id === preset.model);
  if (models.length > 0 && !known) return { label: `${tierLabel} (${preset.model} unavailable)` };
  return { model: preset.model, label: `${tierLabel} · ${known?.name ?? preset.model}` };
}

export function useAvailableModels(): ModelInfo[] {
  const { data } = useModelsQuery();
  return (data ?? [])
    .filter((model) => !model.policy || model.policy.state !== "disabled")
    .sort((a, b) => a.name.localeCompare(b.name));
}
