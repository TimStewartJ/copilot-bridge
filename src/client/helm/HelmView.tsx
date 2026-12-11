// Helm: open conversations side by side (auto grid on a desktop, overview and swipe on a phone).
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type TouchEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  Archive,
  ArchiveRestore,
  AudioLines,
  Bookmark,
  Brain,
  History,
  Layers,
  LayoutGrid,
  Loader2,
  Maximize2,
  Minimize2,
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
import { fetchMessagesFast, sendChatMessage } from "../api";
import { formatSearchExcerpt } from "../lib/search-text";
import ChatView from "../components/ChatView";
import SessionModelSummary from "../components/SessionModelSummary";
import TriggerSheet from "../components/TriggerSheet";
import { useSessionTriggersQuery } from "../hooks/queries/useTriggers";
import { pluralize } from "../lib/trigger-presentation";
import { sendMaterializedFirstPrompt } from "../first-send-session-cleanup";
import { useModelsQuery } from "../hooks/queries/useModels";
import { isModelHidden, useModelComparisonQuery } from "../hooks/queries/useModelComparison";
import { useSessionModelQuery } from "../hooks/queries/useSessionModel";
import { isActiveVoiceBackgroundJob, type UseBackgroundVoiceJobsResult, type VoiceBackgroundJob } from "../hooks/useBackgroundVoiceJobs";
import { HELM_DRAFT_COMPOSER_KEY } from "../lib/composer-key";
import type { VoiceCaptureSubmission } from "../lib/voice-submit-mode";
import { timeAgo } from "../time";
import type { Draft } from "../useDrafts";
import { useHandsFree } from "../voice/HandsFreeProvider";
import { useChatHandsFree } from "../voice/useChatHandsFree";
import { useIsMobile } from "../useIsMobile";
import { useToast } from "../useToast";
import { DEFAULT_SEND_MODE } from "../../shared/send-mode.js";
import {
  closeHelmConversation,
  createHelmConversation,
  deleteHelmConversation,
  describeDuration,
  describeHelmExpiry,
  helmStateQueryKey,
  resumeHelmConversation,
  setHelmConversationKept,
  upsertOpen,
  useHelmStateQuery,
  type HelmConversation,
  type HelmState,
} from "./helm-api";
import { helmColors, helmGridClass, helmPaneStatus, helmTileGridClass, splitHelmGrid, type HelmPaneStatus } from "./helm-layout";
import { clearHelmScreen, updateHelmScreen } from "./helm-screen";
import { paneSource, paneTitle, useHelmPanes, type HelmPane } from "./helm-panes";
import { HelmGrip, HelmReorder, readPaneOrder, savePaneOrder, useHelmGrip } from "./HelmReorder";
import { usePinnedChatHeaders, type PinnedChatActions } from "./PinnedChatHeaders";
import { helmPinLabel, useHelmPins } from "./helm-pins";
import { HelmBriefToggle, useHelmBriefCollapsed } from "./HelmPage";
import { AttachedHelmCard } from "./AskHelm";
import { DS, cx } from "../design/tokens";
import { Button, IconButton, IdentitySwatch, StatusIcon } from "../design/primitives";
import Sheet from "../design/Sheet";


const SUGGESTIONS = [
  "What needs me right now?",
  "What's running, and how is it going?",
  "Review my oldest open Bridge tasks and help me close them out",
  "Tidy up: archive finished sessions I've already read",
];

type CreateAndSend = NonNullable<ComponentProps<typeof ChatView>["onCreateAndSend"]>;

export interface HelmViewProps extends PinnedChatActions {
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
    describeHelmExpiry(conversation),
  ].filter(Boolean).join(" · ");
}

const HEADER_BUTTON = cx(DS.button.base, DS.button.size.sm, DS.button.variant.ghost, "min-w-9 gap-1.5 disabled:opacity-50");

