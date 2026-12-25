import { useState, useEffect, useRef, useCallback } from "react";
import type { ChecklistItem } from "../api";
import { patchChecklistItem, deleteChecklistItem } from "../api";
import { deadlineUrgency, deadlineLabel, DEADLINE_STYLES, CHECKBOX_URGENCY } from "../checklist-helpers";
import useLongPressMenu from "../hooks/useLongPressMenu";
import ContextMenu, { CtxItem, CtxDivider } from "./ContextMenu";
import {
  Check,
  Pencil,
  CalendarDays,
  CalendarX2,
  Trash2,
  AlertTriangle,
  X,
} from "lucide-react";
import { DS, cx } from "../design/tokens";
import { prefersReducedMotion } from "../lib/motion";
import { haptic } from "../lib/haptics";
import { useFailureToast } from "../useFailureToast";

// ── Variant-specific props ──────────────────────────────────────

interface BaseProps {
  checklistItem: ChecklistItem;
  /** Called after patchChecklistItem for edit/deadline/toggle (default behavior) */
  onUpdate: (checklistItem: ChecklistItem) => void;
  /** Called after deleteChecklistItem completes */
  onDelete: (id: string) => void;
  /** Whether deletion is allowed (default: true) */
  canDelete?: boolean;
  /** Override default toggle (patchChecklistItem + onUpdate). Parent handles API + state. */
  onToggle?: () => void;
  /** Called on deadline change. If provided, replaces onUpdate for deadline changes. */
  onDeadlineChange?: (deadline: string | null) => void;
}

interface PanelVariantProps extends BaseProps {
  variant: "panel";
  /** Scroll-to and flash animation */
  highlight?: boolean;
}

interface CardVariantProps extends BaseProps {
  variant: "card";
  /** Scroll-to and flash animation */
  highlight?: boolean;
}

type ChecklistItemRowProps = PanelVariantProps | CardVariantProps;

// ── Component ───────────────────────────────────────────────────

