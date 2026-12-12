import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, RotateCw } from "lucide-react";
import {
  fetchModels,
  patchSessionModel,
  putSessionPlaybook,
  refreshModels,
  type CopilotContextTier,
  type ModelInfo,
  type ReasoningEffort,
  type SessionModelCompactionDecision,
  type SessionModelState,
  type SessionModelSwitchConfirmation,
  type SessionPlaybookView,
} from "../api";
import { queryClient, queryKeys } from "../queryClient";
import { DS } from "../design/tokens";
import { FormRow } from "../design/primitives";
import { useModalDialog } from "./shared/useModalDialog";
import { LaunchModelSelect, LaunchOptionRow } from "./shared/LaunchOptionControls";
import ModelPresetPicker from "./shared/ModelPresetPicker";
import PlaybookSelect from "./shared/PlaybookSelect";
import {
  buildContextTierOptions,
  buildReasoningEffortOptions,
  getSelectableModels,
} from "../lib/new-session-launch";
import type { ModelPresetSelection } from "../lib/model-presets";
import { useModelPresets } from "../hooks/useModelPresets";
import { usePlaybooksQuery } from "../hooks/queries/usePlaybooks";
import { projectSessionPlaybook } from "../hooks/queries/session-events";
import { canClearChatPlaybook, PLAYBOOK_SOURCE_LABELS, playbookViewLabel } from "../lib/playbooks";
import type { ModelPresetSlot } from "../../shared/model-presets.js";
import { modelSupportsLongContext } from "../../shared/copilot-context.js";
import { formatReasoningEffortLabel } from "../reasoning-effort";
import { useSessionModelQuery } from "../hooks/queries/useSessionModel";
import { formatSessionModelLabel } from "../lib/session-model";
import ModelSwitchCompactionPrompt, { MODEL_SWITCH_COMPACTION_TITLE } from "./ModelSwitchCompactionPrompt";

const DIALOG_TITLE = "Change model";

interface ModelSwitchRequest {
  model: string;
  reasoningEffort?: string;
  contextTier?: CopilotContextTier;
}