function HistoryPanel({
  state,
  pins,
  busyId,
  onResume,
  onKeep,
  onDelete,
  onClose,
}: {
  state: HelmState;
  pins: ReturnType<typeof useHelmPins>;
  busyId: string | null;
  onResume(conversation: HelmConversation): void;
  onKeep(conversation: HelmConversation, kept: boolean): void;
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
        aria-label="Helm conversations"
        onClick={(event) => event.stopPropagation()}
        className={cx(DS.surface.floating, "absolute inset-x-2 top-14 mx-auto flex max-h-[70dvh] max-w-md flex-col overflow-hidden md:inset-x-auto md:right-4")}
        style={{ marginTop: "env(safe-area-inset-top)" }}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-border px-3 py-2">
          <div className="text-xs font-semibold text-text-primary">Recent conversations</div>
          <button type="button" onClick={onClose} aria-label="Close history" className={cx(DS.button.base, DS.button.icon.sm, DS.button.variant.ghost)}>
            <X size={14} />
          </button>
        </div>
        {(pinError || pins.error) && <div role="alert" className="px-3 py-2 text-xs text-error">{pinError ?? pins.error}</div>}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
          {state.recent.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-text-muted">No earlier conversations yet.</div>
          ) : state.recent.map((conversation) => (
            <div key={conversation.sessionId} className="group flex items-center gap-1 rounded-lg hover:bg-bg-hover">
              <button
                type="button"
                onClick={() => onResume(conversation)}
                disabled={busyId !== null}
                className={cx(DS.row.stacked, "min-w-0 flex-1 disabled:opacity-60")}
              >
                <span className="flex items-center gap-1.5">
                  {conversation.kept && <Bookmark size={11} aria-hidden="true" className="shrink-0 text-accent" />}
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
                    onClick={() => onKeep(conversation, !conversation.kept)}
                    aria-label={conversation.kept ? `Stop keeping ${conversationLabel(conversation)}` : `Keep ${conversationLabel(conversation)}`}
                    title={conversation.kept ? "Allow automatic archiving" : "Keep in Helm"}
                    className={cx(DS.button.base, DS.button.icon.sm, DS.button.variant.ghost, "text-text-faint")}
                  >
                    <Bookmark size={13} fill={conversation.kept ? "currentColor" : "none"} />
                  </button>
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
        <div className="shrink-0 border-t border-border px-3 py-2 text-[11px] leading-relaxed text-text-faint">
          {/* copy-ok: when chats leave Helm and where to restore them */}
          Idle chats close after {describeDuration(state.policy.freshAfterMs)}. An active trigger keeps its chat open. Unless kept, they move to Archived after {describeDuration(state.policy.retainMs)} or when Recent exceeds {state.policy.maxConversations} chats. Restore them as regular chats.
        </div>
      </div>
    </div>
  );
}

function HelmWelcome({
  resumable,
  resuming,
  disabled,
  pendingSuggestion,
  onResume,
  onSuggestion,
}: {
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
  listening: "Listening",
  working: "Working",
  watching: "Active trigger",
  stalled: "Stalled",
  unread: "New reply",
};

/** A pane's state in a glyph and a word; idle draws nothing. */
function HelmStatus({ status, wordless = false, compact = false }: { status: HelmPaneStatus; wordless?: boolean; compact?: boolean }) {
  if (status === "idle") return null;
  const glyph = status === "listening"
    ? <AudioLines size={13} aria-hidden="true" className="shrink-0 text-text-secondary" />
    : <StatusIcon kind={status === "waiting" ? "needs-input" : status === "stalled" ? "warning" : status === "watching" ? "on" : status}
        label={STATUS_TEXT[status]} decorative={!wordless} />;
  return (
    <span title={STATUS_TEXT[status]} className={cx("inline-flex shrink-0 items-center gap-1", status === "waiting" ? DS.text.attention : "text-xs text-text-secondary")}>
      {glyph}
      {!wordless && <span className={compact ? "@max-[26rem]/helm-pane:sr-only" : "@max-[19rem]/helm-pane:sr-only"}>{STATUS_TEXT[status]}</span>}
    </span>
  );
}

interface HelmChatPaneProps {
  wiring: HelmViewProps;
  conversation: Exclude<HelmPane, { kind: "missing" }> | null;
  warmOnOpen: boolean;
  focused: boolean;
  focusRequest: number;
  emptyState?: ReactNode;
  onCreateAndSend?: CreateAndSend;
  ensureSessionId?: () => Promise<string>;
  onSubmitVoiceCapture?: ComponentProps<typeof ChatView>["onSubmitVoiceCapture"];
  onMessageSent: () => void;
  onHandsFreeChange: () => void;
  newWorkDisabled?: boolean;
  newWorkDisabledHint?: string;
  statusLine?: { target: HTMLElement | null; onProblemChange(problem: boolean): void; onAction(): void };
  /** Narrow grid panes leave out the model, context and cost line; zoom shows it. */
  hideStatusLine?: boolean;
}

/** One Helm conversation's chat, or the fresh composer that starts one. */
function HelmChatPane({
  wiring,
  conversation,
  warmOnOpen,
  focused,
  focusRequest,
  emptyState,
  onCreateAndSend,
  ensureSessionId,
  onSubmitVoiceCapture,
  onMessageSent,
  onHandsFreeChange,
  newWorkDisabled,
  newWorkDisabledHint,
  statusLine,
  hideStatusLine = false,
}: HelmChatPaneProps) {
  const handsFree = useHandsFree();
  const sessionId = conversation?.sessionId ?? null;
  const helm = conversation?.kind === "helm" ? conversation : null;
  const chat = conversation?.kind === "chat" ? conversation.session : null;
  const card = helm?.card;
  const fresh = helm?.turnCount === 0;
  const composerKey = sessionId ?? HELM_DRAFT_COMPOSER_KEY;
  const modelsQuery = useModelsQuery({ enabled: Boolean(sessionId) });
  const sessionModelQuery = useSessionModelQuery(sessionId);
  const modelHidden = isModelHidden(useModelComparisonQuery(chat?.sessionId).data);
  const chatHandsFree = useChatHandsFree(sessionId, { ensureSessionId, onChange: onHandsFreeChange });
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
          modelHidden={modelHidden}
          state={sessionModelQuery.data}
          models={modelsQuery.data}
          loading={sessionModelQuery.isLoading || sessionModelQuery.isFetching}
          error={sessionModelQuery.error instanceof Error ? sessionModelQuery.error.message : undefined}
          onRetry={() => {
            void sessionModelQuery.refetch();
          }}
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
      composerAccessory={chatHandsFree.accessory}
      composerTool={chatHandsFree.composerTool ?? undefined}
      // One recorder at a time: only the pane being worked in offers the microphone.
      hideVoiceInput={handsFree.active || !focused}
      composerPlaceholder={chat?.archived ? "Send to restore this chat…" : chat ? undefined : chatHandsFree.here ? "Type to Helm. Replies are read back…" : "Ask Helm…"}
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
  | { kind: "card"; sessionId: string }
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
  closing,
  pinned,
  pinDisabled,
  archiveAction,
  onPin,
  onZoom,
  onKeep,
  onClose,
}: {
  conversation: HelmPane;
  paneActions: ReactNode;
  number: number;
  color: string | undefined;
  status: HelmPaneStatus;
  zoomed: boolean;
  focused: boolean;
  closing: boolean;
  pinned: boolean;
  pinDisabled: boolean;
  renderTitle: ReturnType<typeof usePinnedChatHeaders>["title"];
  archiveAction: ReactNode;
  onPin(): void;
  onZoom(): void;
  onKeep(conversation: HelmConversation): void;
  onClose(conversation: HelmConversation): void;
}) {
  const title = paneTitle(conversation);
  const compact = conversation.kind === "helm" && !!conversation.card;
  const { grip, onMousePress } = useHelmGrip(conversation, "-ml-2 -mr-1", zoomed);
  return (
    <div
      data-helm-bar={!zoomed || undefined}
      onPointerDown={event => {
        if (!(event.target as Element).closest("button")) onMousePress(event);
      }}
      className={cx(
        "flex min-h-9 shrink-0 items-center gap-2 border-b border-border pl-3 pr-1 @max-[19rem]/helm-pane:pl-2",
        compact ? "@max-[26rem]/helm-pane:gap-0.5 @max-[16rem]/helm-pane:flex-wrap" : "@max-[19rem]/helm-pane:gap-1",
        focused ? DS.surface.selected : "bg-bg-secondary",
        !zoomed && "select-none cursor-grab active:cursor-grabbing [&>a]:cursor-grab [&>a:active]:cursor-grabbing",
      )}
    >
      {grip}
      {renderTitle(conversation, <>
        <IdentitySwatch color={color} size="md" />
        <span className={cx("min-w-0 flex-1 truncate text-[13px] text-text-primary", status === "unread" ? "font-semibold" : "font-medium")}>
          {conversation.kind === "chat" && conversation.session.archived && <span className={DS.text.meta}>Archived · </span>}
          {title}
        </span>
        {(!paneActions || status !== "watching") && <HelmStatus status={status} compact={compact} />}
      </>, `${title} · ${paneSource(conversation)}${number <= 9 ? ` (Alt+${number})` : ""}`)}
      {paneActions}
      <PinToggle pinned={pinned} disabled={pinDisabled} onClick={onPin} />
      {conversation.kind === "helm" && conversation.turnCount > 0 && (
        <IconButton label={conversation.kept ? "Stop keeping this Helm" : "Keep this Helm"} aria-pressed={conversation.kept} onClick={() => onKeep(conversation)}>
          <Bookmark size={13} fill={conversation.kept ? "currentColor" : "none"} />
        </IconButton>
      )}
      <IconButton label={zoomed ? "Back to the grid (Esc)" : "Zoom"} onClick={onZoom}>
        {zoomed ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
      </IconButton>
      {archiveAction}
      {conversation.kind === "helm" && conversation.open && <IconButton label={pinned ? "Close this Helm. It stays pinned." : "Close this Helm. It stays in history."} disabled={closing} onClick={() => onClose(conversation)}>
        {closing ? <Loader2 size={13} className="animate-spin" /> : <X size={14} />}
      </IconButton>}
    </div>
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
  return (
    <div data-helm-slot={conversation.sessionId} className="relative min-h-0 min-w-0 rounded-xl">
      <button
        type="button"
        onClick={onOpen}
        className={cx(DS.surface.group, DS.focus, "flex h-full w-full min-h-0 flex-col gap-1.5 overflow-hidden rounded-xl p-3 text-left transition-colors hover:bg-surface-selected")}
      >
        <span className="flex min-w-0 items-center gap-2">
          <IdentitySwatch color={color} size="md" />
          <span className={cx("min-w-0 flex-1 truncate text-sm text-text-primary", status === "unread" ? "font-semibold" : "font-medium")}>{title}</span>
          {pinned && <Pin size={13} fill="currentColor" aria-label="Pinned" className="shrink-0 text-text-secondary" />}
        </span>
        <span className={cx(DS.text.prose, "line-clamp-4 break-words")}>
          {conversation.kind === "helm" ? conversation.preview ?? (conversation.turnCount > 0 ? describeConversation(conversation) : conversation.card?.section ?? "Ask Helm anything.") : paneSource(conversation)}
        </span>
        <span className="mt-auto flex min-h-5 pr-8 items-center gap-2">
          <HelmStatus status={status} />
          <span className={cx(DS.text.meta, "ml-auto")}>{timeAgo(conversation.lastActiveAt)}</span>
        </span>
      </button>
      <HelmGrip pane={conversation} className="absolute bottom-0.5 right-0.5" />
    </div>
  );
}

function OverflowReply({ pane, historySignal }: { pane: HelmPane; historySignal: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(typeof IntersectionObserver === "undefined");
  const preview = pane.kind === "helm" && !historySignal ? pane.preview?.trim() : undefined;
  const needsHistory = !preview && (pane.kind === "chat" || (pane.kind === "helm" && pane.turnCount > 0));
  useEffect(() => {
    if (!needsHistory || !ref.current || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => setVisible(!!entry?.isIntersecting));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [needsHistory]);
  const reply = useQuery({
    queryKey: ["helm", "overflow-reply", pane.sessionId, pane.lastReplyAt ?? pane.lastActiveAt, pane.replying, historySignal],
    enabled: needsHistory && visible,
    staleTime: 60_000,
    queryFn: async () => {
      const { messages, hasMore } = await fetchMessagesFast(pane.sessionId, { limit: 16 });
      for (const entry of messages.reverse()) {
        if (entry.type === "completion" || ((!entry.type || entry.type === "message") && entry.role === "assistant")) {
          const text = entry.content.trim();
          if (text) return text.slice(0, 300);
        }
      }
      return hasMore ? "No recent reply" : "";
    },
  });
  const text = preview || (needsHistory ? reply.data : undefined);
  const fallback = pane.kind === "missing" ? paneSource(pane)
    : needsHistory && reply.isError ? "Preview unavailable"
    : pane.replying ? "Replying…"
    : needsHistory && reply.isPending ? "Loading reply…" : "No reply yet";
  return <span ref={ref} className={cx(DS.text.rowLabel, "ml-4 mt-1 line-clamp-2 break-words")}>
    {text ? formatSearchExcerpt(text) : fallback}
  </span>;
}

const SWIPE_MIN_PX = 70;

/** A pane's own page parameters (message links, overlays); a newly chosen pane drops them. */
const PANE_PARAMS = ["message", "history", "search", "searchAfter", "searchBefore", "matchOffset", "from", "attachments", "sheet", "doc"];

export default function HelmView(props: HelmViewProps) {
  const { onMessageSent, readDraft, releaseDraft, restoreDraft, clearDraft, startBackgroundVoiceJob, isReplyUnread } = props;
  const queryClient = useQueryClient();
  const helmQuery = useHelmStateQuery();
  const handsFree = useHandsFree();
  const phone = useIsMobile();
  const briefCollapsed = useHelmBriefCollapsed();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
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
  const [banner, setBanner] = useState<string | null>(null);

  const state = helmQuery.data;
  const pinState = useHelmPins();
  const pins = pinState.ids;
  const panes = useHelmPanes(state, pins, props.sessions, props.tasks, handsFree.active ? handsFree.sessionId : null);
  const unread = useCallback((conversation: HelmPane) => isReplyUnread?.(conversation) ?? false, [isReplyUnread]);
  const colors = useMemo(() => helmColors(panes), [panes]);
  const byId = useMemo(() => new Map(panes.map(pane => [pane.sessionId, pane])), [panes]);
  const mostRecentId = useMemo(() => [...panes]
    .sort((a, b) => (Date.parse(b.lastActiveAt) || 0) - (Date.parse(a.lastActiveAt) || 0))[0]?.sessionId ?? null, [panes]);
  const preferredId = focusedId && byId.has(focusedId) ? focusedId : mostRecentId;
  const [order, setOrder] = useState(readPaneOrder);
  const { grid, overflow, automaticTarget } = useMemo(() => splitHelmGrid(panes, {
    focusedId: preferredId, pins, isUnread: unread, order, phone,
  }), [panes, preferredId, pins, unread, order, phone]);
  const open = useMemo(() => [...grid, ...overflow], [grid, overflow]);
  const numbers = useMemo(() => new Map(open.map((pane, index) => [pane.sessionId, index + 1])), [open]);
  const activeId = grid.some(pane => pane.sessionId === preferredId) ? preferredId : grid[0]?.sessionId ?? null;
  const phoneParam = searchParams.get("c");
  // Never offer another chat's composer while a linked pane might still be loading.
  const waitingForTarget = !!phoneParam && !byId.has(phoneParam) && (!pinState.ready || !state);
  const phoneZoomedId = phone && open.length > 1 && phoneParam && byId.has(phoneParam) ? phoneParam : null;

  const setHelmState = useCallback((update: (previous: HelmState) => HelmState) => {
    queryClient.setQueryData<HelmState>(helmStateQueryKey, (previous) => (previous ? update(previous) : previous));
  }, [queryClient]);
  const refreshHelm = useCallback(() => queryClient.invalidateQueries({ queryKey: helmStateQueryKey }), [queryClient]);
  const reportError = (error: unknown) => setActionError(error instanceof Error ? error.message : String(error));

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

  const mountedPanes = useRef(new Map<string, HTMLElement>());
  const { showToast } = useToast();
  const canDemote = useCallback((id: string) => {
    const draft = mountedPanes.current.get(id)?.querySelector<HTMLElement>("[data-draft-in-flight]");
    if (!draft && !byId.get(id)?.handsFree) return true;
    showToast({ tone: "info", title: draft?.dataset.draftInFlight === "image"
      ? "Unsent image in this pane. Drag to another pane."
      : "Finish attaching or recording, or drag to another pane." });
    return false;
  }, [byId, showToast]);
  const focusChat = useCallback((sessionId: string) => {
    selectPane(sessionId);
    setZoomedId((zoomed) => (zoomed ? sessionId : zoomed));
    setPendingFocus({ id: sessionId });
  }, [selectPane]);
  const arrange = useCallback((next: string[]) => {
    setOrder(next);
    savePaneOrder(next);
  }, []);
  const swap = useCallback((a: string, b: string, reveal = false) => {
    if (a === b || !byId.has(a) || !byId.has(b) || props.exitingIds.has(a) || props.exitingIds.has(b)) return;
    const aVisible = grid.some(pane => pane.sessionId === a);
    const bVisible = grid.some(pane => pane.sessionId === b);
    if (aVisible !== bVisible) {
      const outgoing = aVisible ? a : b;
      if (!canDemote(outgoing)) return;
      if (reveal || activeId === outgoing) focusChat(aVisible ? b : a);
    }
    arrange(open.map(({ sessionId }) => sessionId === a ? b : sessionId === b ? a : sessionId));
  }, [activeId, byId, props.exitingIds, grid, open, canDemote, focusChat, arrange]);
  const reset = order.length ? () => {
    const automatic = splitHelmGrid(panes, { focusedId: activeId, pins, isUnread: unread, phone });
    if (grid.every(pane => automatic.grid.includes(pane) || canDemote(pane.sessionId))) arrange([]);
  } : undefined;
  const requestFocus = useCallback((sessionId: string) => {
    if (automaticTarget && overflow.some(pane => pane.sessionId === sessionId)) {
      swap(sessionId, automaticTarget.sessionId, true);
    } else focusChat(sessionId);
  }, [automaticTarget, overflow, swap, focusChat]);

  // A newly opened chat may land in overflow. Reveal it against the updated inventory.
  const [openedId, setOpenedId] = useState<string>();
  useEffect(() => {
    if (!openedId || !byId.has(openedId)) return;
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
    const before = previousPins.current;
    previousPins.current = pins;
    const removed = (id: string | null) => id && before.has(id) && !byId.has(id);
    if (removed(zoomedId)) setZoomedId(null);
    if (removed(phoneParam) || ((!phone || !phoneParam) && removed(focusedId))) navigate(location.pathname, { replace: true });
  }, [pins, byId, zoomedId, phoneParam, phone, focusedId, navigate, location.pathname]);

  // Keep the chosen pane chosen: a reply elsewhere must not move reading and the microphone.
  useEffect(() => {
    if (activeId && focusedId !== activeId) setFocusedId(activeId);
  }, [focusedId, activeId]);

  const routeError = (location.state as { helmError?: unknown } | null)?.helmError;
  useEffect(() => {
    if (typeof routeError === "string") setActionError(routeError);
  }, [routeError]);

  // A link to one Helm (/helm?c=…) focuses it on a desktop; on a phone it is the zoomed one.
  const linkedPane = phoneParam && byId.has(phoneParam) ? phoneParam : null;
  useEffect(() => {
    if (phone || !linkedPane) return;
    requestFocus(linkedPane);
    const next = new URLSearchParams(searchParams);
    next.delete("c");
    navigate({ pathname: location.pathname, search: next.size ? `?${next}` : "" }, { replace: true });
  }, [linkedPane, location.pathname, navigate, phone, requestFocus, searchParams]);

  /** The fresh composer's conversation, made on demand; concurrent callers share one. */
  const ensureDraftConversation = useCallback(async (): Promise<string> => {
    if (draftOwnerId && state?.open.some((entry) => entry.sessionId === draftOwnerId)) return draftOwnerId;
    // The server picks Helm's model (Settings › Models), with its tier's effort and context.
    creatingRef.current ??= createHelmConversation().finally(() => {
      creatingRef.current = null;
    });
    const conversation = await creatingRef.current;
    setDraftOwnerId(conversation.sessionId);
    setFocusedId(conversation.sessionId);
    setHelmState((previous) => upsertOpen(previous, conversation));
    return conversation.sessionId;
  }, [state?.open, draftOwnerId, setHelmState]);

  const handleNewHelm = useCallback(async () => {
    setActionError(null);
    if (open.length === 0) {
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
  }, [navigate, open.length, phone, readDraft, releaseDraft, restoreDraft, setHelmState, state?.open.length]);

  const handleClose = useCallback(async (conversation: HelmConversation) => {
    setActionError(null);
    setPendingId(conversation.sessionId);
    try {
      if (handsFree.active && handsFree.sessionId === conversation.sessionId) await handsFree.stop();
      queryClient.setQueryData<HelmState>(helmStateQueryKey, await closeHelmConversation(conversation.sessionId));
      if (zoomedId === conversation.sessionId) setZoomedId(null);
      if (draftOwnerId === conversation.sessionId) setDraftOwnerId(null);
      if (phoneZoomedId === conversation.sessionId) navigate("/helm", { replace: true });
    } catch (error) {
      reportError(error);
    } finally {
      setPendingId(null);
    }
  }, [draftOwnerId, handsFree, navigate, phoneZoomedId, queryClient, zoomedId]);

  const handleResume = useCallback(async (conversation: HelmConversation) => {
    setHistoryOpen(false);
    setActionError(null);
    setPendingId(conversation.sessionId);
    try {
      const resumed = await resumeHelmConversation(conversation.sessionId);
      setHelmState((previous) => upsertOpen(previous, resumed));
      setOpenedId(resumed.sessionId);
      if (phone && open.length > 0) navigate(`/helm?c=${encodeURIComponent(resumed.sessionId)}`);
    } catch (error) {
      reportError(error);
    } finally {
      setPendingId(null);
      void refreshHelm();
    }
  }, [navigate, open.length, phone, refreshHelm, setHelmState]);

  const handleKeep = useCallback(async (conversation: HelmConversation, kept: boolean) => {
    setActionError(null);
    try {
      const updated = await setHelmConversationKept(conversation.sessionId, kept);
      const swap = (entry: HelmConversation) => (entry.sessionId === updated.sessionId ? updated : entry);
      setHelmState((previous) => ({
        ...previous,
        current: previous.current ? swap(previous.current) : previous.current,
        open: previous.open.map(swap),
        recent: previous.recent.map(swap),
      }));
    } catch (error) {
      reportError(error);
    }
  }, [setHelmState]);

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
  const newWorkDisabledHint = sendingSuggestion ? "Sending to Helm…" : creating ? "Opening a Helm…" : undefined;

  const welcome = useCallback((target: string | null) => (
    <HelmWelcome
      resumable={target === null ? state?.resumable ?? state?.recent.find((entry) => entry.turnCount > 0) ?? null : null}
      resuming={pendingId !== null}
      disabled={newWorkDisabled}
      pendingSuggestion={pendingSuggestion}
      onResume={(conversation) => void handleResume(conversation)}
      onSuggestion={(prompt) => void handleSuggestion(target, prompt)}
    />
  ), [handleResume, handleSuggestion, newWorkDisabled, pendingId, pendingSuggestion, state?.recent, state?.resumable]);

  const zoomed = zoomedId && grid.some((conversation) => conversation.sessionId === zoomedId) ? zoomedId : null;
  const phoneOverview = phone && open.length > 1 && !phoneZoomedId;

  const renderedIds = useMemo(() => {
    if (phone) return phoneZoomedId ? [phoneZoomedId] : open.length === 1 ? [open[0]!.sessionId] : [];
    return (zoomed ? [zoomed] : grid.map((conversation) => conversation.sessionId));
  }, [grid, open, phone, phoneZoomedId, zoomed]);
  const screenFocusId = phone ? renderedIds[0] ?? null : open.length ? activeId : null;
  const [sheetTarget, setSheetTarget] = useState<PaneSheet | null>(null);
  const targetPane = sheetTarget && renderedIds.includes(sheetTarget.sessionId) ? byId.get(sheetTarget.sessionId) : null;
  const managing = targetPane?.kind === "helm" && !waitingForTarget ? targetPane : null;
  if (sheetTarget && (!managing || (sheetTarget.kind === "card" && !managing.card))) setSheetTarget(null);
  const actionsFor = (conversation: HelmPane) => {
    if (conversation.kind !== "helm") return null;
    const { sessionId, card, turnCount } = conversation;
    const expanded = sheetTarget?.sessionId === sessionId ? sheetTarget.kind : null;
    const cardLabel = card && `View original card: ${card.title}`;
    return <Fragment key={sessionId}>
      {card && turnCount > 0 && (
        <Button variant="ghost" size="sm" title={cardLabel} aria-label={cardLabel} aria-haspopup="dialog"
          aria-expanded={expanded === "card"} className="max-[22rem]:w-10 @max-[24rem]/helm-pane:w-7 @max-[24rem]/helm-pane:px-0"
          onClick={() => setSheetTarget({ kind: "card", sessionId })}>
          <Newspaper size={15} aria-hidden="true" />
          <span className="max-[22rem]:hidden @max-[24rem]/helm-pane:hidden">Card</span>
        </Button>
      )}
      <HelmMonitoring conversation={conversation} expanded={expanded === "triggers"}
        onOpen={(button) => setSheetTarget({ kind: "triggers", sessionId, button })} />
    </Fragment>;
  };
  // Outside the grid so the dialog spans the screen, keyed to the opener rather than focus.
  const paneSheet = managing && (sheetTarget?.kind === "triggers" ? (
    <TriggerSheet key={`triggers:${managing.sessionId}`} manageAll session={{ sessionId: managing.sessionId, summary: paneTitle(managing) }}
      restoreFocusTo={sheetTarget.button} onClose={() => setSheetTarget(null)} />
  ) : managing.card && (
    <Sheet key={`card:${managing.sessionId}`} title="Original card" closeLabel="Close card" bodyClassName="px-5 pt-4" onClose={() => setSheetTarget(null)}>
      <AttachedHelmCard card={managing.card} fresh={false} />
    </Sheet>
  ));

  useEffect(() => {
    if (waitingForTarget) clearHelmScreen();
    else updateHelmScreen({ focusedId: screenFocusId, visibleIds: renderedIds, draftVisible: open.length === 0 });
  }, [open.length, renderedIds, screenFocusId, waitingForTarget]);
  useEffect(() => () => clearHelmScreen(), []);

  function archiveChat(id: string, archive: boolean) {
    setMenuOpen(false);
    setActionError(null);
    if (archive && (byId.get(id)?.handsFree || isActiveVoiceBackgroundJob(props.getVoiceJob(id)))) {
      setActionError("Finish voice input in this chat before archiving it.");
      return;
    }
    props.onArchiveSession(id, archive);
  }
  const headers = usePinnedChatHeaders({ ...props, onArchiveSession: archiveChat }, pinState, open, renderedIds, props.exitingIds);

  // Desktop keys: Alt+number jumps to a Helm, Esc leaves a zoomed one.
  useEffect(() => {
    if (phone || historyOpen || sheetTarget || headers.open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector?.('[aria-modal="true"]')) return;
      if (event.key === "Escape" && zoomedId && !event.altKey && !event.metaKey && !event.ctrlKey) {
        setZoomedId(null);
        return;
      }
      if (!event.altKey || event.metaKey || event.ctrlKey) return;
      const digit = /^Digit([1-9])$/.exec(event.code)?.[1];
      const target = digit ? open[Number(digit) - 1] : undefined;
      if (!target) return;
      event.preventDefault();
      requestFocus(target.sessionId);
    };
    // Closing a sheet on document can reattach this before the same Escape reaches window.
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, phone, historyOpen, headers.open, requestFocus, sheetTarget, zoomedId]);

  // On a phone, another Helm's new reply shows as a banner over the one being read.
  const lastReplies = useRef(new Map<string, string | null>());
  useEffect(() => {
    const previous = lastReplies.current;
    lastReplies.current = new Map(open.map((conversation) => [conversation.sessionId, conversation.lastReplyAt]));
    if (!phoneZoomedId || previous.size === 0) return;
    const fresh = open.find((conversation) => {
      const before = previous.get(conversation.sessionId);
      return conversation.sessionId !== phoneZoomedId && previous.has(conversation.sessionId) && !!conversation.lastReplyAt
        && (!before || Date.parse(conversation.lastReplyAt) > Date.parse(before)) && unread(conversation);
    });
    if (fresh) setBanner(fresh.sessionId);
  }, [open, phoneZoomedId, unread]);
  useEffect(() => {
    if (banner && banner === phoneZoomedId) setBanner(null);
  }, [banner, phoneZoomedId]);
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
    if (sheetTarget || !start || !touch || !phoneZoomedId) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Math.abs(dx) < SWIPE_MIN_PX || Math.abs(dy) > Math.abs(dx) / 2) return;
    const index = open.findIndex((conversation) => conversation.sessionId === phoneZoomedId);
    const next = open[(index + (dx < 0 ? 1 : -1) + open.length) % open.length];
    if (next) navigate(`/helm?c=${encodeURIComponent(next.sessionId)}`, { replace: true });
  };

  const loadError = helmQuery.error?.message ?? pinState.error;
  const errorBar = (actionError || loadError || (handsFree.error && !renderedIds.includes(handsFree.sessionId ?? ""))) && (
    <div role="alert" className={cx(DS.notice.surface, "flex shrink-0 items-start gap-2 border-b px-4 py-2 text-xs text-error")}>
      <span className="min-w-0 flex-1 break-words">
        {actionError ?? loadError ?? handsFree.error}
      </span>
      {(actionError || (!loadError && handsFree.error)) && (
        <button
          type="button"
          onClick={() => {
            setActionError(null);
            handsFree.clearError();
          }}
          aria-label="Dismiss"
          className={cx(DS.button.base, DS.button.size.sm, DS.button.variant.ghost, "hover:bg-error/10")}
        >
          <X size={13} />
        </button>
      )}
    </div>
  );

  if (waitingForTarget) return errorBar || <span role="status" className={cx(DS.text.meta, "m-auto")}>Loading chat…</span>;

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
        warmOnOpen={pinState.ready && (!sessionId || !pins.has(sessionId))}
        focused={options.focused}
        focusRequest={focusRequests[sessionId ?? HELM_DRAFT_COMPOSER_KEY] ?? 0}
        emptyState={conversation?.kind === "chat" ? undefined : welcome(sessionId)}
        onCreateAndSend={draftPane ? onCreateAndSend : undefined}
        ensureSessionId={sessionId ? undefined : ensureDraftConversation}
        onSubmitVoiceCapture={sessionId ? undefined : handleDraftVoiceCapture}
        onMessageSent={handleMessageSent}
        onHandsFreeChange={() => void refreshHelm()}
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
    if (pane?.kind !== "chat") return null;
    const { archived, sessionId } = pane.session;
    const label = archived ? "Unarchive chat" : "Archive and unpin chat";
    const Icon = archived ? ArchiveRestore : Archive;
    const disabled = props.exitingIds.has(sessionId);
    const onClick = () => archiveChat(sessionId, !archived);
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
    <button type="button" disabled={sendingSuggestion} onClick={() => setHistoryOpen(true)} aria-label="Recent conversations" title="Recent conversations" className={HEADER_BUTTON}>
      <History size={15} />
      {history && history.recent.length > 0 && <span className="tabular-nums text-text-faint">{history.recent.length}</span>}
    </button>
  );
  const newButton = (label: string) => (
    <button type="button" onClick={() => void handleNewHelm()} disabled={newWorkDisabled} title="Open another Helm beside these" aria-label={label} className={HEADER_BUTTON}>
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
      onKeep={(conversation, kept) => void handleKeep(conversation, kept)}
      onDelete={(conversation) => void handleDelete(conversation)}
      onClose={() => setHistoryOpen(false)}
    />
  );

  const active = open.filter((pane) => pane.replying || pane.handsFree || pane.triggerActive).length;
  const openSummary = `${open.length} open${active ? ` · ${active} active` : ""}`;
  if (phone) {
    if (phoneOverview) {
      return (
        <div className="flex min-h-0 flex-1 flex-col" data-helm-view="overview">
          <header className="flex min-h-11 shrink-0 items-center gap-1 border-b border-border bg-bg-secondary py-1 pl-4 pr-1.5">
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium text-text-primary">{pins.size ? "Multi-view" : "Helms"}</div>
              <div className="truncate text-xs tabular-nums text-text-muted">{openSummary}</div>
            </div>
            <IconButton label="New Helm" disabled={newWorkDisabled} onClick={() => void handleNewHelm()}>
              {creating ? <StatusIcon kind="working" /> : <Plus size={18} aria-hidden="true" />}
            </IconButton>
            <IconButton label="Recent conversations" onClick={() => setHistoryOpen(true)}><History size={18} aria-hidden="true" /></IconButton>
          </header>
          {errorBar}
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
          {historyPanel}
        </div>
      );
    }

    const shown = phoneZoomedId ? byId.get(phoneZoomedId) ?? null : open[0] ?? null;
    const bannerConversation = banner ? byId.get(banner) : undefined;
    const pinned = !!shown && pins.has(shown.sessionId);
    const conversationTitle = shown ? paneTitle(shown) : helmQuery.isLoading ? "Loading…" : "New Helm";
    const conversationMeta = shown ? paneDetail(shown) : null;
    return (
      <div inert={!!shown && props.exitingIds.has(shown.sessionId)} className="relative flex min-h-0 flex-1 flex-col" data-helm-view={handsFree.active && handsFree.sessionId === shown?.sessionId ? "hands-free" : "chat"} onTouchStart={phoneZoomedId ? onTouchStart : undefined} onTouchEnd={phoneZoomedId ? onTouchEnd : undefined}>
        <header className="flex min-h-11 shrink-0 items-center gap-1 border-b border-border bg-bg-secondary py-1 pl-1.5 pr-1.5">
          {phoneZoomedId ? (
            <IconButton label={pins.size ? "All panes" : "All Helms"} onClick={() => navigate("/helm")}><LayoutGrid size={18} aria-hidden="true" /></IconButton>
          ) : <span className="w-2.5" />}
          {headers.title(shown, <>
            {phoneZoomedId && shown && <IdentitySwatch color={colors.get(shown.sessionId)} size="md" className="mr-1" />}
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium text-text-primary">{pinned && <Pin size={12} fill="currentColor" aria-label="Pinned" className="mr-1 inline" />}{conversationTitle}</div>
              {conversationMeta && <div className="truncate text-xs tabular-nums text-text-muted">{conversationMeta}</div>}
            </div>
            {shown && phoneZoomedId && statusOf(shown) !== "watching" && <HelmStatus status={statusOf(shown)} wordless />}
          </>)}
          {shown && actionsFor(shown)}
          <IconButton label="New Helm" title="Open another Helm. This one stays open." disabled={newWorkDisabled || !shown} onClick={() => void handleNewHelm()}>
            {creating ? <StatusIcon kind="working" /> : <Plus size={18} aria-hidden="true" />}
          </IconButton>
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
        {phoneZoomedId && open.length <= 12 && (
          <div className="flex shrink-0 justify-center gap-1.5 py-1.5" aria-hidden="true">
            {open.map((conversation) => (
              <span key={conversation.sessionId} className={cx("h-1.5 rounded-full transition-all", conversation.sessionId === phoneZoomedId ? "w-4 bg-text-secondary" : "w-1.5 bg-border")} />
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
                setBanner(null);
                navigate(`/helm?c=${encodeURIComponent(bannerConversation.sessionId)}`, { replace: true });
              }}
            >
              <IdentitySwatch color={colors.get(bannerConversation.sessionId)} size="md" />
              <span className="truncate">{conversationLabel(bannerConversation)} replied</span>
            </button>
          </div>
        )}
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
            {archiveAction(shown)}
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
              <span className="flex-1">Recent conversations</span>
              {history && history.recent.length > 0 && <span className={DS.row.trailing}>{history.recent.length}</span>}
            </button>
            {shown?.kind === "helm" && shown.turnCount > 0 && (
              <button type="button" className={DS.menu.item} aria-pressed={shown.kept} onClick={() => void handleKeep(shown, !shown.kept)}>
                <Bookmark size={16} aria-hidden="true" />
                <span className="flex-1">Keep this conversation</span>
                <span className={DS.row.trailing}>{shown.kept ? "On" : "Off"}</span>
              </button>
            )}
            {shown?.kind === "helm" && shown.open && (
              <button
                type="button"
                className={DS.menu.item}
                onClick={() => {
                  setMenuOpen(false);
                  void handleClose(shown);
                }}
              >
                <X size={16} aria-hidden="true" />
                <span className="flex-1">{pinned ? "Close Helm but keep pinned" : "Close this Helm"}</span>
              </button>
            )}
            <div ref={setStatusLineTarget} className="-mx-2 my-1 border-t border-border" />
            <Link to="/helm/memory" className={DS.menu.item} onClick={() => setMenuOpen(false)}>
              <Brain size={16} aria-hidden="true" />What Helm knows
            </Link>
            <Link to="/settings?group=helm" className={DS.menu.item} onClick={() => setMenuOpen(false)}>
              <Settings2 size={16} aria-hidden="true" />Helm settings
            </Link>
          </Sheet>
        )}
        {historyPanel}
        {paneSheet}
        {headers.overlay}
      </div>
    );
  }

  const single = open.length <= 1 ? open[0] ?? null : null;
  const subtitle = open.length > 1
    ? openSummary
    : single ? [paneTitle(single), paneDetail(single)].filter(Boolean).join(" · ") : helmQuery.isLoading ? "Loading…" : "New conversation";

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-helm-view={handsFree.active && renderedIds.includes(handsFree.sessionId ?? "") ? "hands-free" : "chat"}>
      <header className="@container/helm-bar flex shrink-0 items-center gap-1 border-b border-border bg-bg-secondary px-3 py-1.5 sm:px-4">
        <HelmBriefToggle />
        {headers.title(single, <>
          <ShipWheel size={18} aria-hidden="true" className="shrink-0 text-accent" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-semibold leading-tight text-text-primary">Helm</div>
            <div className="truncate text-[11px] leading-tight text-text-muted" title={subtitle}>{subtitle}</div>
          </div>
        </>)}
        {single && actionsFor(single)}
        {single && <PinToggle pinned={pins.has(single.sessionId)} disabled={pinState.disabled} onClick={() => togglePin(single)} />}
        {archiveAction(single)}
        {single?.kind === "helm" && single.turnCount > 0 && (
          <button
            type="button"
            onClick={() => void handleKeep(single, !single.kept)}
            aria-pressed={single.kept}
            aria-label={single.kept ? "Stop keeping this conversation" : "Keep this conversation"}
            title={single.kept ? "Allow automatic archiving" : "Keep in Helm"}
            className={cx(HEADER_BUTTON, single.kept ? cx(DS.button.base, DS.button.size.sm, DS.segmented.option, DS.segmented.selected) : "")}
          >
            <Bookmark size={15} fill={single.kept ? "currentColor" : "none"} />
          </button>
        )}
        {newButton("New Helm")}
        {historyButton}
        {single?.kind === "helm" && single.open && (
          <button type="button" onClick={() => void handleClose(single)} disabled={pendingId === single.sessionId} aria-label="Close this Helm" title={pins.has(single.sessionId) ? "Close this Helm. It stays pinned." : "Close this Helm. It stays in history."} className={HEADER_BUTTON}>
            <X size={15} />
          </button>
        )}
        <Link to="/settings?group=helm" aria-label="Helm settings" title="Helm settings" className={HEADER_BUTTON}>
          <Settings2 size={15} />
        </Link>
      </header>
      {errorBar}
      <HelmReorder panes={open} swap={swap} reset={reset}>
        <div className={cx("group/helm-grid grid min-h-0 flex-1 gap-px bg-border", zoomed ? "grid-cols-1" : helmGridClass(open.length, briefCollapsed))}>
          {/* One array: the draft keeps its key and slot when its send opens a Helm. */}
          {open.length === 0 ? [
            <section key="draft" aria-label="New Helm" className="relative flex min-h-0 min-w-0 flex-col bg-surface-canvas">
              {/* The header's slot, so the chat stays the section's second child either way. */}
              {null}
              {paneFor(null, { focused: true })}
            </section>,
          ] : grid.map((conversation) => {
            const focused = conversation.sessionId === activeId;
            const focusPane = (event: React.SyntheticEvent) => {
              const target = event.target as Element;
              if (target.closest("[data-chat-header], [data-helm-grip]")) return;
              const bar = target.closest("[data-helm-bar]") && !target.closest("button");
              if (bar ? event.type === "click" : event.type !== "click") selectPane(conversation.sessionId);
            };
            const hidden = zoomed !== null && zoomed !== conversation.sessionId;
            return (
              <section
                key={paneKey(conversation)}
                data-helm-slot={conversation.sessionId}
                ref={element => {
                  if (element) mountedPanes.current.set(conversation.sessionId, element);
                  else mountedPanes.current.delete(conversation.sessionId);
                }}
                inert={props.exitingIds.has(conversation.sessionId)}
                aria-label={paneTitle(conversation)}
                onPointerDownCapture={focusPane}
                onFocusCapture={focusPane}
                onClick={focusPane}
                className={cx(
                  "@container/helm-pane relative flex min-h-0 min-w-0 flex-col bg-surface-canvas",
                  hidden && "hidden",
                  conversation === automaticTarget && cx(
                    "after:pointer-events-none after:absolute after:inset-0 after:z-20 after:-outline-offset-3 after:outline-accent",
                    "group-has-[.helm-overflow-row:is(:hover,:focus-visible)]/helm-grid:after:outline-3 group-has-[[data-moving]]/helm-grid:after:hidden",
                  ),
                )}
              >
                {grid.length > 1 && (
                  <HelmPaneHeader
                    renderTitle={headers.title}
                    conversation={conversation}
                    paneActions={!hidden && actionsFor(conversation)}
                    number={numbers.get(conversation.sessionId) ?? 0}
                    color={colors.get(conversation.sessionId)}
                    status={statusOf(conversation)}
                    zoomed={zoomed === conversation.sessionId}
                    focused={focused}
                    closing={pendingId === conversation.sessionId}
                    pinned={pins.has(conversation.sessionId)}
                    pinDisabled={pinState.disabled}
                    archiveAction={archiveAction(conversation)}
                    onPin={() => togglePin(conversation)}
                    onZoom={() => setZoomedId(zoomed === conversation.sessionId ? null : conversation.sessionId)}
                    onKeep={(helm) => void handleKeep(helm, !helm.kept)}
                    onClose={(helm) => void handleClose(helm)}
                  />
                )}
                {paneFor(conversation, { focused, hideStatusLine: !zoomed && grid.length >= 3 })}
              </section>
            );
          })}
          {!zoomed && automaticTarget && (
            <section aria-label="Overflow" className={cx(DS.surface.pane, "@container/helm-pane flex min-h-0 min-w-0 flex-col")}>
              <header className={cx(DS.collection.header, "h-9 shrink-0 gap-2 px-3")}>
                <Layers size={15} aria-hidden="true" className="text-text-secondary" />
                <h2 className={DS.text.sectionTitle}>Overflow</h2>
                <span className={DS.text.meta}>{overflow.length}</span>
              </header>
              <ul className={cx(DS.surface.divided, "min-h-0 flex-1 overflow-y-auto overscroll-contain p-1")}>
                {overflow.map((pane) => {
                  const status = statusOf(pane);
                  return <li key={pane.sessionId} data-helm-slot={pane.sessionId} className="relative rounded-lg">
                    <HelmGrip pane={pane} className="absolute right-1 top-1.5">{onPointerDown => (
                      <button
                        type="button"
                        title={`${paneTitle(pane)} · ${paneSource(pane)} · Drag to any pane`}
                        aria-description={`Replaces ${paneTitle(automaticTarget)}`}
                        onPointerDown={onPointerDown}
                        onClick={() => requestFocus(pane.sessionId)}
                        className={cx(DS.row.stacked, "helm-overflow-row cursor-grab active:cursor-grabbing focus-visible:bg-surface-selected focus-visible:ring-inset")}
                      >
                        <span className="flex min-w-0 items-center gap-2 pr-5">
                          <IdentitySwatch color={colors.get(pane.sessionId)} size="md" />
                          <span className={cx("min-w-0 flex-1 truncate text-text-primary", status === "unread" ? "font-semibold" : "font-medium")}>{paneTitle(pane)}</span>
                          {pins.has(pane.sessionId) && <Pin size={13} fill="currentColor" aria-label="Pinned" className="shrink-0 text-text-secondary" />}
                          <HelmStatus status={status} />
                        </span>
                        <OverflowReply pane={pane} historySignal={props.sessionHistorySignals[pane.sessionId] ?? 0} />
                      </button>
                    )}</HelmGrip>
                  </li>;
                })}
              </ul>
            </section>
          )}
        </div>
      </HelmReorder>
      {historyPanel}
      {paneSheet}
      {headers.overlay}
    </div>
  );
}
