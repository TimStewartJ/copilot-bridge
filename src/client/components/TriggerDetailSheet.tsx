import { useEffect, useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  createTrigger,
  fetchServerTimezone,
  updateTrigger,
  type TriggerView,
} from "../api";
import Dialog from "../design/Dialog";
import {
  Button,
  DisclosureRow,
  EmptyHint,
  FormRow,
  Notice,
  SegmentedControl,
  Select,
  Switch,
  TextArea,
  TextInput,
} from "../design/primitives";
import { DS, cx } from "../design/tokens";
import { useModelRolesQuery } from "../hooks/queries/useModels";
import { usePlaybooksQuery } from "../hooks/queries/usePlaybooks";
import type { TriggerAction } from "../hooks/queries/useTriggers";
import type { TriggerSheetMode } from "../hooks/useTriggerDetail";
import { haptic } from "../lib/haptics";
import {
  buildTriggerCreate,
  buildTriggerUpdate,
  MAX_NEW_TASK_RUNS,
  toDatetimeLocalValue,
  triggerFormState,
  type TriggerFormState,
  type TriggerTimingMode,
} from "../lib/trigger-form";
import { TRIGGER_THEN_LABEL, triggerLabel } from "../lib/trigger-presentation";
import { MODEL_PRESET_SLOTS, isModelPresetSlot } from "../../shared/model-presets.js";
import PlaybookSelect from "./shared/PlaybookSelect";
import TriggerDetail from "./triggers/TriggerDetail";
import { describeTriggerTier, SAME_AS_NEW_CHATS, useAvailableModels } from "./triggers/trigger-models";

const CRON_PRESETS = [
  { label: "Every weekday at 8 AM", cron: "0 8 * * 1-5" },
  { label: "Every day at 8 AM", cron: "0 8 * * *" },
  { label: "Every day at 6 PM", cron: "0 18 * * *" },
  { label: "Every hour", cron: "0 * * * *" },
  { label: "Every Monday at 9 AM", cron: "0 9 * * 1" },
  { label: "Every Friday at 5 PM", cron: "0 17 * * 5" },
];
const CUSTOM_CRON = "custom";

interface TriggerDetailSheetProps {
  /** The trigger shown or edited; null while creating. */
  trigger: TriggerView | null;
  taskId: string;
  mode: TriggerSheetMode;
  onClose: () => void;
  onSwitchToEdit: () => void;
  onSwitchToView: () => void;
  onAction: (action: TriggerAction, id: string) => Promise<void>;
  /** A trigger was created or changed. */
  onSaved: (trigger: TriggerView) => void;
  onSelectSession?: (sessionId: string) => void;
}

export default function TriggerDetailSheet({
  trigger,
  taskId,
  mode,
  onClose,
  onSwitchToEdit,
  onSwitchToView,
  onAction,
  onSaved,
  onSelectSession,
}: TriggerDetailSheetProps) {
  if (mode !== "create") {
    if (!trigger) {
      return (
        <Dialog title="Trigger" pending={false} onClose={onClose}>
          <EmptyHint>Loading…</EmptyHint>
        </Dialog>
      );
    }
    if (mode === "edit") {
      return <TriggerEditor key={trigger.id} trigger={trigger} onClose={onSwitchToView} onSaved={onSaved} />;
    }
    return (
      <ViewMode
        trigger={trigger}
        onClose={onClose}
        onSwitchToEdit={onSwitchToEdit}
        onAction={onAction}
        onSelectSession={onSelectSession}
      />
    );
  }
  return <TriggerEditor trigger={null} taskId={taskId} onClose={onClose} onSaved={onSaved} />;
}

// ── View ─────────────────────────────────────────────────────────

function ViewMode({
  trigger,
  onClose,
  onSwitchToEdit,
  onAction,
  onSelectSession,
}: {
  trigger: TriggerView;
  onClose: () => void;
  onSwitchToEdit: () => void;
  onAction: (action: TriggerAction, id: string) => Promise<void>;
  onSelectSession?: (sessionId: string) => void;
}) {
  return (
    <Dialog title={triggerLabel(trigger)} pending={false} onClose={onClose}>
      <TriggerDetail
        trigger={trigger}
        onAction={onAction}
        onEdit={onSwitchToEdit}
        onDeleted={onClose}
        onSelectSession={onSelectSession}
      />
    </Dialog>
  );
}

// ── Create and edit ──────────────────────────────────────────────

const TIMING_OPTIONS = [
  { value: "once" as const, label: "Once" },
  { value: "every" as const, label: "Every" },
  { value: "cron" as const, label: "Cron" },
];

const THEN_OPTIONS = [
  { value: "new_chat" as const, label: TRIGGER_THEN_LABEL.new_chat },
  { value: "new_task" as const, label: TRIGGER_THEN_LABEL.new_task },
];

type TriggerEditorProps = ({ trigger: TriggerView; taskId?: never } | { trigger: null; taskId: string }) & {
  onClose: () => void;
  onSaved: (trigger: TriggerView) => void;
};