interface PendingModelSwitchConfirmation {
  request: ModelSwitchRequest;
  confirmation: SessionModelSwitchConfirmation;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getPreferredReasoningEffort(model?: ModelInfo): ReasoningEffort | undefined {
  const supported = model?.supportedReasoningEfforts;
  if (!supported || supported.length === 0) return undefined;
  if (model?.defaultReasoningEffort && supported.includes(model.defaultReasoningEffort)) {
    return model.defaultReasoningEffort;
  }
  return supported[0];
}

export function canKeepCurrentReasoningEffortForModel({
  supportedReasoningEfforts,
  currentReasoningEffort,
  currentEffortLookupReady,
}: {
  supportedReasoningEfforts?: readonly ReasoningEffort[];
  currentReasoningEffort?: string;
  currentEffortLookupReady: boolean;
}): boolean {
  if (!supportedReasoningEfforts) return true;
  if (!currentEffortLookupReady) return false;
  if (supportedReasoningEfforts.length === 0) return true;
  if (!currentReasoningEffort) return true;
  return supportedReasoningEfforts.includes(currentReasoningEffort);
}

function playbookDraftFromView(view?: SessionPlaybookView): string {
  return canClearChatPlaybook(view) ? (view?.playbook ?? "") : "";
}

/** Mount only while open: its drafts start from the session's cached state on each mount. */
export default function SessionModelDialog({
  sessionId,
  sessionSummary,
  busy,
  inTask = false,
  modelOnly = false,
  onSwitchSettled,
  onClose,
}: {
  sessionId: string;
  /** Change just this conversation, without playbooks or shared preset memory. */
  modelOnly?: boolean;
  onSwitchSettled?: () => void;
  /** Shown after the dialog's explanation so the user can tell which chat they are changing. */
  sessionSummary?: string;
  /** A working session cannot switch models; Save stays disabled until it is idle. */
  busy: boolean;
  /** Clearing a chat's playbook override falls back to its task's pin when inside a task. */
  inTask?: boolean;
  onClose: () => void;
}) {
  const initialState = queryClient.getQueryData<SessionModelState>(queryKeys.sessionModel(sessionId));
  const [modelOptions, setModelOptions] = useState<ModelInfo[] | null>(null);
  const [modelOptionsLoading, setModelOptionsLoading] = useState(false);
  const [modelOptionsError, setModelOptionsError] = useState<string | null>(null);
  const [modelDraft, setModelDraft] = useState(initialState?.model ?? "");
  const [modelPresetDraft, setModelPresetDraft] = useState<ModelPresetSlot | undefined>();
  const [reasoningDraft, setReasoningDraft] = useState<"" | ReasoningEffort>("");
  const [contextTierDraft, setContextTierDraft] = useState<"" | CopilotContextTier>(initialState?.contextTier ?? "");
  const [playbookDraft, setPlaybookDraft] = useState(() => playbookDraftFromView(initialState?.playbook));
  const [modelSwitchSaving, setModelSwitchSaving] = useState(false);
  const [modelSwitchError, setModelSwitchError] = useState<string | null>(null);
  const [modelSwitchConfirmation, setModelSwitchConfirmation] = useState<PendingModelSwitchConfirmation | null>(null);
  const modelDialogTouchedRef = useRef(false);
  const playbookTouchedRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const modelDialogQuery = useSessionModelQuery(sessionId);
  const playbooksQuery = usePlaybooksQuery({ enabled: !modelOnly });
  const currentPlaybookView = modelDialogQuery.data?.playbook ?? initialState?.playbook;
  const currentPlaybookDraft = playbookDraftFromView(currentPlaybookView);
  const playbookChanged = !modelOnly && playbookDraft !== currentPlaybookDraft;
  const inheritedPlaybookLabel = !canClearChatPlaybook(currentPlaybookView)
    ? playbookViewLabel(currentPlaybookView, playbooksQuery.data)
    : undefined;
  const playbookEmptyLabel = inTask
    ? (inheritedPlaybookLabel ? `Follow task (${inheritedPlaybookLabel})` : "Follow task")
    : (inheritedPlaybookLabel ? `Automatic (${inheritedPlaybookLabel})` : "Automatic");
  const playbookSourceLabel = currentPlaybookView?.playbook && currentPlaybookView.source
    ? PLAYBOOK_SOURCE_LABELS[currentPlaybookView.source]
    : undefined;
  const availableModels = getSelectableModels(modelOptions ?? []);
  const selectedDialogModel = modelOptions?.find((model) => model.id === modelDraft);
  const selectedDialogModelSupportsLongContext = modelSupportsLongContext(selectedDialogModel);
  const supportedReasoningEfforts = selectedDialogModel?.supportedReasoningEfforts;
  const selectedDialogDisablesReasoning = supportedReasoningEfforts?.length === 0;
  const currentReasoningEffort = modelDialogQuery.data?.reasoningEffort;
  const currentDialogModel = modelOptions?.find((model) => model.id === modelDialogQuery.data?.model);
  const currentEffortLookupReady = modelDialogQuery.isSuccess && !!modelDialogQuery.data;
  const preferredReasoningEffort = getPreferredReasoningEffort(selectedDialogModel);
  const canKeepCurrentReasoningEffort = canKeepCurrentReasoningEffortForModel({
    supportedReasoningEfforts,
    currentReasoningEffort,
    currentEffortLookupReady,
  });
  // A model with no listed efforts keeps the session's (save omits it): name it, not "Default".
  const keepCurrentEffortLabel = supportedReasoningEfforts === undefined
    ? formatReasoningEffortLabel(currentReasoningEffort, currentDialogModel)
    : undefined;
  const dialogReasoningOptions = buildReasoningEffortOptions(supportedReasoningEfforts, selectedDialogModel)
    .map((option) => (option.value === null && keepCurrentEffortLabel
      ? { ...option, label: keepCurrentEffortLabel }
      : option));
  const dialogSelectedReasoningEffort = reasoningDraft
    || (currentReasoningEffort && supportedReasoningEfforts?.includes(currentReasoningEffort)
      ? currentReasoningEffort
      : undefined);
  const dialogContextOptions = buildContextTierOptions(selectedDialogModel);
  const dialogSelectedContextTier = selectedDialogModelSupportsLongContext
    ? (contextTierDraft || "default")
    : undefined;
  const reasoningDraftCanBeSubmitted =
    !!reasoningDraft
    && (!supportedReasoningEfforts || supportedReasoningEfforts.includes(reasoningDraft));
  // Memory is shared with the new-chat picker.
  const modelPresetMemory = useModelPresets({ enabled: !modelOnly });
  const dialogPresetSlot = modelPresetDraft
    ?? modelPresetMemory.findSlotForModel(modelDraft, availableModels);
  /** Applies a pick to the drafts; keeps remembered effort/context the model still supports. */
  const applyDialogSelection = useCallback((selection: ModelPresetSelection) => {
    modelDialogTouchedRef.current = true;
    const modelInfo = modelOptions?.find((model) => model.id === selection.modelId);
    setModelPresetDraft(selection.slot);
    setModelDraft(selection.modelId);
    setReasoningDraft(
      selection.reasoningEffort
        && modelInfo?.supportedReasoningEfforts?.includes(selection.reasoningEffort)
        ? selection.reasoningEffort
        : "",
    );
    setContextTierDraft(
      modelSupportsLongContext(modelInfo) ? (selection.contextTier ?? "default") : "",
    );
  }, [modelOptions]);

  const handleDialogPresetChange = useCallback((slot: ModelPresetSlot) => {
    const selection = modelPresetMemory.selectPreset(slot, {
      models: availableModels,
      selectedModelId: modelDraft,
      selectedPresetSlot: dialogPresetSlot,
    });
    if (selection) applyDialogSelection(selection);
  }, [applyDialogSelection, availableModels, dialogPresetSlot, modelDraft, modelPresetMemory]);

  const handleDialogModelChange = useCallback((slot: ModelPresetSlot, modelId: string) => {
    applyDialogSelection(modelPresetMemory.selectModel(slot, modelId));
  }, [applyDialogSelection, modelPresetMemory]);

  const canSaveModelSwitch =
    !modelSwitchSaving
    && !busy
    && (
      (
        !!modelDraft.trim()
        && !modelOptionsLoading
        && (canKeepCurrentReasoningEffort || reasoningDraftCanBeSubmitted || !supportedReasoningEfforts)
      )
      || playbookChanged
    );

  const loadModelOptions = useCallback(async (forceRefresh = false) => {
    setModelOptionsLoading(true);
    setModelOptionsError(null);
    try {
      const models = forceRefresh ? await refreshModels() : await fetchModels();
      queryClient.setQueryData(queryKeys.models, models);
      if (!mountedRef.current) return;
      setModelOptions(models);
    } catch (error) {
      if (mountedRef.current) setModelOptionsError(getErrorMessage(error));
    } finally {
      if (mountedRef.current) setModelOptionsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (modelOptions || modelOptionsLoading || modelOptionsError) return;
    void loadModelOptions();
  }, [loadModelOptions, modelOptions, modelOptionsError, modelOptionsLoading]);

  useEffect(() => {
    if (!modelDialogQuery.data) return;
    if (!modelDialogTouchedRef.current) {
      setModelDraft(modelDialogQuery.data.model ?? "");
      setModelPresetDraft(undefined);
      setContextTierDraft(modelDialogQuery.data.contextTier ?? "");
    }
    if (!playbookTouchedRef.current) {
      setPlaybookDraft(playbookDraftFromView(modelDialogQuery.data.playbook));
    }
  }, [modelDialogQuery.data]);

  useEffect(() => {
    if (!supportedReasoningEfforts) {
      return;
    }
    if (reasoningDraft && !supportedReasoningEfforts.includes(reasoningDraft)) {
      setReasoningDraft(preferredReasoningEffort ?? "");
      return;
    }
    if (!reasoningDraft && !canKeepCurrentReasoningEffort) {
      setReasoningDraft(preferredReasoningEffort ?? "");
    }
  }, [
    canKeepCurrentReasoningEffort,
    currentReasoningEffort,
    preferredReasoningEffort,
    reasoningDraft,
    supportedReasoningEfforts,
  ]);

  const closeModelDialog = useCallback(() => {
    if (modelSwitchSaving) return;
    onClose();
  }, [modelSwitchSaving, onClose]);

  const { dialogProps: modelDialogProps } = useModalDialog({
    onDismiss: closeModelDialog,
    open: true,
    dismissible: !modelSwitchSaving,
    label: modelSwitchConfirmation ? MODEL_SWITCH_COMPACTION_TITLE : DIALOG_TITLE,
  });

  const submitModelSwitch = useCallback(async (
    request: ModelSwitchRequest,
    compactionDecision?: SessionModelCompactionDecision,
  ) => {
    setModelSwitchSaving(true);
    setModelSwitchError(null);
    let closeAfterSave = false;
    try {
      const result = compactionDecision
        ? await patchSessionModel(sessionId, request.model, request.reasoningEffort, request.contextTier, {
            compactionDecision,
          })
        : await patchSessionModel(sessionId, request.model, request.reasoningEffort, request.contextTier);
      if (result.status === "confirmation_required") {
        if (mountedRef.current) setModelSwitchConfirmation({ request, confirmation: result.confirmation });
        return;
      }
      if (result.status === "cancelled") {
        if (mountedRef.current) {
          setModelSwitchConfirmation(null);
          setModelSwitchError(result.warning ?? (
            compactionDecision === "compact"
              ? "The conversation still doesn't fit after compacting, so the model wasn't changed."
              : "The model wasn't changed."
          ));
        }
        return;
      }
      const nextReasoningEffort = selectedDialogDisablesReasoning
        ? undefined
        : result.reasoningEffort
          ?? (request.reasoningEffort || modelDialogQuery.data?.reasoningEffort);
      const nextContextTier = result.contextTier ?? request.contextTier;
      const savedModelId = result.modelId ?? result.model;
      const nextState: SessionModelState = {
        model: savedModelId,
        ...(nextReasoningEffort ? { reasoningEffort: nextReasoningEffort } : {}),
        ...(nextContextTier ? { contextTier: nextContextTier } : {}),
        source: "live",
      };
      queryClient.setQueryData<SessionModelState>(queryKeys.sessionModel(sessionId), (current) => (
        current?.playbook ? { ...nextState, playbook: current.playbook } : nextState
      ));
      void queryClient.invalidateQueries({ queryKey: queryKeys.sessionUsageMetrics(sessionId), exact: true });
      if (!modelOnly && dialogPresetSlot) {
        modelPresetMemory.remember({
          slot: dialogPresetSlot,
          modelId: savedModelId,
          reasoningEffort: nextReasoningEffort,
          contextTier: nextContextTier,
        });
      }
      if (playbookChanged) {
        const nextPlaybook = await putSessionPlaybook(sessionId, playbookDraft || null);
        projectSessionPlaybook(queryClient, sessionId, nextPlaybook);
      }
      closeAfterSave = true;
    } catch (error) {
      if (mountedRef.current) setModelSwitchError(getErrorMessage(error));
      // A long compaction can outlive the request, so re-read what the session is actually on.
      if (compactionDecision) void queryClient.invalidateQueries({ queryKey: queryKeys.sessionModel(sessionId) });
    } finally {
      onSwitchSettled?.();
      if (mountedRef.current) setModelSwitchSaving(false);
    }
    if (closeAfterSave && mountedRef.current) onClose();
  }, [
    sessionId,
    modelDialogQuery.data?.reasoningEffort,
    dialogPresetSlot,
    modelPresetMemory,
    modelOnly,
    onSwitchSettled,
    onClose,
    playbookChanged,
    playbookDraft,
    selectedDialogDisablesReasoning,
  ]);

  const handleSaveModelSwitch = useCallback(async () => {
    const model = modelDraft.trim();
    const submittedReasoningEffort = reasoningDraftCanBeSubmitted
      ? reasoningDraft
      : !canKeepCurrentReasoningEffort
        ? preferredReasoningEffort
        : undefined;
    const submittedContextTier = selectedDialogModelSupportsLongContext
      ? (contextTierDraft || "default")
      : undefined;
    const currentModel = modelDialogQuery.data?.model ?? "";
    const currentContext = modelDialogQuery.data?.contextTier ?? "";
    const modelChanged =
      model !== currentModel
      || (submittedReasoningEffort !== undefined && submittedReasoningEffort !== currentReasoningEffort)
      || (submittedContextTier !== undefined && submittedContextTier !== (currentContext || "default"));

    if (playbookChanged && (!model || !modelChanged)) {
      setModelSwitchSaving(true);
      setModelSwitchError(null);
      let closeAfterSave = false;
      try {
        const nextPlaybook = await putSessionPlaybook(sessionId, playbookDraft || null);
        projectSessionPlaybook(queryClient, sessionId, nextPlaybook);
        closeAfterSave = true;
      } catch (error) {
        if (mountedRef.current) setModelSwitchError(getErrorMessage(error));
      } finally {
        if (mountedRef.current) setModelSwitchSaving(false);
      }
      if (closeAfterSave && mountedRef.current) onClose();
      return;
    }

    if (!model) return;
    await submitModelSwitch({
      model,
      reasoningEffort: submittedReasoningEffort,
      contextTier: submittedContextTier,
    });
  }, [
    contextTierDraft,
    currentReasoningEffort,
    modelDialogQuery.data?.contextTier,
    modelDialogQuery.data?.model,
    modelDraft,
    onClose,
    playbookChanged,
    playbookDraft,
    reasoningDraft,
    reasoningDraftCanBeSubmitted,
    canKeepCurrentReasoningEffort,
    preferredReasoningEffort,
    selectedDialogModelSupportsLongContext,
    sessionId,
    submitModelSwitch,
  ]);

  const handleCompactAndSwitch = useCallback(async () => {
    if (!modelSwitchConfirmation) return;
    await submitModelSwitch(modelSwitchConfirmation.request, "compact");
  }, [modelSwitchConfirmation, submitModelSwitch]);

  if (modelSwitchConfirmation) {
    return (
      <div
        className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4"
        {...modelDialogProps}
        onClick={closeModelDialog}
      >
        <ModelSwitchCompactionPrompt
          confirmation={modelSwitchConfirmation.confirmation}
          compacting={modelSwitchSaving}
          error={modelSwitchError}
          onCompact={() => {
            void handleCompactAndSwitch();
          }}
          onKeepCurrentModel={closeModelDialog}
        />
      </div>
    );
  }

  return (
    <div
      className={DS.surface.scrim}
      {...modelDialogProps}
      onClick={closeModelDialog}
    >
      <div
        className={`${DS.surface.dialog} w-full max-w-md space-y-4 p-5 ${modelOnly ? "max-h-full overflow-y-auto" : ""}`}
        onClick={(event) => event.stopPropagation()}
      >
        <div>
          <div className={DS.text.title}>{DIALOG_TITLE}</div>
          <p className={`mt-1 ${DS.text.prose}`}>
            Changes apply only to this session.
            {sessionSummary ? ` ${sessionSummary}` : ""}
          </p>
        </div>

        <div className="text-[13px]">
          <span className="text-text-muted">Current model</span>
          <span className="ml-2 text-text-primary">
            {modelDialogQuery.error
              ? "Unable to load current model"
              : formatSessionModelLabel(modelDialogQuery.data, modelOptions)}
          </span>
        </div>

        <div className="space-y-3">
          <div className="space-y-1.5">
            {modelOptionsError ? (
              <div className="text-xs text-error" role="alert">
                <div>Failed to load models: {modelOptionsError}</div>
                <button
                  type="button"
                  className={`${DS.button.base} ${DS.button.size.sm} ${DS.button.variant.danger} -ml-2.5 mt-1`}
                  onClick={() => {
                    void loadModelOptions();
                  }}
                >
                  Retry
                </button>
              </div>
            ) : modelOptionsLoading ? (
              <div className={`flex h-10 items-center text-[13px] md:h-9 ${DS.motion.live}`} role="status">
                Loading models...
              </div>
            ) : modelOnly ? (
              <LaunchModelSelect id="session-model" ariaLabel="Model for this chat" models={availableModels}
                value={modelDraft} placeholderLabel="Choose a model" placeholderDisabled disabled={modelSwitchSaving}
                unlistedModelId={availableModels.some((entry) => entry.id === modelDraft) ? undefined : modelDraft}
                onChange={(id) => {
                  modelDialogTouchedRef.current = true;
                  setModelDraft(id);
                  const efforts = availableModels.find((entry) => entry.id === id)?.supportedReasoningEfforts;
                  setReasoningDraft(efforts?.find((effort) => effort === dialogSelectedReasoningEffort) ?? "");
                }} />
            ) : (
              <ModelPresetPicker
                idPrefix="session-model"
                showSlotLabels
                models={availableModels}
                selectedModelId={modelDraft}
                selectedPresetSlot={dialogPresetSlot}
                globalDefaultModelId={modelPresetMemory.globalDefaultModelId}
                presets={modelPresetMemory.presets}
                disabled={modelSwitchSaving}
                onSelectPreset={handleDialogPresetChange}
                onSelectModel={handleDialogModelChange}
              />
            )}
            {!modelOptionsError && (
              <button
                type="button"
                onClick={() => { void loadModelOptions(true); }}
                disabled={modelOptionsLoading || modelSwitchSaving}
                className={`${DS.button.base} ${DS.button.size.sm} ${DS.button.variant.ghost} -ml-2.5`}
              >
                <RotateCw className={`h-3 w-3 ${modelOptionsLoading ? "animate-spin" : ""}`} aria-hidden="true" />
                Refresh model list
              </button>
            )}
          </div>

          {!selectedDialogDisablesReasoning && (
            <div className="space-y-1.5">
              <LaunchOptionRow
                ariaLabel="Effort for this session"
                options={dialogReasoningOptions}
                selectedValue={dialogSelectedReasoningEffort}
                onChange={(value) => {
                  modelDialogTouchedRef.current = true;
                  setReasoningDraft(value ?? "");
                }}
                disabled={modelSwitchSaving}
              />
              {!canKeepCurrentReasoningEffort && currentEffortLookupReady && currentReasoningEffort && (
                <div className="text-xs text-text-faint">
                  Current: {formatReasoningEffortLabel(currentReasoningEffort, currentDialogModel)}
                  {" (not supported by selected model)"}
                </div>
              )}
            </div>
          )}

          {dialogContextOptions.length > 0 && (
            <LaunchOptionRow
              ariaLabel="Context for this session"
              options={dialogContextOptions}
              selectedValue={dialogSelectedContextTier}
              onChange={(value) => {
                modelDialogTouchedRef.current = true;
                setContextTierDraft(value ?? "");
              }}
              disabled={modelSwitchSaving}
            />
          )}

          {!modelOnly && <FormRow
            label="Playbook"
            htmlFor="session-playbook"
            help={!playbookChanged && playbookSourceLabel ? `Set by ${playbookSourceLabel}` : undefined}
          >
            <PlaybookSelect
              id="session-playbook"
              inputSize="sm"
              playbooks={playbooksQuery.data ?? []}
              value={playbookDraft}
              emptyLabel={playbookEmptyLabel}
              includeDirect
              disabled={modelSwitchSaving}
              onValueChange={(value) => {
                playbookTouchedRef.current = true;
                setPlaybookDraft(value);
              }}
            />
          </FormRow>}
        </div>

        {modelSwitchError && (
          <div className="text-xs text-error" role="alert">
            {modelSwitchError}
          </div>
        )}

        {busy && (
          <div className="text-xs text-text-faint" role="status">
            This session is working. You can save once it is idle.
          </div>
        )}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            className={`${DS.button.base} ${DS.button.size.md} ${DS.button.variant.ghost}`}
            onClick={closeModelDialog}
            disabled={modelSwitchSaving}
          >
            Cancel
          </button>
          <button
            type="button"
            className={`${DS.button.base} ${DS.button.size.md} ${DS.button.variant.primary}`}
            onClick={() => {
              void handleSaveModelSwitch();
            }}
            disabled={!canSaveModelSwitch}
            title={busy ? "This session is busy" : undefined}
          >
            {modelSwitchSaving && <Loader2 size={14} className="animate-spin" />}
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
