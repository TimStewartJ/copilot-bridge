import { useState, type ReactNode } from "react";
import type { ModelInfo, ModelPresets } from "../api";
import type {
  LaunchOption,
} from "../lib/new-session-launch";
import { LaunchOptionRow } from "./shared/LaunchOptionControls";
import ModelPresetPicker from "./shared/ModelPresetPicker";
import type { ModelPresetSlot } from "../../shared/model-presets.js";
import type { CopilotContextTier } from "../../shared/copilot-context.js";
import type { AgentMode, SendMode } from "../../shared/send-mode.js";
import CustomAutopilotDialog, { formatMinimums } from "./chat/CustomAutopilotDialog";
import type { PlaybookInfo } from "../../shared/workflow-vocabulary.js";
import PlaybookSelect from "./shared/PlaybookSelect";
import { DS, cx } from "../design/tokens";
import { FormRow, Select } from "../design/primitives";

import { AnnexChoice } from "./settings/Annex";

interface NewSessionLaunchPanelProps {
  worker?: string;
  onWorkerChange?: (value: string) => void;
  models: readonly ModelInfo[];
  modelsLoading: boolean;
  modelsError?: string;
  defaultModelId?: string;
  presets?: ModelPresets;
  selectedModelId: string;
  selectedPresetSlot?: ModelPresetSlot;
  reasoningEffortOptions: readonly LaunchOption<string>[];
  selectedReasoningEffort?: string;
  contextOptions: readonly LaunchOption<CopilotContextTier>[];
  selectedContextTier?: CopilotContextTier;
  playbooks: readonly PlaybookInfo[];
  playbooksLoading?: boolean;
  /** A playbook id, "none" for the direct path, or unset for Automatic. */
  selectedPlaybook?: string;
  mode: SendMode;
  onPresetChange: (slot: ModelPresetSlot) => void;
  onModelChange: (slot: ModelPresetSlot, modelId: string) => void;
  onReasoningEffortChange: (reasoningEffort?: string) => void;
  onContextTierChange: (contextTier?: CopilotContextTier) => void;
  onPlaybookChange: (playbook?: string) => void;
  onModeChange: (mode: SendMode) => void;
  /** Called after a preset or model is chosen so the composer can take focus. */
  onModelSelectionCommitted?: () => void;
  /** Set when this chat's model, effort or context differ from its tier's. */
  tierChange?: { tierLabel: string; onReset: () => void; onSave: () => void };
  /** The running comparison's two arms, by name; choosing a tier opts this chat out. */
  abTestArms?: readonly [string, string];
  /** Shown above the launch options, such as a task's suggested chats. */
  suggestions?: ReactNode;
}

const MODE_OPTIONS: LaunchOption<AgentMode | "custom-autopilot">[] = [
  { value: "interactive", label: "Interactive" },
  { value: "autopilot", label: "Autopilot" },
  { value: "custom-autopilot", label: "Custom Autopilot" },
];

