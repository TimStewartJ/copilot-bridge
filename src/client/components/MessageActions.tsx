import { Check, Clock, Copy, GitFork, Loader2, MoreHorizontal, Pencil, TextSelect, Undo2, X } from "lucide-react";
import type { ChatMessage } from "../api";
import { timeAgo } from "../time";
import ContextMenu, { CtxDivider, CtxItem, type ContextMenuPosition } from "./ContextMenu";
import { DS } from "../design/tokens";

export interface MessageActionMenuTarget {
  key: string;
  message: ChatMessage;
}

function formatMessageTimestamp(timestamp?: string): { primary: string; detail?: string } {
  if (!timestamp) return { primary: "Timestamp unavailable" };
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return { primary: timestamp };
  return {
    primary: date.toLocaleString(),
    detail: timeAgo(timestamp),
  };
}

function hasSelectableText(message: ChatMessage): boolean {
  const content = message.content.trim();
  return content.length > 0 && content !== "(image)" && content !== "(attachment)";
}

interface MessageActionToolbarProps {
  messageKey: string;
  message: ChatMessage;
  copied: boolean;
  onCopy: (key: string, message: ChatMessage) => void;
  onOpenMenu: (x: number, y: number, key: string, message: ChatMessage) => void;
}

const actionButtonClass = `inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors hover:bg-bg-hover hover:text-text-primary disabled:cursor-wait disabled:opacity-50 ${DS.focus}`;
/** Room for a fingertip between the pressed point and the menu. */
const TOUCH_ANCHOR_GAP = 24;

export function MessageActionToolbar({
  messageKey,
  message,
  copied,
  onCopy,
  onOpenMenu,
}: MessageActionToolbarProps) {
  return (
    <>
      <button
        type="button"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onCopy(messageKey, message);
        }}
        className={actionButtonClass}
        aria-label={copied ? "Copied message" : "Copy message"}
        title={copied ? "Copied" : "Copy message"}
      >
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </button>
      <button
        type="button"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          onOpenMenu(rect.left, rect.bottom + 4, messageKey, message);
        }}
        className={actionButtonClass}
        aria-label="Open message actions"
        title="Message actions"
      >
        <MoreHorizontal size={14} />
      </button>
    </>
  );
}

interface MessageActionsMenuProps {
  position: ContextMenuPosition;
  /** Opened by a long press: open above the finger so it does not cover the menu. */
  fromTouch?: boolean;
  target: MessageActionMenuTarget;
  copied: boolean;
  forkLoading: boolean;
  forkDisabled: boolean;
  undoLoading: boolean;
  undoDisabled: boolean;
  onClose: () => void;
  onCopy: () => void;
  onSelectText: () => void;
  onFork: () => void;
  onUndo: () => void;
  /** A message not sent, or still waiting to be: put it back in the message box. */
  onEditUnsent?: () => void;
  /** A message not sent, or still waiting to be: remove it from the chat. */
  onDiscardUnsent?: () => void;
}

export function MessageActionsMenu({
  position,
  fromTouch = false,
  target,
  copied,
  forkLoading,
  forkDisabled,
  undoLoading,
  undoDisabled,
  onClose,
  onCopy,
  onSelectText,
  onFork,
  onUndo,
  onEditUnsent,
  onDiscardUnsent,
}: MessageActionsMenuProps) {
  const unsent = Boolean(target.message.unsent || target.message.delivery?.queued);
  const timestamp = formatMessageTimestamp(target.message.timestamp);
  const forkBoundaryEventId = target.message.role === "assistant"
    ? target.message.forkBoundaryEventId
    : undefined;

  return (
    <ContextMenu
      position={position}
      onClose={onClose}
      {...(fromTouch ? { placement: "above" as const, anchorGap: TOUCH_ANCHOR_GAP } : {})}
    >
      <div className="flex min-w-[230px] items-start gap-2 px-3 py-2 text-xs text-text-muted">
        <Clock size={14} className="mt-0.5 shrink-0" />
        <div className="min-w-0">
          <div className="font-medium text-text-secondary">Timestamp</div>
          <div className="truncate text-text-primary">{timestamp.primary}</div>
          {timestamp.detail && (
            <div className="text-text-muted">{timestamp.detail}</div>
          )}
        </div>
      </div>
      <CtxDivider />
      <CtxItem
        icon={copied ? <Check size={14} /> : <Copy size={14} />}
        label={copied ? "Copied" : "Copy message"}
        onClick={onCopy}
        title="Copy the message text"
      />
      {hasSelectableText(target.message) && (
        <CtxItem
          icon={<TextSelect size={14} />}
          label="Select text"
          onClick={onSelectText}
          title="Enable native text selection for this message"
        />
      )}
      {forkBoundaryEventId && (
        <CtxItem
          icon={forkLoading ? <Loader2 size={14} className="animate-spin" /> : <GitFork size={14} />}
          label={forkLoading ? "Forking..." : "Fork from here"}
          onClick={onFork}
          disabled={forkDisabled || forkLoading}
          title={forkDisabled ? "Wait until this session is idle" : "Fork a new session through this response"}
        />
      )}
      {unsent && onEditUnsent && (
        <CtxItem
          icon={<Pencil size={14} />}
          label="Edit"
          onClick={onEditUnsent}
          title="Put it back in the message box"
        />
      )}
      {unsent && onDiscardUnsent && (
        <>
          <CtxDivider />
          <CtxItem
            icon={<X size={14} />}
            label="Discard"
            onClick={onDiscardUnsent}
            tone="danger"
            title="Remove this message from the chat"
          />
        </>
      )}
      {target.message.undoEventId && (
        <>
          <CtxDivider />
          <CtxItem
            icon={undoLoading ? <Loader2 size={14} className="animate-spin" /> : <Undo2 size={14} />}
            label={undoLoading ? "Undoing..." : "Undo turn from here"}
            onClick={onUndo}
            disabled={undoDisabled || undoLoading}
            tone="danger"
            title={undoDisabled
              ? "Wait until this session is idle"
              : "Remove this turn and every later turn from chat history"}
          />
        </>
      )}
    </ContextMenu>
  );
}