export function TriggerEditor({ trigger, taskId, onClose, onSaved }: TriggerEditorProps) {
  const id = useId();
  const creating = !trigger;
  const serverTimezone = useQuery({
    queryKey: ["server-timezone"],
    queryFn: fetchServerTimezone,
    staleTime: Infinity,
    enabled: creating,
  }).data;
  const [form, setForm] = useState<TriggerFormState>(() => triggerFormState(trigger, { timezone: "" }));
  const [cronPreset, setCronPreset] = useState(() => CRON_PRESETS.find((preset) => preset.cron === form.cron)?.cron ?? CUSTOM_CRON);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const playbooksQuery = usePlaybooksQuery();
  const models = useAvailableModels();
  const tiers = useModelRolesQuery().data?.tiers;

  useEffect(() => {
    if (creating && serverTimezone) setForm((current) => current.timezone ? current : { ...current, timezone: serverTimezone });
  }, [creating, serverTimezone]);

  const set = <K extends keyof TriggerFormState>(key: K, value: TriggerFormState[K]) => setForm((current) => ({ ...current, [key]: value }));

  async function persist(write: () => Promise<TriggerView>) {
    setPending(true);
    setError("");
    try {
      const saved = await write();
      haptic("success");
      onSaved(saved);
    } catch (cause) {
      haptic("error");
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  }

  function save() {
    if (!trigger) {
      const built = buildTriggerCreate(form, taskId);
      if (built.ok) void persist(() => createTrigger(built.input));
      else setError(built.error);
      return;
    }
    const built = buildTriggerUpdate(form, trigger);
    if (!built.ok) setError(built.error);
    else if (Object.keys(built.input).length === 0) onClose();
    else void persist(() => updateTrigger(trigger.id, built.input));
  }

  const then = form.then;
  const startsChats = then === "new_chat" || then === "new_task";
  // A task-creating trigger must have a run limit or an end, so those sit beside its title.
  const limitRows = (
    <>
      <FormRow label="Max runs" htmlFor={`${id}-max`}>
        <TextInput id={`${id}-max`} type="number" min={1} max={then === "new_task" ? MAX_NEW_TASK_RUNS : undefined} value={form.maxRuns}
          disabled={pending} placeholder="No limit" className="w-32" onChange={(event) => set("maxRuns", event.target.value)} />
      </FormRow>
      <FormRow label="Ends" htmlFor={`${id}-ends`}>
        <TextInput id={`${id}-ends`} type="datetime-local" value={form.expiresAt} disabled={pending}
          onChange={(event) => set("expiresAt", event.target.value)} />
      </FormRow>
    </>
  );
  return (
    <Dialog title={creating ? "New trigger" : "Edit trigger"} pending={pending} onClose={onClose}>
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); save(); }}>
        <FormRow label="Name" htmlFor={`${id}-name`}>
          <TextInput id={`${id}-name`} value={form.name} disabled={pending} maxLength={200} placeholder="Optional"
            onChange={(event) => set("name", event.target.value)} />
        </FormRow>
        <FormRow label="Prompt" htmlFor={`${id}-prompt`}>
          <TextArea id={`${id}-prompt`} rows={6} value={form.prompt} disabled={pending} className="min-h-32 resize-y"
            onChange={(event) => set("prompt", event.target.value)} />
        </FormRow>
        <FormRow label="Does">
          {creating ? (
            <SegmentedControl ariaLabel="What it does" options={THEN_OPTIONS} value={then} disabled={pending}
              onChange={(value) => set("then", value)} />
          ) : (
            <p className={cx(DS.text.rowLabel, "pt-2")}>{TRIGGER_THEN_LABEL[then]}</p>
          )}
        </FormRow>
        {then === "new_task" && (
          <FormRow label="Task title" htmlFor={`${id}-title`}>
            <TextInput id={`${id}-title`} value={form.title} disabled={pending} maxLength={200}
              onChange={(event) => set("title", event.target.value)} />
          </FormRow>
        )}
        {then === "new_task" && limitRows}
        <FormRow label="When">
          <div className="space-y-2">
            <SegmentedControl<TriggerTimingMode> ariaLabel="Timing" options={TIMING_OPTIONS} value={form.timing} disabled={pending}
              onChange={(value) => set("timing", value)} />
            {form.timing === "once" && (
              <TextInput type="datetime-local" aria-label="Run at" value={form.runAt} disabled={pending}
                min={toDatetimeLocalValue(new Date())} onChange={(event) => set("runAt", event.target.value)} />
            )}
            {form.timing === "every" && (
              <div className="flex gap-2">
                <TextInput type="number" aria-label="Interval" min={1} value={form.everyCount} disabled={pending} className="w-24"
                  onChange={(event) => set("everyCount", event.target.value)} />
                <Select aria-label="Interval unit" value={form.everyUnit} disabled={pending} className="w-32"
                  onChange={({ target: { value } }) => set("everyUnit", value === "hours" || value === "seconds" ? value : "minutes")}>
                  <option value="seconds">seconds</option>
                  <option value="minutes">minutes</option>
                  <option value="hours">hours</option>
                </Select>
              </div>
            )}
            {form.timing === "cron" && (
              <>
                <Select aria-label="Cron preset" value={cronPreset} disabled={pending}
                  onChange={(event) => {
                    setCronPreset(event.target.value);
                    if (event.target.value !== CUSTOM_CRON) set("cron", event.target.value);
                  }}>
                  {CRON_PRESETS.map((preset) => <option key={preset.cron} value={preset.cron}>{preset.label}</option>)}
                  <option value={CUSTOM_CRON}>Custom</option>
                </Select>
                {cronPreset === CUSTOM_CRON && (
                  <TextInput aria-label="Cron expression" value={form.cron} disabled={pending} className="font-mono" placeholder="0 8 * * 1-5"
                    onChange={(event) => set("cron", event.target.value)} />
                )}
                <TextInput aria-label="Time zone" value={form.timezone} disabled={pending} placeholder={serverTimezone ?? "Server time zone"}
                  onChange={(event) => set("timezone", event.target.value)} />
              </>
            )}
          </div>
        </FormRow>
        <DisclosureRow label="More options">
          <div className="space-y-4 pt-2">
            {form.timing !== "once" && (
              <FormRow label="Check" htmlFor={`${id}-check`}>
                <div className="space-y-2">
                  <Switch id={`${id}-check`} checked={form.checkEnabled} disabled={pending}
                    onChange={(event) => set("checkEnabled", event.target.checked)} />
                  {form.checkEnabled && (
                    <>
                      <TextArea aria-label="Check command" rows={3} value={form.checkCommand} disabled={pending} className="font-mono"
                        placeholder={"gh\npr\nchecks\n123"} onChange={(event) => set("checkCommand", event.target.value)} />
                      <p className={DS.field.help}>One argument per line.</p>
                      <TextInput aria-label="Working directory" value={form.checkCwd} disabled={pending} className="font-mono" placeholder="Working directory"
                        onChange={(event) => set("checkCwd", event.target.value)} />
                      <div className="flex flex-wrap gap-2">
                        <Select aria-label="Fires on" value={form.checkFireOn} disabled={pending} className="min-w-0 flex-1"
                          onChange={(event) => set("checkFireOn", event.target.value === "exit_code" ? "exit_code" : "change")}>
                          <option value="change">Output changes</option>
                          <option value="exit_code">Exit code (10 fires, 11 fires and stops)</option>
                        </Select>
                        <TextInput type="number" aria-label="Timeout seconds" title="Timeout in seconds" min={1} value={form.checkTimeoutSeconds}
                          disabled={pending} className="w-24" onChange={(event) => set("checkTimeoutSeconds", event.target.value)} />
                      </div>
                    </>
                  )}
                </div>
              </FormRow>
            )}
            {then !== "message" && form.timing !== "once" && form.checkEnabled && (
              <FormRow label="Decision model" htmlFor={`${id}-decision`}>
                <div className="space-y-2">
                  <Switch id={`${id}-decision`} checked={form.decisionEnabled} disabled={pending}
                    onChange={(event) => set("decisionEnabled", event.target.checked)} />
                  {form.decisionEnabled && (
                    <>
                      <TextArea aria-label="Decision question" rows={2} value={form.decisionQuestion} disabled={pending}
                        placeholder="Yes/no question answered from check stdout (yes notifies)"
                        onChange={(event) => set("decisionQuestion", event.target.value)} />
                      <TextInput aria-label="Notify message" value={form.decisionNotifyMessage} disabled={pending}
                        placeholder="Fixed message when the decision model answers yes"
                        onChange={(event) => set("decisionNotifyMessage", event.target.value)} />
                    </>
                  )}
                </div>
              </FormRow>
            )}
            {startsChats && <FormRow label="AI model" htmlFor={`${id}-model`}>
              <Select id={`${id}-model`} value={form.modelTier} disabled={pending}
                onChange={(event) => set("modelTier", isModelPresetSlot(event.target.value) ? event.target.value : "")}>
                <option value="">{SAME_AS_NEW_CHATS}</option>
                {MODEL_PRESET_SLOTS.map((slot) => (
                  <option key={slot} value={slot}>{describeTriggerTier(slot, tiers, models).label}</option>
                ))}
              </Select>
            </FormRow>}
            {startsChats && <FormRow label="Playbook" htmlFor={`${id}-playbook`}>
              <PlaybookSelect id={`${id}-playbook`} playbooks={playbooksQuery.data ?? []} value={form.playbook} disabled={pending}
                onValueChange={(value) => set("playbook", value)} emptyLabel="None" />
            </FormRow>}
            {then === "new_chat" && (
              <FormRow label="Keep chats" htmlFor={`${id}-keep`}>
                <TextInput id={`${id}-keep`} type="number" min={0} value={form.keepChats} disabled={pending} placeholder="All"
                  title="Older chats it started are archived" className="w-32" onChange={(event) => set("keepChats", event.target.value)} />
              </FormRow>
            )}
            {then !== "new_task" && limitRows}
          </div>
        </DisclosureRow>
        {error && <Notice tone="danger" title="The trigger was not saved">{error}</Notice>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" disabled={pending} onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={pending}>
            {pending ? "Saving…" : creating ? "Create trigger" : "Save"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