export default function NewSessionLaunchPanel({
  models, worker, onWorkerChange,
  modelsLoading,
  modelsError,
  defaultModelId,
  presets,
  selectedModelId,
  selectedPresetSlot,
  reasoningEffortOptions,
  selectedReasoningEffort,
  contextOptions,
  selectedContextTier,
  playbooks,
  playbooksLoading,
  selectedPlaybook,
  mode,
  onPresetChange,
  onModelChange,
  onReasoningEffortChange,
  onContextTierChange,
  onPlaybookChange,
  onModeChange,
  onModelSelectionCommitted,
  tierChange,
  abTestArms,
  suggestions,
}: NewSessionLaunchPanelProps) {
  const availableModels = models.filter((model) => model.policy?.state !== "disabled");
  const [editingMinimums, setEditingMinimums] = useState(false);

  return (
    <div className="flex min-h-0 flex-1 items-start justify-center overflow-y-auto px-4 py-4 md:items-center md:py-8">
      <div className="w-full max-w-xl px-1 py-5">
        <div className="mb-6">
          <h2 className={DS.text.title}>Start a new chat</h2>
        </div>

        {onWorkerChange && <AnnexChoice value={worker ?? ""} onChange={onWorkerChange} />}
        <div className="space-y-4">
          {!worker && suggestions}
          <FormRow label="Playbook" htmlFor="new-session-playbook" hideLabel>
            <PlaybookSelect
              id="new-session-playbook"
              playbooks={playbooks}
              value={selectedPlaybook ?? ""}
              disabled={playbooksLoading}
              emptyLabel="Automatic playbook"
              includeDirect
              onValueChange={(value) => onPlaybookChange(value || undefined)}
            />
          </FormRow>

          <FormRow label="Model" hideLabel>
            {modelsLoading ? (
              <div className={`flex h-10 items-center text-[13px] md:h-9 ${DS.motion.live}`} role="status">
                Loading models...
              </div>
            ) : (
              <ModelPresetPicker
                idPrefix="new-session"
                showSlotLabels
                models={availableModels}
                selectedModelId={selectedModelId}
                selectedPresetSlot={selectedPresetSlot}
                globalDefaultModelId={defaultModelId}
                presets={presets}
                allowUnselected
                disabled={Boolean(modelsError)}
                onSelectPreset={onPresetChange}
                onSelectModel={onModelChange}
                onSelectionCommitted={onModelSelectionCommitted}
              />
            )}
            {modelsError && (
              <p className="text-xs text-error" role="alert">
                Models could not be loaded.
              </p>
            )}
            {abTestArms && (
              <p className={DS.text.meta}>
                Runs on {abTestArms[0]} and {abTestArms[1]} side by side
              </p>
            )}
          </FormRow>

          {!abTestArms && reasoningEffortOptions.length > 0 && (
            <FormRow label="Effort" hideLabel>
              <LaunchOptionRow
                ariaLabel="Effort for new session"
                options={reasoningEffortOptions}
                selectedValue={selectedReasoningEffort}
                onChange={(value) => {
                  if (value) onReasoningEffortChange(value);
                }}
              />
            </FormRow>
          )}

          {!abTestArms && contextOptions.length > 0 && (
            <FormRow label="Context" hideLabel>
              <LaunchOptionRow
                ariaLabel="Context for new session"
                options={contextOptions}
                selectedValue={selectedContextTier}
                onChange={(value) => {
                  if (value) onContextTierChange(value);
                }}
              />
            </FormRow>
          )}

          {tierChange && (
            <div className={cx(DS.text.meta, "-mt-2 flex flex-wrap items-center gap-x-3 gap-y-1")}>
              <span>This chat only</span>
              <button type="button" className={cx(DS.focus, "rounded hover:text-text-primary hover:underline")} onClick={tierChange.onReset}>Reset</button>
              <button type="button" className={cx(DS.focus, "rounded hover:text-text-primary hover:underline")} onClick={tierChange.onSave}>Save as {tierChange.tierLabel}</button>
            </div>
          )}

          <FormRow label="Mode" hideLabel>
            <LaunchOptionRow
              ariaLabel="Run mode for new session"
              options={MODE_OPTIONS}
              selectedValue={typeof mode === "string" ? mode : mode.kind}
              onChange={(value) => {
                if (value === "custom-autopilot") setEditingMinimums(true);
                else if (value) onModeChange(value);
              }}
            />
            {typeof mode === "object" && (
              <button type="button" className={cx(DS.focus, DS.text.meta)} onClick={() => setEditingMinimums(true)}>
                Minimum: {formatMinimums(mode)}
              </button>
            )}
          </FormRow>
        </div>
        {editingMinimums && <CustomAutopilotDialog value={typeof mode === "object" ? mode : undefined}
          comparing={Boolean(abTestArms)} onClose={() => setEditingMinimums(false)}
          onApply={(choice) => { onModeChange(choice); setEditingMinimums(false); }} />}
      </div>
    </div>
  );
}
