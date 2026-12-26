import { useEffect, useRef } from "react";
import {
  MAX_PROMPT_OVERRIDE_LENGTH,
  type PromptCapture,
  type PromptCustomizablePart,
  type PromptOverride,
  type PromptOverrideKey,
} from "../../../shared/prompt-inspector.js";
import { Badge, Button, DisclosureRow, EmptyHint, Section, SegmentedControl, type SegmentedOption } from "../../design/primitives";
import { DS, cx } from "../../design/tokens";
import type { PromptOverrideState } from "../../hooks/queries/usePromptOverrides";
import { DraftTextField, keepDraftText } from "./DraftTextField";
import { ExactText, TOUCH_ROW } from "./PromptText";
import { currentOverride, formatChars, groupCustomizable, overriddenKeys, overrideText } from "./prompt-inspector-model";

type Mode = "default" | PromptOverride["mode"];

const MODE_LABEL: Record<Mode, string> = { default: "Default", custom: "Custom", cli: "CLI text", off: "Off" };

export interface PromptEditProps {
  overrides: PromptOverrideState;
  open: Partial<Record<PromptOverrideKey, boolean>>;
  onOpenChange: (key: PromptOverrideKey, open: boolean) => void;
  /** The row to move focus to, after Edit in the Sections view. */
  focusKey: PromptOverrideKey | null;
  onFocused: () => void;
  onShowPrompt: () => void;
  showPromptDisabled: boolean;
}

const draftKey = (key: PromptOverrideKey) => `prompt.${key}`;

/** Saves a change that drops custom text, which stays in the tab as an unsaved edit. */
function replaceOverride(part: PromptCustomizablePart, next: PromptOverride | null, overrides: PromptOverrideState) {
  const current = currentOverride(part, overrides.saved);
  if (current?.mode === "custom") keepDraftText(draftKey(part.key), current.text);
  overrides.setRowEditing(part.key, false);
  overrides.save(part.key, next);
}

function EditControls({ part, overrides, onShowPrompt, showPromptDisabled }: { part: PromptCustomizablePart } & PromptEditProps) {
  const current = currentOverride(part, overrides.saved);
  const save = overrides.saves[part.key];
  const saving = save?.state === "saving";
  const error = save?.state === "failed" ? save.message : null;
  const savedMode: Mode = current?.mode ?? "default";
  const mode: Mode = saving ? save.override?.mode ?? "default" : overrides.editing[part.key] ? "custom" : savedMode;
  const choose = (next: Mode) => {
    if (next === "custom") overrides.setRowEditing(part.key, true);
    else if (next === savedMode) overrides.setRowEditing(part.key, false);
    else replaceOverride(part, next === "default" ? null : { mode: next }, overrides);
  };
  const options: SegmentedOption<Mode>[] = [
    { value: "default", label: MODE_LABEL.default },
    { value: "custom", label: MODE_LABEL.custom },
    ...(part.cliText !== undefined ? [{ value: "cli" as const, label: MODE_LABEL.cli }] : []),
    { value: "off", label: MODE_LABEL.off },
  ];
  const changedSinceCapture = overrides.saved !== null && JSON.stringify(current) !== JSON.stringify(part.override);
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl ariaLabel={`Text for ${part.title}`} size="sm" value={mode} onChange={choose} options={options} disabled={saving} />
        {current && <Button size="sm" variant="ghost" disabled={saving} onClick={() => replaceOverride(part, null, overrides)}>Reset</Button>}
      </div>
      {mode === "custom" && (
        <DraftTextField
          storageKey={draftKey(part.key)}
          label={`Custom text for ${part.title}`}
          hideLabel
          multiline
          rows={10}
          value={current?.mode === "custom" ? current.text : part.defaultText}
          maxLength={MAX_PROMPT_OVERRIDE_LENGTH}
          help={part.generated ? "Custom text won't update for each chat." : undefined}
          footer={(text) => <span>{text.length.toLocaleString()} / {MAX_PROMPT_OVERRIDE_LENGTH.toLocaleString()}</span>}
          error={error}
          pending={saving}
          onCommit={(text) => overrides.save(part.key, { mode: "custom", text })}
          onCancel={() => overrides.setRowEditing(part.key, false)}
        />
      )}
      {error && mode !== "custom" && <p role="alert" className="text-xs text-error">{error}</p>}
      {changedSinceCapture && !saving && (
        <div className="flex flex-wrap items-center gap-2">
          <span role="status" className={DS.field.help}>Saved</span>
          <Button size="sm" disabled={showPromptDisabled} onClick={onShowPrompt}>Show prompt</Button>
        </div>
      )}
    </>
  );
}

