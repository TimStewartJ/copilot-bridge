// Helm: open conversations side by side (auto grid on a desktop, overview and swipe on a phone).
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type TouchEvent } from "react";
import { flushSync } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  AlarmClock,
  Archive,
  ArchiveRestore,
  Brain,
  ChevronDown,
  ClipboardList,
  History,
  Layers,
  LayoutGrid,
  Loader2,
  MoreHorizontal,
  Newspaper,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Settings2,
  ShipWheel,
  Timer,
  TimerOff,
  Trash2,
  X,
} from "lucide-react";
import type { Attachment } from "../api";
import { createTaskSession, isSessionActive, sendChatMessage, setSessionContext } from "../api";
import { getSessionPath } from "../lib/session-path";
import ChatView from "../components/ChatView";
import ContextLensControl, { refreshContextQueries } from "../components/ContextLensControl";
import { useSessionResetJobs } from "../hooks/useSessionResetJobs";
import ContextTaskPicker from "../components/ContextTaskPicker";
import SessionModelDialog from "../components/SessionModelDialog";
import SessionModelSummary from "../components/SessionModelSummary";
import TriggerSheet from "../components/TriggerSheet";
import { findTaskForSession } from "../lib/task-session-links";
import { useSessionTriggersQuery } from "../hooks/queries/useTriggers";
import { pluralize } from "../lib/trigger-presentation";
import { sendMaterializedFirstPrompt } from "../first-send-session-cleanup";
import { useModelsQuery } from "../hooks/queries/useModels";
import { useSessionModelQuery } from "../hooks/queries/useSessionModel";
import { isActiveVoiceBackgroundJob, type UseBackgroundVoiceJobsResult, type VoiceBackgroundJob } from "../hooks/useBackgroundVoiceJobs";
import { HELM_DRAFT_COMPOSER_KEY } from "../lib/composer-key";
import type { VoiceCaptureSubmission } from "../lib/voice-submit-mode";
import { timeAgo } from "../time";
import type { Draft } from "../useDrafts";
import { useIsMobile } from "../useIsMobile";
import { useToast } from "../useToast";
import { DEFAULT_SEND_MODE } from "../../shared/send-mode.js";
import {
  archiveHelmConversation,
  createHelmConversation,
  deleteHelmConversation,
  helmStateQueryKey,
  markReturnedHelmOpened,
  putHelmHidden,
  resumeHelmConversation,
  upsertOpen,
  useHelmStateQuery,
  type HelmConversation,
  type HelmPanePreview,
  type HelmState,
} from "./helm-api";
import { helmColors, helmGridClass, helmPaneStatus, helmTileGridClass, splitHelmGrid, type HelmPaneStatus } from "./helm-layout";
import { clearHelmScreen, composerLeaveWarning, updateHelmScreen } from "./helm-screen";
import { paneSource, paneTitle, useHelmPanes, type HelmPane } from "./helm-panes";
import { HelmGrip, HelmReorder, useHelmGrip } from "./HelmReorder";
import { useHelmOrder } from "./helm-order";
import { usePinnedChatHeaders, type PinnedChatActions } from "./PinnedChatHeaders";
import { PaneFrame } from "./PaneFrame";
import { usePreviewSpring } from "./preview-spring";
import { helmPinLabel, refreshHelmPins, useHelmPins } from "./helm-pins";
import { formatReturn, useHelmHidden } from "./helm-hidden";
import { HiddenButton, HiddenList, HideButton, HideMenu } from "./HelmHidden";
import type { ContextMenuPosition } from "../components/ContextMenu";
import { HelmBriefToggle, useHelmBriefCollapsed } from "./HelmPage";
import { AttachedHelmCard } from "./AskHelm";
import { DS, cx } from "../design/tokens";
import { Button, IconButton, IdentitySwatch, StatusIcon } from "../design/primitives";
import Sheet from "../design/Sheet";


const SUGGESTIONS = [
  "What needs me right now?",
  "What's running, and how is it going?",
];

type CreateAndSend = NonNullable<ComponentProps<typeof ChatView>["onCreateAndSend"]>;

export interface HelmViewProps extends PinnedChatActions {
  onPendingTaskPin: (sessionId: string | null) => void;
  exitingIds: ReadonlySet<string>;
  externallyInUse: ReadonlySet<string>;
  onMessageSent: () => void;
  getDraft: (composerKey: string) => Draft | null;
  setDraft: (composerKey: string, text: string, attachments?: Attachment[]) => void;
  clearDraft: (composerKey: string) => void;
  readDraft: (composerKey: string) => Draft | null;
  releaseDraft: (composerKey: string, sent: Draft | null) => void;
  restoreDraft: (composerKey: string, restored: Draft) => void;
  getVoiceJob: (composerKey: string) => VoiceBackgroundJob | null;
  startBackgroundVoiceJob: UseBackgroundVoiceJobsResult["startBackgroundVoiceJob"];
  retryVoiceJobUpload: (composerKey: string) => void;
  reviewVoiceJob: (composerKey: string) => void;
  clearVoiceJobError: (composerKey: string) => void;
  discardVoiceRecording: (composerKey: string) => void;
  sessionReloadSignals: Record<string, number>;
  sessionBusySignals: Record<string, number>;
  sessionHistorySignals: Record<string, number>;
  onSessionHistoryChanged?: (sessionId: string) => void;
  /** How far the shown conversation has rendered, so seeing it marks Helm's reply read. */
  onRenderedReadThrough?: (sessionId: string, readThroughActivityAt: string) => void;
  /** Helm replied in this conversation since the user last read it. */
  isReplyUnread?: (conversation: HelmPane) => boolean;
}

function conversationLabel(conversation: Pick<HelmConversation, "title">): string {
  return conversation.title?.trim() || "Untitled conversation";
}

function paneDetail(pane: HelmPane): string {
  const detail = pane.kind === "helm" ? (pane.turnCount ? describeConversation(pane) : "")
    : [paneSource(pane), timeAgo(pane.lastActiveAt)].filter(Boolean).join(" · ");
  return [pane.triggerActive && STATUS_TEXT.watching, detail].filter(Boolean).join(" · ");
}

function describeConversation(conversation: HelmConversation): string {
  return [
    `${conversation.turnCount} turn${conversation.turnCount === 1 ? "" : "s"}`,
    timeAgo(conversation.lastActiveAt),
  ].filter(Boolean).join(" · ");
}

const HEADER_BUTTON = cx(DS.button.base, DS.button.size.sm, DS.button.variant.ghost, "min-w-9 gap-1.5 disabled:opacity-50");