export default function ChecklistItemRow(props: ChecklistItemRowProps) {
  const { checklistItem, onUpdate, onDelete, canDelete = true, variant } = props;
  const highlight = props.highlight ?? false;

  const dateRef = useRef<HTMLInputElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const editRef = useRef<HTMLInputElement>(null);

  const urgency = deadlineUrgency(checklistItem.deadline, checklistItem.done);
  const showFailure = useFailureToast();
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState(checklistItem.text);

  // Context menu
  const { bind, menu, closeMenu, isTarget } = useLongPressMenu<string>();
  const pressing = isTarget(checklistItem.id);

  // Scroll into view on highlight
  useEffect(() => {
    if (highlight && rowRef.current) {
      rowRef.current.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "center" });
    }
  }, [highlight]);

  // Focus edit input
  useEffect(() => {
    if (editing && editRef.current) {
      editRef.current.focus();
      editRef.current.select();
    }
  }, [editing]);

  const commitEdit = useCallback(async () => {
    const trimmed = editText.trim();
    setEditing(false);
    if (!trimmed || trimmed === checklistItem.text) {
      setEditText(checklistItem.text);
      return;
    }
    const snapshot = { ...checklistItem } as ChecklistItem;
    onUpdate({ ...checklistItem, text: trimmed } as ChecklistItem);
    try {
      await patchChecklistItem(checklistItem.id, { text: trimmed });
    } catch (error) {
      onUpdate(snapshot);
      showFailure("Could not save the item", error);
    }
  }, [editText, checklistItem, onUpdate, showFailure]);

  const handleToggle = useCallback(async () => {
    haptic(checklistItem.done ? "selection" : "light");
    if (props.onToggle) {
      props.onToggle();
    } else {
      const snapshot = { ...checklistItem } as ChecklistItem;
      onUpdate({ ...checklistItem, done: !checklistItem.done } as ChecklistItem);
      try {
        await patchChecklistItem(checklistItem.id, { done: !checklistItem.done });
      } catch (error) {
        onUpdate(snapshot);
        showFailure("Could not update the item", error);
      }
    }
  }, [checklistItem, onUpdate, props.onToggle, showFailure]);

  const handleDelete = useCallback(async () => {
    onDelete(checklistItem.id);
    try {
      await deleteChecklistItem(checklistItem.id);
    } catch (error) {
      // The next refetch restores the item.
      showFailure("Could not delete the item", error);
    }
  }, [checklistItem.id, onDelete, showFailure]);

  const handleSetDeadline = useCallback(() => {
    const el = dateRef.current;
    if (!el) return;
    el.focus();
    try { el.showPicker(); } catch { /* focus alone opens picker on mobile */ }
  }, []);

  const handleClearDeadline = useCallback(async () => {
    const prevDeadline = checklistItem.deadline;
    if (props.onDeadlineChange) {
      props.onDeadlineChange(null);
    } else {
      onUpdate({ ...checklistItem, deadline: undefined } as ChecklistItem);
    }
    try {
      await patchChecklistItem(checklistItem.id, { deadline: null });
    } catch (error) {
      if (props.onDeadlineChange) {
        props.onDeadlineChange(prevDeadline ?? null);
      } else {
        onUpdate({ ...checklistItem } as ChecklistItem);
      }
      showFailure("Could not change the deadline", error);
    }
  }, [checklistItem, onUpdate, props.onDeadlineChange, showFailure]);

  const handleDateChange = useCallback(async (val: string | null) => {
    const prevDeadline = checklistItem.deadline;
    if (props.onDeadlineChange) {
      props.onDeadlineChange(val);
    } else {
      onUpdate({ ...checklistItem, deadline: val ?? undefined } as ChecklistItem);
    }
    try {
      await patchChecklistItem(checklistItem.id, { deadline: val });
    } catch (error) {
      if (props.onDeadlineChange) {
        props.onDeadlineChange(prevDeadline ?? null);
      } else {
        onUpdate({ ...checklistItem } as ChecklistItem);
      }
      showFailure("Could not change the deadline", error);
    }
  }, [checklistItem, onUpdate, props.onDeadlineChange, showFailure]);

  const startEdit = useCallback(() => {
    if (!checklistItem.done) {
      setEditText(checklistItem.text);
      setEditing(true);
    }
  }, [checklistItem.done, checklistItem.text]);

  // Variant-specific styling
  const isPanel = variant === "panel";
  const isCard = variant === "card";

  const rowClass = isPanel
    ? cx("flex items-start gap-1.5 px-3 py-1 group select-none hover:bg-bg-hover rounded-md transition-colors", highlight ? "animate-checklist-highlight" : "", pressing ? "bg-bg-hover scale-[0.98]" : "")
    : cx("flex items-start gap-2 px-3 py-2 select-none rounded-md bg-bg-surface group", highlight ? "animate-checklist-highlight" : "", pressing ? "scale-[0.98]" : "");

  const textClass = isPanel
    ? cx("text-xs break-words", checklistItem.done ? "text-text-faint line-through" : "text-text-secondary")
    : cx("text-sm break-words", checklistItem.done ? "text-text-faint line-through" : "text-text-primary");

  const checkboxSize = isPanel ? "w-3.5 h-3.5" : "w-3.5 h-3.5";
  const checkIconSize = 9;

  return (
    <>
      <div
        ref={rowRef}
        id={`focus-action-${checklistItem.id}`}
        data-checklist-item-id={checklistItem.id}
        className={rowClass}
        style={{ WebkitTouchCallout: "none" }}
        {...bind(checklistItem.id, () => {})}
      >
        {/* Checkbox */}
        <button
          onClick={async (e) => {
            e.stopPropagation();
            await handleToggle();
          }}
          className="shrink-0 flex items-center justify-center mt-0.5"
           aria-label={checklistItem.done ? "Mark incomplete" : "Mark complete"}
        >
          <span className={cx(checkboxSize, "rounded border flex items-center justify-center transition-colors", checklistItem.done
              ? DS.checkbox.checked
              : CHECKBOX_URGENCY[urgency])}>
            {checklistItem.done && <Check size={checkIconSize} strokeWidth={3} />}
          </span>
        </button>

        {/* Content */}
        <div className="flex-1 min-w-0">
          {editing ? (
            <input
              ref={editRef}
              type="text"
              value={editText}
              onChange={(e) => setEditText(e.target.value)}
              onBlur={commitEdit}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitEdit();
                if (e.key === "Escape") { setEditText(checklistItem.text); setEditing(false); }
              }}
              className={cx(DS.field.input, DS.field.inputSize.sm)}
            />
          ) : (
            <span
              data-pressable={checklistItem.done ? undefined : ""}
              onClick={(e) => {
                if (!checklistItem.done) {
                  e.stopPropagation();
                  startEdit();
                }
              }}
              className={cx(textClass, !checklistItem.done ? "cursor-text" : "")}
            >
              {checklistItem.text}
            </span>
          )}

          {/* Sub-line: deadline */}
          {!editing && (
            <div className={cx("flex items-center gap-2", isPanel ? "" : "mt-0.5")}>
              {/* Deadline badge */}
              {checklistItem.deadline && !checklistItem.done && (
                isPanel ? (
                  <span
                    className={cx("inline-flex items-center gap-0.5 ml-1.5 px-1 py-0.5 -my-0.5 rounded text-[10px]", DEADLINE_STYLES[urgency])}
                  >
                    {urgency === "overdue" && "⚠ "}{deadlineLabel(checklistItem.deadline)}
                  </span>
                ) : (
                  <span className={cx("shrink-0 flex items-center gap-0.5", isCard ? "text-[10px]" : "", urgency === "overdue" ? "text-error" : urgency === "soon" ? "text-warning" : "text-text-faint")}>
                    {urgency === "overdue" && <AlertTriangle size={10} />}
                    {deadlineLabel(checklistItem.deadline)}
                  </span>
                )
              )}
            </div>
          )}
        </div>

        {/* opacity-0, not sr-only: its clip blocks showPicker() on mobile. */}
        <input
          ref={dateRef}
          type="date"
          className="absolute opacity-0 pointer-events-none w-0 h-0 overflow-hidden"
          tabIndex={-1}
          value={checklistItem.deadline ?? ""}
          onChange={async (e) => {
            const val = e.target.value || null;
            await handleDateChange(val);
          }}
        />
      </div>

      {/* Context menu */}
      {menu && (
        <ContextMenu position={menu} onClose={closeMenu}>
          {!checklistItem.done && (
            <CtxItem
              icon={<Pencil size={14} />}
              label="Edit"
              onClick={() => { closeMenu(); startEdit(); }}
            />
          )}
          <CtxItem
            icon={<CalendarDays size={14} />}
            label="Set deadline"
            onClick={() => { closeMenu(); handleSetDeadline(); }}
          />
          {checklistItem.deadline && (
            <CtxItem
              icon={<CalendarX2 size={14} />}
              label="Clear deadline"
              onClick={() => { closeMenu(); handleClearDeadline(); }}
            />
          )}
          {canDelete && (
            <>
              <CtxDivider />
              <CtxItem
                icon={<Trash2 size={14} />}
                label="Delete"
                tone="danger"
                onClick={() => { closeMenu(); handleDelete(); }}
              />
            </>
          )}
        </ContextMenu>
      )}
    </>
  );
}