function EditRow({ part, ...props }: { part: PromptCustomizablePart } & PromptEditProps) {
  const { overrides, open, onOpenChange, focusKey, onFocused } = props;
  const ref = useRef<HTMLDivElement>(null);
  const focused = focusKey === part.key;
  useEffect(() => {
    if (!focused) return;
    ref.current?.focus();
    onFocused();
  }, [focused, onFocused]);

  const current = currentOverride(part, overrides.saved);
  const save = overrides.saves[part.key];
  const state = save?.state === "saving" ? "Saving…"
    : save?.state === "failed" ? <Badge tone="danger">Not saved</Badge>
      : current ? <Badge>{MODE_LABEL[current.mode]}</Badge>
        : !part.editedIn && MODE_LABEL.default;
  return (
    <div ref={ref} tabIndex={-1} role="group" aria-label={part.title} className={cx(DS.focus, "min-w-0 rounded-md")}>
      <DisclosureRow className={cx("py-1", TOUCH_ROW)} label={part.title} title={part.title} detail={part.description}
        meta={<>{state && <span>{state}</span>}{formatChars(overrideText(part, current).length)}</>}
        expanded={open[part.key] ?? false} onToggle={(next) => onOpenChange(part.key, next)}>
        <div className="space-y-2 py-1">
          {part.description && <p className={DS.text.prose}>{part.description}</p>}
          {part.group && <p className={DS.field.help}>Sections inside this one are edited separately.</p>}
          {part.editedIn ? <p className={DS.field.help}>Edited in {part.editedIn}</p> : <EditControls part={part} {...props} />}
          <DisclosureRow className={TOUCH_ROW} label={part.editedIn ? "Current text" : "Default text"} meta={formatChars(part.defaultText.length)}>
            <ExactText label={`${part.title} default text`} text={part.defaultText} />
          </DisclosureRow>
          {part.cliText !== undefined && (
            <DisclosureRow className={TOUCH_ROW} label="CLI text" meta={formatChars(part.cliText.length)}>
              <ExactText label={`${part.title} CLI text`} text={part.cliText} />
            </DisclosureRow>
          )}
        </div>
      </DisclosureRow>
    </div>
  );
}

/** Every part of the prompt that can be changed, as the capture lists them. */
export function PromptEditView({ capture, ...props }: { capture: PromptCapture } & PromptEditProps) {
  const { overrides } = props;
  const { sections, bridge } = groupCustomizable(capture.customizable);
  const keys = overriddenKeys(capture, overrides.saved);
  const absent = capture.absentOverrides.filter((key) => keys.includes(key));
  const saving = Object.values(overrides.saves).some((save) => save?.state === "saving");

  const resetAll = () => {
    if (!window.confirm("Reset every prompt edit, including edits for other setups?")) return;
    for (const key of keys) {
      const part = capture.customizable.find((candidate) => candidate.key === key);
      if (part) replaceOverride(part, null, overrides);
      else overrides.save(key, null);
    }
  };
  const resetAbsent = (key: PromptOverrideKey) => {
    if (window.confirm(`Delete the saved edit "${key}"?\n\nThis can't be undone.`)) overrides.save(key, null);
  };

  return (
    <div className="space-y-4">
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
        <p className={DS.field.help}>Edits apply to new and resumed chats.</p>
        {keys.length > 0 && <Button size="sm" variant="ghost" disabled={saving} onClick={resetAll}>All defaults</Button>}
      </div>
      {capture.customizable.length === 0 && <EmptyHint>Nothing to edit.</EmptyHint>}
      {sections.length > 0 && (
        <Section label="CLI sections">
          <p className={cx(DS.field.help, "mb-1")}>Prompt changes don't change permissions.</p>
          <div className={DS.surface.divided}>
            {sections.map(({ part, pieces }) => (
              <div key={part.key} className="min-w-0">
                <EditRow part={part} {...props} />
                {pieces.length > 0 && <div className="pl-4">{pieces.map((piece) => <EditRow key={piece.key} part={piece} {...props} />)}</div>}
              </div>
            ))}
          </div>
        </Section>
      )}
      {bridge.length > 0 && (
        <Section label="Added by the Bridge">
          <div className={DS.surface.divided}>{bridge.map((part) => <EditRow key={part.key} part={part} {...props} />)}</div>
        </Section>
      )}
      {absent.length > 0 && (
        <Section label="Saved edits not in this setup" count={absent.length}>
          <ul className={DS.surface.divided}>
            {absent.map((key) => {
              const save = overrides.saves[key];
              return (
                <li key={key} className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-1">
                  <span className={cx(DS.text.literal, "min-w-0 [overflow-wrap:anywhere]")}>{key}</span>
                  <Button size="sm" variant="ghost" disabled={save?.state === "saving"} aria-label={`Reset ${key}`} onClick={() => resetAbsent(key)}>
                    {save?.state === "saving" ? "Saving…" : "Reset"}
                  </Button>
                  {save?.state === "failed" && <p role="alert" className="w-full text-xs text-error">{save.message}</p>}
                </li>
              );
            })}
          </ul>
        </Section>
      )}
    </div>
  );
}