function HistoryPanel({
  state,
  pins,
  busyId,
  onResume,
  onDelete,
  onClose,
}: {
  state: HelmState;
  pins: ReturnType<typeof useHelmPins>;
  busyId: string | null;
  onResume(conversation: HelmConversation): void;
  onDelete(conversation: HelmConversation): void;
  onClose(): void;
}) {
  const [pinError, setPinError] = useState<string | null>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-[65]" onClick={onClose}>
      <div
        role="dialog"
        aria-label="Helm chat history"
        onClick={(event) => event.stopPropagation()}
        className={cx(DS.surface.floating, "absolute inset-x-2 top-14 mx-auto flex max-h-[70dvh] max-w-md flex-col overflow-hidden md:inset-x-auto md:right-4")}
        style={{ marginTop: "env(safe-area-inset-top)" }}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border px-3 py-2">
          <div className="text-xs font-semibold text-text-primary">Helm chat history</div>
          <button type="button" onClick={onClose} aria-label="Close history" className={cx(DS.button.base, DS.button.icon.sm, DS.button.variant.ghost)}>
            <X size={14} />
          </button>
        </div>
        {(pinError || pins.error) && <div role="alert" className="px-3 py-2 text-xs text-error">{pinError ?? pins.error}</div>}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
          {state.recent.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-text-muted">No archived Helm chats.</div>
          ) : state.recent.map((conversation) => (
            <div key={conversation.sessionId} className="group flex items-center gap-1 rounded-lg hover:bg-bg-hover">
              <button
                type="button"
                title="Unarchive chat"
                aria-label={`Unarchive ${conversationLabel(conversation)}`}
                onClick={() => onResume(conversation)}
                disabled={busyId !== null}
                className={cx(DS.row.stacked, "min-w-0 flex-1 disabled:opacity-60")}
              >
                <span className="flex items-center gap-1.5">
                  <span className="truncate text-sm text-text-primary">{conversationLabel(conversation)}</span>
                </span>
                <span className="mt-0.5 block truncate text-[11px] text-text-faint">{describeConversation(conversation)}</span>
              </button>
              {busyId === conversation.sessionId ? (
                <Loader2 size={14} className="mx-2 shrink-0 animate-spin text-text-muted" />
              ) : (
                <>
                  <PinToggle subject={`${conversationLabel(conversation)} (${conversation.sessionId.slice(0, 8)})`} pinned={pins.ids.has(conversation.sessionId)} disabled={pins.disabled} onClick={async () => {
                    setPinError(null);
                    try {
                      await pins.setPin(conversation.sessionId, !pins.ids.has(conversation.sessionId));
                    } catch (error) {
                      setPinError(error instanceof Error ? error.message : String(error));
                    }
                  }} />
                  <button
                    type="button"
                    onClick={() => onDelete(conversation)}
                    aria-label={`Delete ${conversationLabel(conversation)}`}
                    title="Delete now"
                    className={cx(DS.button.base, DS.button.icon.sm, DS.button.variant.ghost, "mr-1 text-text-faint hover:bg-error/10 hover:text-error")}
                  >
                    <Trash2 size={13} />
                  </button>
                </>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function HelmWelcome({
  hiddenCount,
  onHiddenChats,
  resumable,
  resuming,
  disabled,
  pendingSuggestion,
  onResume,
  onSuggestion,
  onChooseTask,
}: {
  hiddenCount: number;
  onHiddenChats(): void;
  onChooseTask?: () => void;
  resumable: HelmConversation | null;
  resuming: boolean;
  disabled: boolean;
  pendingSuggestion: string | null;
  onResume(conversation: HelmConversation): void;
  onSuggestion(prompt: string): void;
}) {
  return (
    <div className="flex min-h-0 flex-1 justify-center overflow-y-auto px-4 py-8 @max-[24rem]/chat:p-3">
      <div className="my-auto w-full max-w-xl">
        <div className="flex flex-wrap items-center gap-2 text-text-primary">
          <ShipWheel size={22} aria-hidden="true" className="text-accent" />
          <h1 className="text-xl font-semibold tracking-tight">Helm</h1>
          <Link to="/helm/memory" className={cx(DS.text.meta, DS.focus, "ml-auto rounded hover:text-text-primary")}>What Helm knows</Link>
        </div>
        {resumable && (
          <button
            type="button"
            onClick={() => onResume(resumable)}
            disabled={resuming || disabled}
            className={cx(DS.row.base, DS.row.interactive, DS.choice.selected, DS.row.selected, "mt-5 w-full gap-3 border text-left disabled:opacity-60", DS.row.touch)}
          >
            {resuming ? <Loader2 size={16} className="shrink-0 animate-spin text-accent" /> : <RotateCcw size={16} aria-hidden="true" className="shrink-0 text-accent" />}
            <span className="min-w-0 flex-1">
              <span className={cx(DS.text.sectionLabel, "block font-medium text-accent")}>Pick up where you left off</span>
              <span className="mt-0.5 block truncate text-sm font-medium text-text-primary">{conversationLabel(resumable)}</span>
              <span className="block truncate text-[11px] text-text-muted">{describeConversation(resumable)}</span>
            </span>
          </button>
        )}
        <div className="mt-5 grid grid-cols-1 gap-2 @[28rem]/chat:grid-cols-2">
          {onChooseTask && (
            <button type="button" className={cx(DS.row.stacked, DS.surface.inset, "col-span-full disabled:opacity-50")}
              aria-haspopup="dialog" disabled={disabled} onClick={onChooseTask}>
              <span className="flex items-center gap-2">
                <ClipboardList size={15} aria-hidden="true" />
                Start in a task
                <ChevronDown size={14} className="ml-auto text-text-faint" aria-hidden="true" />
              </span>
            </button>
          )}
          {hiddenCount > 0 && (
            <button type="button" className={cx(DS.row.stacked, DS.surface.inset, "col-span-full")} aria-haspopup="dialog" onClick={onHiddenChats}>
              <span className="flex items-center gap-2">
                <AlarmClock size={15} aria-hidden="true" />
                Hidden chats
                <span className={cx(DS.text.meta, "ml-auto")}>{hiddenCount}</span>
              </span>
            </button>
          )}
          {SUGGESTIONS.map((prompt) => {
            const sending = pendingSuggestion === prompt;
            return (
              <button
                key={prompt}
                type="button"
                onClick={() => onSuggestion(prompt)}
                disabled={disabled}
                aria-busy={sending || undefined}
                className={cx(DS.row.stacked, sending ? cx("border", DS.choice.selected) : cx(DS.surface.inset, "disabled:opacity-50"))}
              >
                {prompt}
                {sending && <span aria-hidden="true" className={cx(DS.text.sectionLabel, "mt-1 flex items-center gap-1.5")}>
                  <StatusIcon kind="working" decorative />Sending to Helm…
                </span>}
              </button>
            );
          })}
        </div>
        <span role="status" className="sr-only">{pendingSuggestion && `Sending to Helm: ${pendingSuggestion}`}</span>
      </div>
    </div>
  );
}

const STATUS_TEXT: Record<Exclude<HelmPaneStatus, "idle">, string> = {
  waiting: "Needs you",
  working: "Working",
  watching: "Active trigger",
  stalled: "Stalled",
  unread: "New reply",
  returned: "Back",
};

/** A pane's state in a glyph and a word; idle draws nothing. */
function HelmStatus({ status, wordless = false, compact = false }: { status: HelmPaneStatus; wordless?: boolean; compact?: boolean }) {
  if (status === "idle") return null;
  return (
    <span title={STATUS_TEXT[status]} className={cx("inline-flex shrink-0 items-center gap-1", status === "waiting" ? DS.text.attention : "text-xs text-text-secondary")}>
      {status === "returned" ? <AlarmClock size={13} aria-label={wordless ? STATUS_TEXT.returned : undefined} aria-hidden={!wordless} />
        : <StatusIcon kind={status === "waiting" ? "needs-input" : status === "stalled" ? "warning" : status === "watching" ? "on" : status}
          label={STATUS_TEXT[status]} decorative={!wordless} />}
      {!wordless && <span className={status === "returned" ? undefined : compact ? "@max-[26rem]/helm-pane:sr-only" : "@max-[19rem]/helm-pane:sr-only"}>{STATUS_TEXT[status]}</span>}
    </span>
  );
}

interface HelmChatPaneProps {
  wiring: HelmViewProps;
  onEditModel?: () => void;
  conversation: Exclude<HelmPane, { kind: "missing" }> | null;
  warmOnOpen: boolean;
  focused: boolean;
  focusRequest: number;
  emptyState?: ReactNode;
  onCreateAndSend?: CreateAndSend;
  onSubmitVoiceCapture?: ComponentProps<typeof ChatView>["onSubmitVoiceCapture"];
  onMessageSent: () => void;
  newWorkDisabled?: boolean;
  newWorkDisabledHint?: string;
  statusLine?: { target: HTMLElement | null; onProblemChange(problem: boolean): void; onAction(): void };
  /** Narrow grid panes leave out the model, context and cost line; zoom shows it. */
  hideStatusLine?: boolean;
}

/** One Helm conversation's chat, or the fresh composer that starts one. */
function HelmChatPane({
  wiring,
  onEditModel,
  conversation,
  warmOnOpen,
  focused,
  focusRequest,
  emptyState,
  onCreateAndSend,
  onSubmitVoiceCapture,
  onMessageSent,
  newWorkDisabled,
  newWorkDisabledHint,
  statusLine,
  hideStatusLine = false,
}: HelmChatPaneProps) {
  const sessionId = conversation?.sessionId ?? null;
  const helm = conversation?.kind === "helm" ? conversation : null;
  const chat = conversation?.kind === "chat" ? conversation.session : null;
  const card = helm?.card;
  const fresh = helm?.turnCount === 0;
  const composerKey = sessionId ?? HELM_DRAFT_COMPOSER_KEY;
  const modelsQuery = useModelsQuery({ enabled: Boolean(sessionId) });
  const sessionModelQuery = useSessionModelQuery(sessionId);
  const { setDraft, clearDraft } = wiring;
  const handleDraftChange = useCallback((text: string, attachments?: Attachment[]) => {
    setDraft(composerKey, text, attachments);
  }, [composerKey, setDraft]);
  const handleDraftClear = useCallback(() => clearDraft(composerKey), [clearDraft, composerKey]);

  return (
    <ChatView
      // No `key`: a remount at the draft → conversation handoff would drop a first message.
      composerKey={composerKey}
      sessionId={sessionId}
      warmOnOpen={warmOnOpen}
      externallyInUse={!!chat && wiring.externallyInUse.has(chat.sessionId)}
      backgroundAgents={chat?.backgroundAgents}
      hasPlan={chat?.hasPlan}
      sessionModelSummary={sessionId ? (
        <SessionModelSummary
          modelOnly
          onEdit={onEditModel}
          editDisabledReason={helm?.busy ? "This session is busy" : undefined}
          state={sessionModelQuery.data}
          models={modelsQuery.data}
          loading={sessionModelQuery.isLoading || sessionModelQuery.isFetching}
          error={sessionModelQuery.error instanceof Error ? sessionModelQuery.error.message : undefined}
          onRetry={() => sessionModelQuery.refetch()}
        />
      ) : undefined}
      onMessageSent={onMessageSent}
      onRenderedReadThrough={wiring.onRenderedReadThrough}
      draft={wiring.getDraft(composerKey)}
      onDraftChange={handleDraftChange}
      onDraftClear={handleDraftClear}
      onCreateAndSend={sessionId ? undefined : onCreateAndSend}
      emptyState={card ? (fresh ? <AttachedHelmCard card={card} fresh /> : <div className="flex-1" />) : emptyState}
      defaultSendMode={DEFAULT_SEND_MODE}
      voiceJob={wiring.getVoiceJob(composerKey)}
      onSubmitVoiceCapture={onSubmitVoiceCapture ?? wiring.startBackgroundVoiceJob}
      onReviewVoiceJob={wiring.reviewVoiceJob}
      onClearVoiceJobError={wiring.clearVoiceJobError}
      onDiscardVoiceRecording={wiring.discardVoiceRecording}
      onRetryVoiceJobUpload={wiring.retryVoiceJobUpload}
      reloadToken={sessionId ? wiring.sessionReloadSignals[sessionId] ?? 0 : 0}
      busySignal={sessionId ? wiring.sessionBusySignals[sessionId] ?? 0 : 0}
      historySignal={sessionId ? wiring.sessionHistorySignals[sessionId] ?? 0 : 0}
      newWorkDisabled={newWorkDisabled}
      newWorkDisabledHint={newWorkDisabledHint}
      // One recorder at a time: only the pane being worked in offers the microphone.
      hideVoiceInput={!focused}
      composerPlaceholder={chat?.archived ? "Send to restore this chat…" : chat ? undefined : "Ask Helm…"}
      composerFocusRequest={focusRequest}
      autoFocusComposer={false}
      followTail
      urlOwner={focused}
      statusLineTarget={hideStatusLine ? null : statusLine?.target}
      onStatusLineProblemChange={statusLine?.onProblemChange}
      onStatusLineAction={statusLine?.onAction}
    />
  );
}

function PinToggle({ pinned, subject, disabled, onClick }: { pinned: boolean; subject?: string; disabled: boolean; onClick(): void }) {
  const action = helmPinLabel(pinned);
  return <IconButton label={subject ? `${action}: ${subject}` : action} aria-pressed={pinned} disabled={disabled} onClick={onClick}>
    <Pin size={14} aria-hidden="true" fill={pinned ? "currentColor" : "none"} />
  </IconButton>;
}

function HelmMonitoring({ conversation, expanded, onOpen }: {
  conversation: Extract<HelmPane, { kind: "helm" }>;
  expanded: boolean;
  onOpen(button: HTMLButtonElement): void;
}) {
  const { data, error } = useSessionTriggersQuery(conversation.sessionId);
  const triggers = data?.triggers ?? [];
  if (!error && !triggers.length && !data?.recentDeliveries?.some(item => item.status === "cancelled")) return null;
  const active = triggers.filter(({ status }) => status === "active" || status === "running").length;
  const paused = triggers.filter(({ status }) => status === "paused").length;
  const summary = error ? "Triggers unavailable" : `${pluralize(active, "active trigger")}${paused ? `, ${paused} paused` : ""}`;
  const label = `Monitoring: ${summary} for ${paneTitle(conversation)}`;
  return (
    <Button variant="ghost" size="sm" className="min-w-10 tabular-nums" title={label} aria-label={label}
      aria-haspopup="dialog" aria-expanded={expanded} onClick={(event) => onOpen(event.currentTarget)}>
      {error ? <StatusIcon kind="warning" decorative /> : <>
        {active ? <Timer size={15} aria-hidden="true" /> : paused ? <StatusIcon kind="paused" decorative /> : <TimerOff size={15} aria-hidden="true" />}
        {active}
      </>}
    </Button>
  );
}

type PaneSheet =
  | { kind: "card" | "model"; sessionId: string }
  | { kind: "triggers"; sessionId: string; button: HTMLButtonElement };

function HelmPaneHeader({
  renderTitle,
  conversation,
  paneActions,
  number,
  color,
  status,
  zoomed,
  focused,
  pinned,
  pinDisabled,
  hideAction,
  archiveAction,
  onPin,
  onClose,
}: {
  conversation: HelmPane;
  paneActions: ReactNode;
  number: number;
  color: string | undefined;
  status: HelmPaneStatus;
  zoomed: boolean;
  focused: boolean;
  pinned: boolean;
  pinDisabled: boolean;
  renderTitle: ReturnType<typeof usePinnedChatHeaders>["title"];
  hideAction: ReactNode;
  archiveAction: ReactNode;
  onPin(): void;
  onClose(): void;
}) {
  const title = paneTitle(conversation);
  const compact = conversation.kind === "helm" && !!conversation.card;
  const { grip, onMousePress } = useHelmGrip(conversation, "-ml-2 -mr-1", zoomed);
  return (
    <div
      data-helm-bar={!zoomed || undefined}
      onPointerDown={event => {
        if (!zoomed && !(event.target as Element).closest("button:not([data-chat-header])")) onMousePress(event);
      }}
      className={cx(
        "flex min-h-9 shrink-0 items-center gap-2 border-b border-border pl-3 pr-1 @max-[19rem]/helm-pane:pl-2",
        compact ? "@max-[26rem]/helm-pane:gap-0.5 @max-[16rem]/helm-pane:flex-wrap" : "@max-[19rem]/helm-pane:gap-1",
        focused ? DS.surface.selected : "bg-bg-secondary",
        !zoomed && "select-none cursor-grab active:cursor-grabbing",
      )}
    >
      {grip}
      {renderTitle(conversation, <>
        <IdentitySwatch color={color} size="md" />
        <span className={cx("min-w-0 truncate text-text-primary", zoomed ? "text-sm" : "flex-1 text-[13px]", status === "unread" ? "font-semibold" : "font-medium")}>
          {conversation.kind === "chat" && conversation.session.archived && <span className={DS.text.meta}>Archived · </span>}
          {title}
        </span>
        {(conversation.kind !== "helm" || status !== "watching") && <HelmStatus status={status} compact={compact} />}
      </>, zoomed, `${title} · ${paneSource(conversation)}${number && number <= 9 ? ` (Alt+${number})` : ""}`)}
      {paneActions}
      <PinToggle pinned={pinned} disabled={pinDisabled} onClick={onPin} />
      {hideAction}
      {archiveAction}
      {zoomed && <IconButton label="Close preview" onClick={onClose}><X size={16} /></IconButton>}
    </div>
  );
}

function resolvePanePreview(pane: HelmPane): HelmPanePreview | null {
  if (pane.kind === "missing") return null;
  if (pane.preview) return pane.preview;
  if (pane.kind === "helm") {
    return {
      text: pane.turnCount > 0 ? describeConversation(pane) : pane.card?.section ?? "Ask Helm anything.",
      tone: "muted",
    };
  }
  if (pane.waiting) return { text: "Needs your answer", tone: "attention" };
  if (pane.stalled) return { text: "Stalled", tone: "muted" };
  if (pane.replying) return { text: "Working…", tone: "muted" };
  return null;
}

function previewToneClass(tone: HelmPanePreview["tone"], surface: "tile" | "overflow"): string {
  switch (tone) {
    case "attention": return DS.text.attention;
    case "error": return cx("text-[13px] leading-snug", DS.tone.danger);
    case "muted": return DS.text.meta;
    default: return surface === "tile" ? DS.text.prose : DS.text.rowLabel;
  }
}

function PanePreview({ pane, surface }: { pane: HelmPane; surface: "tile" | "overflow" }) {
  const preview = resolvePanePreview(pane);
  if (!preview) return null;
  return (
    <span className={cx(
      previewToneClass(preview.tone, surface),
      surface === "tile" ? "line-clamp-3 break-words" : "ml-4 mt-1 block line-clamp-2 break-words",
    )}>
      {preview.text}
    </span>
  );
}

/** A Helm on the phone's overview: what it is doing and the start of its latest reply. */
function HelmTile({
  conversation,
  pinned,
  color,
  status,
  onOpen,
}: {
  conversation: HelmPane;
  pinned: boolean;
  color: string | undefined;
  status: HelmPaneStatus;
  onOpen(): void;
}) {
  const title = paneTitle(conversation);
  const context = conversation.kind === "chat" ? paneSource(conversation) : null;
  return (
    <div data-helm-slot={conversation.sessionId} className="relative min-h-0 min-w-0 rounded-xl">
      <button
        type="button"
        onClick={onOpen}
        data-chat-header={conversation.sessionId}
        className={cx(DS.surface.group, DS.focus, "flex h-full w-full min-h-0 flex-col gap-1 overflow-hidden rounded-xl p-3 text-left transition-colors hover:bg-surface-selected")}
      >
        <span className="flex min-w-0 items-center gap-2">
          <IdentitySwatch color={color} size="md" />
          <span className={cx("min-w-0 flex-1 truncate text-sm text-text-primary", status === "unread" ? "font-semibold" : "font-medium")}>{title}</span>
          {pinned && <Pin size={13} fill="currentColor" aria-label="Pinned" className="shrink-0 text-text-secondary" />}
        </span>
        {context && <span className={cx(DS.text.meta, "block truncate")}>{context}</span>}
        <PanePreview pane={conversation} surface="tile" />
        <span className="mt-auto flex min-h-5 pr-8 items-center gap-2">
          <HelmStatus status={status} />
          <span className={cx(DS.text.meta, "ml-auto")}>{timeAgo(conversation.lastActiveAt)}</span>
        </span>
      </button>
      <HelmGrip pane={conversation} className="absolute bottom-0.5 right-0.5" />
    </div>
  );
}

const NO_PANES: HelmPane[] = [];
const SWIPE_MIN_PX = 70;
const HIDDEN_TOAST = "helm-hidden";

/** A pane's own page parameters (message links, overlays); a newly chosen pane drops them. */
const PANE_PARAMS = ["message", "history", "search", "searchAfter", "searchBefore", "matchOffset", "from", "attachments", "sheet", "doc"];

export default function HelmView(props: HelmViewProps) {
  const { onMessageSent, readDraft, releaseDraft, restoreDraft, clearDraft, startBackgroundVoiceJob, isReplyUnread } = props;
  const queryClient = useQueryClient();
  const helmQuery = useHelmStateQuery();
  const phone = useIsMobile();
  const briefCollapsed = useHelmBriefCollapsed();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [taskStarter, setTaskStarter] = useState<string | null>(null);
  const [pendingSuggestion, setPendingSuggestion] = useState<string | null>(null);
  const suggestionInFlight = useRef(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const creatingRef = useRef<Promise<HelmConversation> | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  // While the phone menu is open, the chat's status line is drawn inside it.
  const [statusLineTarget, setStatusLineTarget] = useState<HTMLElement | null>(null);
  const [statusLineProblem, setStatusLineProblem] = useState(false);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [zoomedId, setZoomedId] = useState<string | null>(null);
  const [focusRequests, setFocusRequests] = useState<Record<string, number>>({});
  // The conversation the fresh composer started keeps that composer's chat instance.
  const [draftOwnerId, setDraftOwnerId] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ sessionId: string; at: number } | null>(null);

  const state = helmQuery.data;
  const pinState = useHelmPins();
  const pins = pinState.ids;
  const canReturnRef = useRef<() => boolean>(() => true);
  const { hidden, returned } = useHelmHidden(() => canReturnRef.current());
  const loadedPanes = useHelmPanes(state, pins, props.sessions, props.tasks);
  // Half the chats, or all of them before their order, would open the wrong ones and then jump.
  const settled = (!!state || helmQuery.isError) && (pinState.ready || !!pinState.error);
  const allPanes = settled ? loadedPanes : NO_PANES;
  // Hidden chats stay in the full list, so links and the hidden list can still open them.
  const panes = useMemo(() => returned.size
    ? allPanes.map(pane => returned.has(pane.sessionId) ? { ...pane, returned: true } : pane) : allPanes, [allPanes, returned]);
  const visible = useMemo(() => hidden.size ? panes.filter(pane => !hidden.has(pane.sessionId)) : panes, [panes, hidden]);
  const hiddenPanes = [...hidden.keys()].flatMap(id => panes.find(pane => pane.sessionId === id) ?? []);
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const [hiding, setHiding] = useState<{ sessionId: string; position?: ContextMenuPosition } | null>(null);
  if (hiddenOpen && !hiddenPanes.length) setHiddenOpen(false);
  if (hiding && !panes.some(pane => pane.sessionId === hiding.sessionId)) setHiding(null);
  // Otherwise the fresh composer would keep sending to the chat that was hidden.
  if (draftOwnerId && hidden.has(draftOwnerId)) setDraftOwnerId(null);
  const unread = useCallback((conversation: HelmPane) => isReplyUnread?.(conversation) ?? false, [isReplyUnread]);
  const colors = useMemo(() => helmColors(panes), [panes]);
  const byId = useMemo(() => new Map(panes.map(pane => [pane.sessionId, pane])), [panes]);
  const mostRecentId = useMemo(() => [...visible]
    .sort((a, b) => (Date.parse(b.lastActiveAt) || 0) - (Date.parse(a.lastActiveAt) || 0))[0]?.sessionId ?? null, [visible]);
  const preferredId = focusedId && byId.has(focusedId) && !hidden.has(focusedId) ? focusedId : mostRecentId;
  const reportError = useCallback((error: unknown) => setActionError(error instanceof Error ? error.message : String(error)), []);
  const { order, swap: swapOrder, reset: resetOrder } = useHelmOrder(reportError);
  const mountedPanes = useRef(new Map<string, HTMLElement>());
  // A new chat or another device's swap must not unmount an unsent image or a recording.
  const unsent = [...mountedPanes.current].flatMap(([id, pane]) => composerLeaveWarning(pane) ? id : []).join();
  const [, recheckUnsent] = useState(0);
  useEffect(() => {
    if (!unsent) return;
    // Sending or removing the draft need not render this view, and its pane should then give way.
    const timer = setInterval(() => recheckUnsent((count) => count + 1), 2_000);
    return () => clearInterval(timer);
  }, [unsent]);
  const { grid, overflow, automaticTarget } = useMemo(() => splitHelmGrid(visible, {
    focusedId: preferredId, pins, isUnread: unread, order, keep: new Set(unsent.split(",")), phone,
  }), [visible, preferredId, pins, unread, order, unsent, phone]);
  const open = useMemo(() => [...grid, ...overflow], [grid, overflow]);
  const numbers = useMemo(() => new Map(open.map((pane, index) => [pane.sessionId, index + 1])), [open]);
  const activeId = grid.some(pane => pane.sessionId === preferredId) ? preferredId : grid[0]?.sessionId ?? null;
  const phoneParam = searchParams.get("c");
  // Never offer another chat's composer, or a fresh one, while the chats might still be loading.
  const waiting = !settled || (!!phoneParam && !byId.has(phoneParam) && (!pinState.ready || !state));
  const linkedPane = phoneParam && byId.has(phoneParam) ? phoneParam : null;
  // A chat coming back would swap a lone phone chat for the overview; this keeps it open.
  const [stayId, setStayId] = useState<string | null>(null);
  if (stayId && (phoneParam || !byId.has(stayId))) setStayId(null);
  const phoneChatId = phone ? linkedPane ?? stayId : null;

  const setHelmState = useCallback((update: (previous: HelmState) => HelmState) => {
    queryClient.setQueryData<HelmState>(helmStateQueryKey, (previous) => (previous ? update(previous) : previous));
  }, [queryClient]);
  const refreshHelm = useCallback(() => queryClient.invalidateQueries({ queryKey: helmStateQueryKey }), [queryClient]);

  // Bumped after the commit that mounts the target, whose composer ignores a value it mounted with.
  const [pendingFocus, setPendingFocus] = useState<{ id: string } | null>(null);
  useEffect(() => {
    if (!pendingFocus) return;
    setFocusRequests((previous) => ({ ...previous, [pendingFocus.id]: (previous[pendingFocus.id] ?? 0) + 1 }));
  }, [pendingFocus]);

  const focusedRef = useRef(focusedId);
  focusedRef.current = focusedId;
  const searchRef = useRef(location.search);
  searchRef.current = location.search;
  const selectPane = useCallback((sessionId: string) => {
    const previous = focusedRef.current;
    if (previous === sessionId) return;
    const next = new URLSearchParams(searchRef.current);
    if (previous && PANE_PARAMS.some((name) => next.has(name))) {
      for (const name of PANE_PARAMS) next.delete(name);
      navigate({ pathname: location.pathname, search: next.size ? `?${next}` : "" }, { replace: true });
    }
    focusedRef.current = sessionId;
    setFocusedId(sessionId);
  }, [location.pathname, navigate]);

  const { showToast, dismissToast } = useToast();
  const canDemote = useCallback((id: string) => {
    const draft = mountedPanes.current.get(id)?.querySelector<HTMLElement>("[data-draft-in-flight]");
    if (!draft) return true;
    showToast({ tone: "info", title: draft.dataset.draftInFlight === "image"
      ? "Unsent image in this pane. Drag to another pane."
      : "Finish attaching or recording, or drag to another pane." });
    return false;
  }, [showToast]);
  const focusChat = useCallback((sessionId: string) => {
    selectPane(sessionId);
    setZoomedId((zoomed) => (zoomed ? sessionId : zoomed));
    setPendingFocus({ id: sessionId });
  }, [selectPane]);
  const swap = useCallback((a: string, b: string, reveal = false) => {
    if (a === b || !byId.has(a) || !byId.has(b) || props.exitingIds.has(a) || props.exitingIds.has(b)) return;
    const aVisible = grid.some(pane => pane.sessionId === a);
    const bVisible = grid.some(pane => pane.sessionId === b);
    if (aVisible !== bVisible) {
      const outgoing = aVisible ? a : b;
      if (!canDemote(outgoing)) return;
      if (reveal || activeId === outgoing) focusChat(aVisible ? b : a);
    }
    void swapOrder(panes.map(pane => pane.sessionId), a, b);
  }, [activeId, byId, props.exitingIds, grid, panes, canDemote, focusChat, swapOrder]);
  const reset = order.length ? () => {
    const standard = splitHelmGrid(visible, { focusedId: activeId, pins, isUnread: unread, phone });
    if (grid.every(pane => standard.grid.includes(pane) || canDemote(pane.sessionId))) void resetOrder();
  } : undefined;
  const saveHidden = useCallback(async (write: Promise<Record<string, string>>) => {
    const next = await write;
    // A read that started before this write must not put the old answer back.
    await queryClient.cancelQueries({ queryKey: helmStateQueryKey });
    setHelmState((previous) => ({ ...previous, hidden: next }));
    void refreshHelm();
  }, [queryClient, refreshHelm, setHelmState]);
  const clearReturned = useCallback((sessionId: string) => {
    const until = returned.get(sessionId);
    if (until) void saveHidden(markReturnedHelmOpened(sessionId, until)).catch(() => undefined);
  }, [returned, saveHidden]);
  const requestFocus = useCallback((sessionId: string) => {
    if (hidden.has(sessionId)) {
      setZoomedId(sessionId);
      return;
    }
    clearReturned(sessionId);
    if (automaticTarget && overflow.some(pane => pane.sessionId === sessionId)) {
      swap(sessionId, automaticTarget.sessionId, true);
    } else focusChat(sessionId);
  }, [automaticTarget, overflow, swap, focusChat, hidden, clearReturned]);

  // A newly opened chat may land in overflow. Reveal it against the updated inventory.
  const [openedId, setOpenedId] = useState<string>();
  const { subscribeCompletion } = useSessionResetJobs();
  useEffect(() => subscribeCompletion((job) => {
    if (job.status !== "succeeded" || job.mode !== "fresh" || !job.sessionId) return;
    const prevId = job.sourceSessionId;
    const nextId = job.sessionId;
    if (draftOwnerId === prevId) setDraftOwnerId(null);
    if (zoomedId === prevId) setZoomedId(nextId);
    props.onTasksChanged();
    void refreshHelm();
    const refreshed = refreshHelmPins();
    if (phoneChatId === prevId) {
      navigate(`/helm?c=${encodeURIComponent(nextId)}`, { replace: true });
      return { navigated: true };
    }
    if (!phone && focusedRef.current === prevId) {
      selectPane(nextId);
      // Until both lists name it, it looks unplaced, and revealing it would move it.
      void refreshed.finally(() => setOpenedId(nextId));
      return { navigated: true };
    }
  }), [
    draftOwnerId,
    navigate,
    phone,
    phoneChatId,
    props,
    refreshHelm,
    refreshHelmPins,
    selectPane,
    subscribeCompletion,
    zoomedId,
  ]);
  useEffect(() => {
    if (!openedId || !byId.has(openedId) || byId.get(openedId)?.kind === "missing") return;
    setOpenedId(undefined);
    requestFocus(openedId);
  }, [openedId, byId, requestFocus]);

  const togglePin = (pane: HelmPane) => {
    setActionError(null);
    setMenuOpen(false);
    return pinState.setPin(pane.sessionId, !pins.has(pane.sessionId)).catch(reportError);
  };

  // Another device can unpin the pane being read here. Its zoom and links must not carry over.
  const previousPins = useRef(pins);
  useEffect(() => {
    if (!settled) return;
    const before = previousPins.current;
    previousPins.current = pins;
    const removed = (id: string | null) => id && before.has(id) && !byId.has(id);
    if (zoomedId && (phone || !byId.has(zoomedId))) setZoomedId(null);
    if (removed(phoneParam) || ((!phone || !phoneParam) && removed(focusedId))) navigate(location.pathname, { replace: true });
  }, [settled, pins, byId, zoomedId, phoneParam, phone, focusedId, navigate, location.pathname]);

  // Keep the chosen pane chosen: a reply elsewhere must not move reading and the microphone.
  useEffect(() => {
    if (activeId && focusedId !== activeId) setFocusedId(activeId);
  }, [focusedId, activeId]);

  // Focus changes can rerender before the router commits the removal of c.
  const consumedPaneLink = useRef<string | null>(null);
  useEffect(() => {
    if (!phoneParam) consumedPaneLink.current = null;
    // Until Helm loads, a hidden chat cannot be told from one with a place in the grid.
    if (phone || !linkedPane || (!state && !helmQuery.isError) || consumedPaneLink.current === location.key) return;
    consumedPaneLink.current = location.key;
    requestFocus(linkedPane);
    const next = new URLSearchParams(searchParams);
    next.delete("c");
    navigate({ pathname: location.pathname, search: next.size ? `?${next}` : "" }, { replace: true });
  }, [state, helmQuery.isError, linkedPane, location.key, location.pathname, navigate, phone, phoneParam, requestFocus, searchParams]);

  /** The fresh composer's conversation, made on demand; concurrent callers share one. */
  const ensureDraftConversation = useCallback(async (): Promise<string> => {
    if (draftOwnerId && !hidden.has(draftOwnerId) && state?.open.some((entry) => entry.sessionId === draftOwnerId)) return draftOwnerId;
    // Omit the model so the server applies New chats, including effort and context.
    creatingRef.current ??= createHelmConversation().finally(() => {
      creatingRef.current = null;
    });
    const conversation = await creatingRef.current;
    setDraftOwnerId(conversation.sessionId);
    setFocusedId(conversation.sessionId);
    setHelmState((previous) => upsertOpen(previous, conversation));
    return conversation.sessionId;
  }, [state?.open, draftOwnerId, hidden, setHelmState]);

  const handleNewHelm = useCallback(async () => {
    setActionError(null);
    if (open.length === 0) {
      setZoomedId(null);
      if (phoneChatId) navigate("/helm", { replace: true });
      setPendingFocus({ id: HELM_DRAFT_COMPOSER_KEY });
      return;
    }
    setCreating(true);
    try {
      const conversation = await createHelmConversation();
      const draft = !state?.open.length && readDraft(HELM_DRAFT_COMPOSER_KEY);
      if (draft) {
        restoreDraft(conversation.sessionId, draft);
        releaseDraft(HELM_DRAFT_COMPOSER_KEY, draft);
      }
      setHelmState((previous) => upsertOpen(previous, conversation));
      setZoomedId(null);
      setOpenedId(conversation.sessionId);
      if (phone) navigate(`/helm?c=${encodeURIComponent(conversation.sessionId)}`);
    } catch (error) {
      reportError(error);
    } finally {
      setCreating(false);
    }
  }, [navigate, open.length, phone, phoneChatId, readDraft, releaseDraft, restoreDraft, setHelmState, state?.open.length]);

  const handleArchive = useCallback(async (conversation: HelmConversation) => {
    setActionError(null);
    setPendingId(conversation.sessionId);
    try {
      queryClient.setQueryData<HelmState>(helmStateQueryKey, await archiveHelmConversation(conversation.sessionId));
      if (zoomedId === conversation.sessionId) setZoomedId(null);
      if (draftOwnerId === conversation.sessionId) setDraftOwnerId(null);
      if (phoneChatId === conversation.sessionId) navigate("/helm", { replace: true });
    } catch (error) {
      reportError(error);
    } finally {
      setPendingId(null);
    }
  }, [draftOwnerId, navigate, phoneChatId, queryClient, zoomedId]);

  const handleResume = useCallback(async (conversation: HelmConversation) => {
    setHistoryOpen(false);
    setActionError(null);
    setPendingId(conversation.sessionId);
    try {
      const resumed = await resumeHelmConversation(conversation.sessionId);
      setHelmState((previous) => upsertOpen(previous, resumed));
      setZoomedId(null);
      setOpenedId(resumed.sessionId);
      if (phone && open.length > 0) navigate(`/helm?c=${encodeURIComponent(resumed.sessionId)}`);
    } catch (error) {
      reportError(error);
    } finally {
      setPendingId(null);
      void refreshHelm();
    }
  }, [navigate, open.length, phone, refreshHelm, setHelmState]);

  const handleDelete = useCallback(async (conversation: HelmConversation) => {
    if (!window.confirm(`Delete "${conversationLabel(conversation)}"? This can't be undone.`)) return;
    setActionError(null);
    setPendingId(conversation.sessionId);
    try {
      await deleteHelmConversation(conversation.sessionId);
      clearDraft(conversation.sessionId);
      await refreshHelm();
    } catch (error) {
      reportError(error);
    } finally {
      setPendingId(null);
    }
  }, [clearDraft, refreshHelm]);

  const handleMessageSent = useCallback(() => {
    onMessageSent();
    void refreshHelm();
  }, [onMessageSent, refreshHelm]);

  const openCountRef = useRef(open.length);
  openCountRef.current = open.length;

  const onCreateAndSend = useCallback<CreateAndSend>(async (prompt, attachments, mode, clientMessageId, onSessionCreated) => {
    const sentDraft = readDraft(HELM_DRAFT_COMPOSER_KEY);
    const newSessionId = await ensureDraftConversation();
    onSessionCreated?.(newSessionId);
    // Release now: waiting for delivery would wipe text typed in a fresh Helm started meanwhile.
    releaseDraft(HELM_DRAFT_COMPOSER_KEY, sentDraft);
    try {
      await sendMaterializedFirstPrompt({ sessionId: newSessionId, prompt, attachments, mode, clientMessageId });
    } catch (error) {
      if (sentDraft) restoreDraft(openCountRef.current > 1 ? newSessionId : HELM_DRAFT_COMPOSER_KEY, sentDraft);
      throw error;
    }
  }, [ensureDraftConversation, readDraft, releaseDraft, restoreDraft]);

  const handleSuggestion = useCallback(async (target: string | null, prompt: string) => {
    if (suggestionInFlight.current) return;
    suggestionInFlight.current = true;
    setPendingSuggestion(prompt);
    setActionError(null);
    try {
      const sessionId = target ?? await ensureDraftConversation();
      await sendChatMessage(sessionId, prompt, undefined, undefined, { waitForDelivery: true });
      handleMessageSent();
    } catch (error) {
      reportError(error);
    } finally {
      suggestionInFlight.current = false;
      setPendingSuggestion(null);
    }
  }, [ensureDraftConversation, handleMessageSent]);

  /** A recording made before any conversation exists still belongs to Helm, not a quick chat. */
  const handleDraftVoiceCapture = useCallback(async (capture: VoiceCaptureSubmission) => {
    // A transcript for the composer stays there; sending it starts the conversation.
    if (capture.submitMode === "insert") return startBackgroundVoiceJob(capture);
    const target = await ensureDraftConversation();
    return startBackgroundVoiceJob({ ...capture, composerKey: target });
  }, [ensureDraftConversation, startBackgroundVoiceJob]);

  const sendingSuggestion = pendingSuggestion !== null;
  const newWorkDisabled = creating || sendingSuggestion || helmQuery.isLoading;
  const newWorkDisabledHint = sendingSuggestion ? "Sending to Helm…" : creating ? "Opening chat…" : undefined;

  const hiddenCount = hiddenPanes.length;
  const welcome = useCallback((target: string | null, fresh: boolean) => (
    <HelmWelcome
      hiddenCount={target === null ? hiddenCount : 0}
      onHiddenChats={() => setHiddenOpen(true)}
      resumable={target === null && !hiddenCount ? state?.resumable ?? state?.recent.find((entry) => entry.turnCount > 0) ?? null : null}
      resuming={pendingId !== null}
      disabled={newWorkDisabled}
      pendingSuggestion={pendingSuggestion}
      onChooseTask={fresh ? () => {
        // Mount and focus search during the tap so iOS can show the keyboard.
        flushSync(() => setTaskStarter(target ?? HELM_DRAFT_COMPOSER_KEY));
      } : undefined}
      onResume={(conversation) => void handleResume(conversation)}
      onSuggestion={(prompt) => void handleSuggestion(target, prompt)}
    />
  ), [handleResume, handleSuggestion, hiddenCount, newWorkDisabled, pendingId, pendingSuggestion, state?.recent, state?.resumable]);

  const zoomed = !phone && zoomedId && byId.has(zoomedId) ? zoomedId : null;
  const expandedId = phoneChatId ?? zoomed;
  const overflowPreview = grid.some(pane => pane.sessionId === zoomed) ? undefined : panes.find(pane => pane.sessionId === zoomed);
  // Preview owns the page temporarily, without changing which chats earn a grid slot.
  const clearPaneLinks = (id: string | null) => {
    if (id !== activeId && PANE_PARAMS.some(name => searchParams.has(name))) navigate(location.pathname, { replace: true });
  };
  const preview = (id: string) => {
    clearPaneLinks(id);
    setZoomedId(id);
  };
  const canLeavePane = (id: string) => {
    const warning = composerLeaveWarning(mountedPanes.current.get(id));
    if (warning) showToast({ tone: "info", title: warning });
    return !warning;
  };
  const canClosePreview = () => !overflowPreview || canLeavePane(overflowPreview.sessionId);
  const { previewRef, closePreview } = usePreviewSpring(zoomed, canClosePreview, () => {
    clearPaneLinks(zoomed);
    setZoomedId(null);
  });

  const renderedIds = useMemo(() => {
    if (expandedId) return [expandedId];
    return phone && open.length > 1 ? [] : grid.map(pane => pane.sessionId);
  }, [grid, open.length, phone, expandedId]);
  const screenFocusId = expandedId ?? (phone ? renderedIds[0] ?? null : activeId);
  useEffect(() => {
    if (expandedId) clearReturned(expandedId);
  }, [expandedId, clearReturned]);
  canReturnRef.current = () => {
    if ([...mountedPanes.current.values()].some(pane => composerLeaveWarning(pane))) return false;
    if (!open.length && readDraft(HELM_DRAFT_COMPOSER_KEY)?.text.trim()) return false;
    if (phone && !phoneParam && open.length === 1) {
      setStayId(open[0]!.sessionId);
      navigate(`/helm?c=${encodeURIComponent(open[0]!.sessionId)}`, { replace: true });
    }
    return true;
  };
  const hideChat = async (pane: HelmPane, until: Date | null) => {
    const { sessionId } = pane;
    const before = hidden.get(sessionId) ?? null;
    if (until && !before && !canDemote(sessionId)) return;
    if (!until && !open.length && !canLeavePane(HELM_DRAFT_COMPOSER_KEY)) return;
    setHiding(null);
    setActionError(null);
    try {
      await saveHidden(putHelmHidden(sessionId, until?.toISOString() ?? null));
    } catch (error) {
      reportError(error);
      return;
    }
    if (!until) return;
    if (!before) {
      setZoomedId(null);
      setFocusedId((focused) => focused === sessionId ? null : focused);
      if (PANE_PARAMS.some(name => searchParams.has(name)) || phoneChatId === sessionId) navigate(location.pathname, { replace: true });
    }
    showToast({
      id: HIDDEN_TOAST, tone: "success", title: `Hidden until ${formatReturn(until)}`, description: paneTitle(pane),
      action: { label: "Undo", icon: "undo", onAction: () => saveHidden(putHelmHidden(sessionId, before)).catch((error: unknown) => {
        showToast({ tone: "error", title: "Couldn't undo.", description: error instanceof Error ? error.message : String(error) });
      }) },
    });
  };
  const openHiddenList = () => {
    // On a phone the toast would cover the list.
    dismissToast(HIDDEN_TOAST);
    setMenuOpen(false);
    setHiddenOpen(true);
  };
  const openHideMenu = (sessionId: string, position: ContextMenuPosition) => {
    setMenuOpen(false);
    setHiding(phone ? { sessionId } : { sessionId, position });
  };
  const hideAction = (pane: HelmPane, className?: string) => <HideButton pane={pane} until={hidden.get(pane.sessionId)} className={className}
    expanded={hiding?.sessionId === pane.sessionId} onOpen={position => openHideMenu(pane.sessionId, position)} />;
  const [sheetTarget, setSheetTarget] = useState<PaneSheet | null>(null);
  const targetPane = sheetTarget && renderedIds.includes(sheetTarget.sessionId) ? byId.get(sheetTarget.sessionId) : null;
  const managing = targetPane?.kind === "helm" && !waiting ? targetPane : null;
  if (sheetTarget && (!managing || (sheetTarget.kind === "card" && !managing.card))) setSheetTarget(null);
  const actionsFor = (conversation: HelmPane) => {
    if (conversation.kind === "missing") return null;
    const { sessionId } = conversation;
    const expanded = sheetTarget?.sessionId === sessionId ? sheetTarget.kind : null;
    const card = conversation.kind === "helm" ? conversation.card : undefined;
    const turnCount = conversation.kind === "helm" ? conversation.turnCount : 0;
    const cardLabel = card && `View original card: ${card.title}`;
    const paneTask = conversation.kind === "chat"
      ? findTaskForSession(props.tasks, sessionId, conversation.session)
      : undefined;
    const paneTaskId = conversation.kind === "chat"
      ? (paneTask?.id ?? conversation.session.linkedTaskIds?.[0] ?? null)
      : null;
    const paneBusy = conversation.kind === "chat"
      ? (isSessionActive(conversation.session) || conversation.replying)
      : (conversation.busy || conversation.replying);
    return <Fragment key={sessionId}>
      <ContextLensControl
        sessionId={sessionId}
        currentTaskId={paneTaskId}
        currentTaskTitle={paneTask?.title ?? null}
        tasks={props.tasks}
        busy={paneBusy}
        unlinkedLabel="Overview"
        pinForkInMultiview
        compact
        onContextChanged={() => {
          props.onTasksChanged();
          void refreshHelm();
          void refreshHelmPins();
        }}
        onForked={(newSessionId) => {
          props.onTasksChanged();
          void refreshHelm();
          void refreshHelmPins();
          if (phone) navigate(`/helm?c=${encodeURIComponent(newSessionId)}`);
          else setOpenedId(newSessionId);
        }}
      />
      {card && turnCount > 0 && (
        <Button variant="ghost" size="sm" title={cardLabel} aria-label={cardLabel} aria-haspopup="dialog"
          aria-expanded={expanded === "card"} className="max-[22rem]:w-10 @max-[24rem]/helm-pane:w-7 @max-[24rem]/helm-pane:px-0"
          onClick={() => setSheetTarget({ kind: "card", sessionId })}>
          <Newspaper size={15} aria-hidden="true" />
          <span className="max-[22rem]:hidden @max-[24rem]/helm-pane:hidden">Card</span>
        </Button>
      )}
      {conversation.kind === "helm" && (
        <HelmMonitoring conversation={conversation} expanded={expanded === "triggers"}
          onOpen={(button) => setSheetTarget({ kind: "triggers", sessionId, button })} />
      )}
    </Fragment>;
  };
  // Outside the grid so the dialog spans the screen, keyed to the opener rather than focus.
  const paneSheet = managing && (sheetTarget?.kind === "model" ? (
    <SessionModelDialog key={`model:${managing.sessionId}`} sessionId={managing.sessionId} modelOnly
      sessionSummary={paneTitle(managing)} busy={managing.busy} onSwitchSettled={refreshHelm} onClose={() => setSheetTarget(null)} />
  ) : sheetTarget?.kind === "triggers" ? (
    <TriggerSheet key={`triggers:${managing.sessionId}`} manageAll session={{ sessionId: managing.sessionId, summary: paneTitle(managing) }}
      restoreFocusTo={sheetTarget.button} onClose={() => setSheetTarget(null)} />
  ) : managing.card && (
    <Sheet key={`card:${managing.sessionId}`} title="Original card" closeLabel="Close card" bodyClassName="px-5 pt-4" onClose={() => setSheetTarget(null)}>
      <AttachedHelmCard card={managing.card} fresh={false} />
    </Sheet>
  ));

  useEffect(() => {
    if (waiting) clearHelmScreen();
    else updateHelmScreen({ focusedId: screenFocusId, draftVisible: open.length === 0 });
  }, [open.length, screenFocusId, waiting]);
  useEffect(() => () => clearHelmScreen(), []);

  function archiveChat(id: string, archive: boolean) {
    setMenuOpen(false);
    setActionError(null);
    if (archive && isActiveVoiceBackgroundJob(props.getVoiceJob(id))) {
      setActionError("Finish voice input in this chat before archiving it.");
      return;
    }
    props.onArchiveSession(id, archive);
  }
  const headers = usePinnedChatHeaders({ ...props, onArchiveSession: archiveChat }, pinState, panes, expandedId, props.exitingIds, preview, openHideMenu);

  // Alt+number jumps to a pane unless a sheet or menu owns the keyboard.
  useEffect(() => {
    if (phone || historyOpen || sheetTarget || headers.open || hiding) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector?.('[aria-modal="true"]')) return;
      if (!event.altKey || event.metaKey || event.ctrlKey) return;
      const digit = /^Digit([1-9])$/.exec(event.code)?.[1];
      const target = digit ? open[Number(digit) - 1] : undefined;
      if (!target) return;
      event.preventDefault();
      requestFocus(target.sessionId);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, phone, historyOpen, headers.open, hiding, requestFocus, sheetTarget]);

  const lastReplies = useRef(new Map<string, number>());
  useEffect(() => {
    if (!state) return;
    const next = new Map<string, number>();
    let latest: typeof banner = null;
    for (const pane of open) {
      const { sessionId } = pane;
      const lastReplyAt = pane.kind === "helm" ? pane.lastReplyAt : state.pinnedReplyAt?.[sessionId];
      const at = lastReplyAt ? Date.parse(lastReplyAt) : 0;
      const before = lastReplies.current.get(sessionId);
      next.set(sessionId, at);
      if (!phoneChatId || sessionId === phoneChatId || before === undefined || !lastReplyAt) continue;
      // Don't consume a new reply until both the pin and its read state have loaded.
      if (pane.kind === "missing" || !isReplyUnread) {
        next.set(sessionId, before);
        continue;
      }
      // Recheck the visible banner too: read state can catch up after a reconnect.
      const showing = banner?.sessionId === sessionId && banner.at === at;
      if ((showing || at > before) && (!latest || at > latest.at) && isReplyUnread({ ...pane, lastReplyAt })) {
        latest = showing ? banner : { sessionId, at };
      }
    }
    lastReplies.current = next;
    if (latest !== banner) setBanner(latest);
  }, [open, phoneChatId, isReplyUnread, state, banner]);
  useEffect(() => {
    if (!banner) return;
    const timer = setTimeout(() => setBanner(null), 8_000);
    return () => clearTimeout(timer);
  }, [banner]);

  const swipeStart = useRef<{ x: number; y: number } | null>(null);
  const onTouchStart = (event: TouchEvent) => {
    if (historyOpen || menuOpen) return;
    const touch = event.touches[0];
    const target = event.target as HTMLElement | null;
    // Code blocks and tables scroll sideways themselves.
    swipeStart.current = touch && !target?.closest("pre, table, textarea, input, [data-no-swipe]") ? { x: touch.clientX, y: touch.clientY } : null;
  };
  const onTouchEnd = (event: TouchEvent) => {
    const start = swipeStart.current;
    swipeStart.current = null;
    const touch = event.changedTouches[0];
    if (sheetTarget || !start || !touch || !phoneChatId) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Math.abs(dx) < SWIPE_MIN_PX || Math.abs(dy) > Math.abs(dx) / 2) return;
    const index = open.findIndex((conversation) => conversation.sessionId === phoneChatId);
    const next = open[(index + (dx < 0 ? 1 : -1) + open.length) % open.length];
    if (next && canLeavePane(phoneChatId)) navigate(`/helm?c=${encodeURIComponent(next.sessionId)}`, { replace: true });
  };

  const loadError = helmQuery.error?.message ?? pinState.error;
  const errorBar = (actionError || loadError) && (
    <div role="alert" className={cx(DS.notice.surface, "flex shrink-0 items-start gap-2 border-b px-4 py-2 text-xs text-error")}>
      <span className="min-w-0 flex-1 break-words">
        {actionError ?? loadError}
      </span>
      {actionError && (
        <button
          type="button"
          onClick={() => setActionError(null)}
          aria-label="Dismiss"
          className={cx(DS.button.base, DS.button.size.sm, DS.button.variant.ghost, "hover:bg-error/10")}
        >
          <X size={13} />
        </button>
      )}
    </div>
  );

  if (waiting) return errorBar || <span role="status" className={cx(DS.text.meta, "m-auto")}>Loading chat…</span>;

  const paneFor = (conversation: HelmPane | null, options: { focused: boolean; statusLine?: HelmChatPaneProps["statusLine"]; hideStatusLine?: boolean }) => {
    if (conversation?.kind === "missing") return <div className="m-auto flex flex-col items-center gap-2 p-3">
      <span role="status" className={DS.text.meta}>{paneTitle(conversation)} · {paneSource(conversation)}</span>
      {conversation.retry && <Button onClick={conversation.retry}>Retry</Button>}
    </div>;
    const sessionId = conversation?.sessionId ?? null;
    const draftPane = sessionId === null || sessionId === draftOwnerId;
    const updatingChat = sessionId !== null && props.exitingIds.has(sessionId);
    return (
      <HelmChatPane
        wiring={props}
        conversation={conversation}
        onEditModel={conversation?.kind === "helm" ? () => {
          setMenuOpen(false);
          setSheetTarget({ kind: "model", sessionId: conversation.sessionId });
        } : undefined}
        warmOnOpen={pinState.ready && (!sessionId || !pins.has(sessionId))}
        focused={options.focused}
        focusRequest={focusRequests[sessionId ?? HELM_DRAFT_COMPOSER_KEY] ?? 0}
        emptyState={conversation?.kind === "chat" ? undefined : welcome(sessionId, !conversation?.turnCount)}
        onCreateAndSend={draftPane ? onCreateAndSend : undefined}
        onSubmitVoiceCapture={sessionId ? undefined : handleDraftVoiceCapture}
        onMessageSent={handleMessageSent}
        newWorkDisabled={newWorkDisabled || updatingChat}
        newWorkDisabledHint={updatingChat ? "Updating chat…" : newWorkDisabledHint}
        statusLine={options.statusLine}
        hideStatusLine={options.hideStatusLine}
      />
    );
  };
  const paneKey = (conversation: HelmPane | null) => (
    !conversation || conversation.sessionId === draftOwnerId ? "draft" : conversation.sessionId
  );
  const statusOf = (conversation: HelmPane) => helmPaneStatus(conversation, unread(conversation));

  const archiveAction = (pane: HelmPane | null) => {
    if (!pane || pane.kind === "missing") return null;
    const { sessionId } = pane;
    const archived = pane.kind === "chat" ? pane.session.archived : !pane.open;
    const label = archived ? "Unarchive chat" : pins.has(sessionId) ? "Archive and unpin chat" : "Archive chat";
    const Icon = archived ? ArchiveRestore : Archive;
    const disabled = props.exitingIds.has(sessionId) || pendingId === sessionId;
    const onClick = () => {
      setMenuOpen(false);
      if (pane.kind === "chat") archiveChat(sessionId, !archived);
      else if (archived) void handleResume(pane);
      else void handleArchive(pane);
    };
    return phone ? (
      <button type="button" className={DS.menu.item} disabled={disabled} onClick={onClick}>
        <Icon size={16} aria-hidden="true" />
        {label}
      </button>
    ) : (
      <IconButton label={label} disabled={disabled} onClick={onClick}>
        <Icon size={14} aria-hidden="true" />
      </IconButton>
    );
  };

  const openIds = new Set(state?.open.map((conversation) => conversation.sessionId));
  const history = state ? { ...state, recent: state.recent.filter((conversation) => !openIds.has(conversation.sessionId)) } : undefined;
  const historyButton = (
    <button type="button" disabled={sendingSuggestion} onClick={() => setHistoryOpen(true)} aria-label="Helm chat history" title="Helm chat history" className={HEADER_BUTTON}>
      <History size={15} />
      {history && history.recent.length > 0 && <span className="tabular-nums text-text-faint">{history.recent.length}</span>}
    </button>
  );
  const hiddenStatuses = new Set(hiddenPanes.map(statusOf));
  const hiddenButton = <HiddenButton count={hiddenCount} className={HEADER_BUTTON} onClick={openHiddenList}
    status={hiddenStatuses.has("waiting") ? "waiting" : hiddenStatuses.has("unread") ? "unread" : null} />;
  const hidingPane = hiding && byId.get(hiding.sessionId);
  // The menu follows the list so that it opens above it.
  const hiddenPanels = <>
    {hiddenOpen && <HiddenList panes={hiddenPanes} until={hidden} colors={colors} status={pane => <HelmStatus status={statusOf(pane)} />}
      onClose={() => setHiddenOpen(false)}
      onShow={pane => void hideChat(pane, null)}
      onChange={(pane, position) => openHideMenu(pane.sessionId, position)}
      onOpen={pane => {
        setHiddenOpen(false);
        if (phone) navigate(`/helm?c=${encodeURIComponent(pane.sessionId)}`);
        else preview(pane.sessionId);
      }} />}
    {hiding && hidingPane && <HideMenu key={hiding.sessionId} pane={hidingPane} until={hidden.get(hiding.sessionId)} position={hiding.position}
      onChoose={at => void hideChat(hidingPane, at)} onShow={() => void hideChat(hidingPane, null)} onClose={() => setHiding(null)} />}
  </>;
  const newButton = (label: string) => (
    <button type="button" onClick={() => void handleNewHelm()} disabled={creating || newWorkDisabled} title="Open another Helm beside these" aria-label={label} className={HEADER_BUTTON}>
      {creating ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />}
      <span className="hidden @[37rem]/helm-bar:inline">New Helm</span>
    </button>
  );
  const historyPanel = historyOpen && history && (
    <HistoryPanel
      state={history}
      pins={pinState}
      busyId={pendingId}
      onResume={(conversation) => void handleResume(conversation)}
      onDelete={(conversation) => void handleDelete(conversation)}
      onClose={() => setHistoryOpen(false)}
    />
  );

  const active = open.filter((pane) => pane.replying || pane.triggerActive).length;
  const openSummary = `${open.length} open${active ? ` · ${active} active` : ""}`;
  const starterPane = taskStarter ? byId.get(taskStarter) : undefined;
  const showStarter = taskStarter === HELM_DRAFT_COMPOSER_KEY ? !open.length
    : starterPane?.kind === "helm" && !starterPane.turnCount && renderedIds.includes(starterPane.sessionId);
  if (taskStarter && !showStarter) setTaskStarter(null);

  const startInTask = async (taskId: string) => {
    if (!taskStarter || !showStarter || newWorkDisabled || creatingRef.current) return;
    setTaskStarter(null);
    if (!canLeavePane(taskStarter)) return;
    setActionError(null);
    setCreating(true);
    try {
      let sessionId: string;
      if (starterPane) {
        sessionId = starterPane.sessionId;
        props.onPendingTaskPin(sessionId);
        await setSessionContext(sessionId, { taskId });
        await refreshContextQueries(queryClient, sessionId);
      } else {
        sessionId = await createTaskSession(taskId, { waitForCreation: true });
        props.onPendingTaskPin(sessionId);
        props.onTasksChanged();
        void queryClient.invalidateQueries({ queryKey: ["sessions"] });
        const draft = readDraft(HELM_DRAFT_COMPOSER_KEY);
        if (draft) {
          restoreDraft(sessionId, draft);
          releaseDraft(HELM_DRAFT_COMPOSER_KEY, draft);
        }
        try {
          await pinState.setPin(sessionId, true);
        } catch (error) {
          showToast({ tone: "error", title: "Chat created, but Multiview couldn’t open it.",
            description: error instanceof Error ? error.message : String(error) });
          navigate(getSessionPath({ taskId, sessionId }));
          return;
        }
      }
      setOpenedId(sessionId);
    } catch (error) {
      props.onPendingTaskPin(null);
      reportError(error);
    } finally {
      setCreating(false);
    }
  };
  const taskSheet = showStarter && (
    <Sheet title="Start in a task" detail="This chat will be pinned to Multiview." closeLabel="Close task picker"
      focusFirstInput onClose={() => setTaskStarter(null)} bodyClassName="flex flex-col px-4 pt-3">
      <ContextTaskPicker tasks={props.tasks} autoSelectFirst disabled={newWorkDisabled || pinState.disabled || starterPane?.replying}
        onSelect={(id) => void startInTask(id)} />
      {pinState.error && <p role="alert" className="text-xs text-error">{pinState.error}</p>}
    </Sheet>
  );
  const frameProps = { previewRef, onClose: closePreview, menuOpen: headers.open || menuOpen || historyOpen || showStarter || !!hiding };
  const trackPane = (id: string) => (element: HTMLElement | null) => {
    if (element) mountedPanes.current.set(id, element);
    else mountedPanes.current.delete(id);
  };
  if (phone) {
    const tiles = open.length > 1 && (
      <div hidden={!!phoneChatId} className="flex min-h-0 flex-1 flex-col" data-helm-view="overview">
        <header className="flex min-h-11 shrink-0 items-center gap-1 border-b border-border bg-bg-secondary py-1 pl-4 pr-1.5">
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium text-text-primary">{pins.size ? "Multi-view" : "Helms"}</div>
            <div className="truncate text-xs tabular-nums text-text-muted">{openSummary}</div>
          </div>
          <IconButton label="New Helm" disabled={newWorkDisabled} onClick={() => handleNewHelm()}>
            {creating ? <StatusIcon kind="working" /> : <Plus size={18} aria-hidden="true" />}
          </IconButton>
          {hiddenButton}
          <IconButton label="Helm chat history" onClick={() => setHistoryOpen(true)}><History size={18} aria-hidden="true" /></IconButton>
        </header>
        {!phoneChatId && errorBar}
        <HelmReorder panes={open} swap={swap} reset={reset}>
          <div className={cx("grid min-h-0 flex-1 content-start gap-2.5 overflow-y-auto p-3", helmTileGridClass(open.length))}>
            {open.map((conversation) => (
              <HelmTile
                pinned={pins.has(conversation.sessionId)}
                key={conversation.sessionId}
                conversation={conversation}
                color={colors.get(conversation.sessionId)}
                status={statusOf(conversation)}
                onOpen={() => navigate(`/helm?c=${encodeURIComponent(conversation.sessionId)}`)}
              />
            ))}
          </div>
        </HelmReorder>
        {!phoneChatId && <>{historyPanel}{hiddenPanels}</>}
      </div>
    );
    if (tiles && !phoneChatId) return <>{tiles}</>;

    const shown = phoneChatId ? byId.get(phoneChatId) ?? null : open[0] ?? null;
    const bannerConversation = banner ? byId.get(banner.sessionId) : undefined;
    const pinned = !!shown && pins.has(shown.sessionId);
    const hiddenUntil = shown ? hidden.get(shown.sessionId) : undefined;
    const covering = !!tiles || !!hiddenUntil;
    const conversationTitle = shown ? paneTitle(shown) : helmQuery.isLoading ? "Loading…" : "New Helm";
    const conversationMeta = hiddenUntil ? `Hidden until ${formatReturn(hiddenUntil)}` : shown ? paneDetail(shown) : null;
    return <>{tiles}
      <div ref={trackPane(shown?.sessionId ?? HELM_DRAFT_COMPOSER_KEY)} inert={!!shown && props.exitingIds.has(shown.sessionId)}
        className={cx("@container/helm-pane relative flex min-h-0 flex-1 flex-col bg-surface-canvas", covering && DS.motion.reveal, covering && "pb-[env(safe-area-inset-bottom)]")}
        data-helm-view="chat"
        onPointerDownCapture={() => { if (shown) clearReturned(shown.sessionId); }}
        onTouchStart={tiles && !hiddenUntil ? onTouchStart : undefined} onTouchEnd={tiles && !hiddenUntil ? onTouchEnd : undefined}>
        <header className="flex min-h-11 shrink-0 items-center gap-1 border-b border-border bg-bg-secondary py-1 pl-1.5 pr-1.5">
          {covering && shown ? <IconButton label="Back to Multiview" onClick={() => {
            if (!canLeavePane(shown.sessionId)) return;
            setStayId(null);
            navigate("/helm", { replace: true });
          }}><LayoutGrid size={18} aria-hidden="true" /></IconButton> : <span className="w-1" />}
          {headers.title(shown, <>
            {phoneChatId && shown && <IdentitySwatch color={colors.get(shown.sessionId)} size="md" className="mr-1" />}
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium text-text-primary">{pinned && <Pin size={12} fill="currentColor" aria-label="Pinned" className="mr-1 inline" />}{conversationTitle}</div>
              {conversationMeta && <div className="truncate text-xs tabular-nums text-text-muted">{conversationMeta}</div>}
            </div>
            {shown && (phoneChatId ? statusOf(shown) !== "watching" : statusOf(shown) === "returned") && <HelmStatus status={statusOf(shown)} wordless />}
          </>, true)}
          {shown && actionsFor(shown)}
          {!tiles && <IconButton label="New Helm" title="Open another Helm. This one stays open." disabled={newWorkDisabled || !shown} onClick={() => handleNewHelm()}>
            {creating ? <StatusIcon kind="working" /> : <Plus size={18} aria-hidden="true" />}
          </IconButton>}
          <IconButton
            label={statusLineProblem ? "Helm menu, something needs a look" : "Helm menu"}
            aria-haspopup="dialog"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen(true)}
          >
            <span className="relative flex">
              <MoreHorizontal size={18} aria-hidden="true" />
              {statusLineProblem && <span className={DS.status.corner}><StatusIcon kind="warning" decorative /></span>}
            </span>
          </IconButton>
        </header>
        {phoneChatId && !hiddenUntil && open.length > 1 && open.length <= 12 && (
          <div className="flex shrink-0 justify-center gap-1.5 py-1.5" aria-hidden="true">
            {open.map((conversation) => (
              <span key={conversation.sessionId} className={cx("h-1.5 rounded-full transition-all", conversation.sessionId === phoneChatId ? "w-4 bg-text-secondary" : "w-1.5 bg-border")} />
            ))}
          </div>
        )}
        {errorBar}
        <Fragment key={paneKey(shown)}>
          {paneFor(shown, {
            focused: true,
            statusLine: { target: statusLineTarget, onProblemChange: setStatusLineProblem, onAction: () => setMenuOpen(false) },
          })}
        </Fragment>
        {bannerConversation && (
          <div className="pointer-events-none absolute inset-x-0 bottom-24 z-10 flex justify-center px-4">
            <button
              type="button"
              className={cx(DS.surface.floatingPill, "pointer-events-auto max-w-full")}
              onClick={() => {
                if (shown && !canLeavePane(shown.sessionId)) return;
                setBanner(null);
                navigate(`/helm?c=${encodeURIComponent(bannerConversation.sessionId)}`, { replace: true });
              }}
            >
              <IdentitySwatch color={colors.get(bannerConversation.sessionId)} size="md" />
              <span className="truncate">{conversationLabel(bannerConversation)} replied</span>
            </button>
          </div>
        )}
      </div>
    {menuOpen && (
      <Sheet
        title={conversationTitle}
        detail={conversationMeta}
        closeLabel="Close Helm menu"
        onClose={() => setMenuOpen(false)}
        bodyClassName="px-2 pt-1"
      >
        {shown && <button type="button" className={DS.menu.item} disabled={pinState.disabled} onClick={() => togglePin(shown)}>
          {pinned ? <PinOff size={16} aria-hidden="true" /> : <Pin size={16} aria-hidden="true" />}
          {helmPinLabel(pinned)}
        </button>}
        {shown && <button type="button" className={DS.menu.item} onClick={() => {
          setMenuOpen(false);
          setHiding({ sessionId: shown.sessionId });
        }}>
          <AlarmClock size={16} aria-hidden="true" />{hiddenUntil ? "Change hidden time…" : "Hide until…"}
        </button>}
        {archiveAction(shown)}
        {hiddenCount > 0 && <button type="button" className={DS.menu.item} onClick={openHiddenList}>
          <Layers size={16} aria-hidden="true" />
          <span className="flex-1">Hidden chats</span>
          <span className={DS.row.trailing}>{hiddenCount}</span>
        </button>}
        <button
          type="button"
          className={DS.menu.item}
          disabled={sendingSuggestion}
          onClick={() => {
            setMenuOpen(false);
            setHistoryOpen(true);
          }}
        >
          <History size={16} aria-hidden="true" />
          <span className="flex-1">Helm chat history</span>
          {history && history.recent.length > 0 && <span className={DS.row.trailing}>{history.recent.length}</span>}
        </button>
        <div ref={setStatusLineTarget} className="-mx-2 my-1 border-t border-border" />
        <Link to="/helm/memory" className={DS.menu.item} onClick={() => setMenuOpen(false)}>
          <Brain size={16} aria-hidden="true" />What Helm knows
        </Link>
        <Link to="/settings?group=helm" className={DS.menu.item} onClick={() => setMenuOpen(false)}>
          <Settings2 size={16} aria-hidden="true" />Helm settings
        </Link>
      </Sheet>
    )}
    {historyPanel}{taskSheet}{paneSheet}{headers.overlay}{hiddenPanels}</>;
  }

  const single = open.length <= 1 ? open[0] ?? null : null;
  const subtitle = open.length > 1
    ? openSummary
    : single ? [paneTitle(single), paneDetail(single)].filter(Boolean).join(" · ") : helmQuery.isLoading ? "Loading…" : "New conversation";

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-helm-view="chat">
      <header inert={!!zoomed} className="@container/helm-bar flex shrink-0 items-center gap-1 border-b border-border bg-bg-secondary px-3 py-1.5 sm:px-4">
        <HelmBriefToggle />
        {headers.title(single, <>
          <ShipWheel size={18} aria-hidden="true" className="shrink-0 text-accent" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-semibold leading-tight text-text-primary">Helm</div>
            <div className="truncate text-[11px] leading-tight text-text-muted" title={subtitle}>{subtitle}</div>
          </div>
        </>)}
        {single && statusOf(single) === "returned" && <HelmStatus status="returned" />}
        {single && actionsFor(single)}
        {single && <PinToggle pinned={pins.has(single.sessionId)} disabled={pinState.disabled} onClick={() => togglePin(single)} />}
        {single && hideAction(single)}
        {archiveAction(single)}
        {newButton("New Helm")}
        {hiddenButton}
        {historyButton}
        <Link to="/settings?group=helm" aria-label="Helm settings" title="Helm settings" className={HEADER_BUTTON}>
          <Settings2 size={15} />
        </Link>
      </header>
      {!zoomed && errorBar}
      <HelmReorder panes={open} swap={swap} reset={reset}>
        <div className={cx("group/helm-grid grid min-h-0 flex-1 gap-px bg-border", helmGridClass(open.length, briefCollapsed))}>
          {/* One array: the draft keeps its key and slot when its send opens a Helm. */}
          {[...open.length ? [] : [
            <section key="draft" ref={trackPane(HELM_DRAFT_COMPOSER_KEY)} inert={!!zoomed} aria-label="New Helm" className="relative flex min-h-0 min-w-0 flex-col bg-surface-canvas">
              <PaneFrame {...frameProps}>{null}{null}{paneFor(null, { focused: true })}</PaneFrame>
            </section>,
          ], ...(overflowPreview ? [...grid, overflowPreview] : grid).map((conversation) => {
            const focused = conversation.sessionId === screenFocusId;
            const expanded = zoomed === conversation.sessionId;
            const focusPane = (event: React.SyntheticEvent) => {
              if (zoomed) return;
              const target = event.target as Element;
              if (target.closest("[data-chat-header], [data-helm-grip]")) return;
              const bar = target.closest("[data-helm-bar]") && !target.closest("button");
              if (bar ? event.type === "click" : event.type !== "click") selectPane(conversation.sessionId);
            };
            return (
              <section
                key={paneKey(conversation)}
                data-helm-slot={conversation.sessionId}
                ref={trackPane(conversation.sessionId)}
                inert={(!!zoomed && !expanded) || props.exitingIds.has(conversation.sessionId)}
                aria-label={paneTitle(conversation)}
                onPointerDownCapture={(event) => {
                  clearReturned(conversation.sessionId);
                  focusPane(event);
                }}
                onFocusCapture={focusPane}
                onClick={focusPane}
                className={cx(
                  conversation === overflowPreview ? "contents" : "relative flex min-h-0 min-w-0 flex-col bg-surface-canvas",
                  conversation === automaticTarget && cx(
                    "after:pointer-events-none after:absolute after:inset-0 after:z-20 after:-outline-offset-3 after:outline-accent",
                    "group-has-[.helm-overflow-row:is(:hover,:focus-visible)]/helm-grid:after:outline-3 group-has-[[data-moving]]/helm-grid:after:hidden",
                  ),
                )}
              >
                <PaneFrame {...frameProps} preview={expanded ? conversation : null}>
                  {(grid.length > 1 || expanded) && (
                    <HelmPaneHeader
                      renderTitle={headers.title}
                      conversation={conversation}
                      paneActions={actionsFor(conversation)}
                      number={numbers.get(conversation.sessionId) ?? 0}
                      color={colors.get(conversation.sessionId)}
                      status={statusOf(conversation)}
                      zoomed={expanded}
                      focused={focused}
                      pinned={pins.has(conversation.sessionId)}
                      pinDisabled={pinState.disabled}
                      hideAction={hideAction(conversation)}
                      archiveAction={archiveAction(conversation)}
                      onPin={() => togglePin(conversation)}
                      onClose={closePreview}
                    />
                  )}
                  {expanded && errorBar}
                  {paneFor(conversation, { focused, hideStatusLine: !expanded && grid.length >= 3 })}
                </PaneFrame>
              </section>
            );
          })]}
          {automaticTarget && (
            <section aria-label="Overflow" inert={!!zoomed} className={cx(DS.surface.pane, "@container/helm-pane flex min-h-0 min-w-0 flex-col")}>
              <header className={cx(DS.collection.header, "h-9 shrink-0 gap-2 px-3")}>
                <Layers size={15} aria-hidden="true" className="text-text-secondary" />
                <h2 className={DS.text.sectionTitle}>Overflow</h2>
                <span className={DS.text.meta}>{overflow.length}</span>
              </header>
              <ul className={cx(DS.surface.divided, "min-h-0 flex-1 overflow-y-auto overscroll-contain p-1")}>
                {overflow.map((pane) => {
                  const status = statusOf(pane);
                  return <li key={pane.sessionId} data-helm-slot={pane.sessionId} className="relative rounded-lg">
                    <HelmGrip pane={pane} className="absolute right-1 top-2.5">{onPointerDown => (
                      <div onPointerDown={onPointerDown} className={DS.row.stacked}>
                        <div data-helm-bar className="flex min-w-0 items-center gap-2 pr-12">
                          {headers.title(pane, <>
                            <IdentitySwatch color={colors.get(pane.sessionId)} size="md" />
                            <span className={cx("min-w-0 flex-1 truncate text-text-primary", status === "unread" ? "font-semibold" : "font-medium")}>{paneTitle(pane)}</span>
                            {pins.has(pane.sessionId) && <Pin size={13} fill="currentColor" aria-label="Pinned" className="shrink-0 text-text-secondary" />}
                            <HelmStatus status={status} />
                          </>)}
                        </div>
                        <button type="button" className={cx(DS.focus, "helm-overflow-row w-full cursor-grab text-left active:cursor-grabbing")}
                          title={`Bring ${paneTitle(pane)} into the grid · Drag to any pane`}
                          aria-description={`Replaces ${paneTitle(automaticTarget)}`} onClick={() => requestFocus(pane.sessionId)}>
                          {pane.kind === "chat" && <span className={cx(DS.text.meta, "ml-4 mt-0.5 block truncate")}>{paneSource(pane)}</span>}
                          <PanePreview pane={pane} surface="overflow" />
                        </button>
                      </div>
                    )}</HelmGrip>
                    {hideAction(pane, "absolute right-8 top-2.5")}
                  </li>;
                })}
              </ul>
            </section>
          )}
        </div>
      </HelmReorder>
      {historyPanel}
      {taskSheet}
      {paneSheet}
      {headers.overlay}
      {hiddenPanels}
    </div>
  );
}
