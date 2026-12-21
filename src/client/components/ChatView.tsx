import UserInputQuestionCard from "./UserInputQuestionCard";
import {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useMemo,
  useCallback,
  useContext,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { createPortal } from "react-dom";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  discardUnsentMessage,
  fetchSlashCommands,
  fetchMessagesFast,
  searchBridge,
  warmSession,
  ApiError,
  loginMcpServer,
  fetchSessionContext,
  isSessionResetJobTerminal,
  reportTiming,
  submitElicitationResponse,
  submitShellAuthResponse,
  submitUserInputResponse,
  undoSessionTurn,
  type Attachment,
  type AgentInstruction,
  type BackgroundAgentsSummary,
  type ChatEntry,
  type ChatMessage,
  type ChatMessageAcceptedResponse,
  type ChatMessageDelivery,
  type ElicitationResponseEndpointPayload,
  type ShellAuthResponseEndpointPayload,
  type SlashCommandInfo,
  type ToolCall,
  type UserInputAnswerEndpointPayload,
} from "../api";
import { getCachedChatSnapshot, getLatestEntryActivityTimestamp, keepLoadedEntries, maxActivityTimestamp, replaceHistoryWindow } from "../chat-cache";
import { NO_AGENT_RECORDS, NO_HISTORY, useChatHistoryWindow } from "./chat/useChatHistoryWindow";
import {
  getDistanceFromBottom,
  getMaxScrollTop,
  getSafeScrollTop,
  useChatScroll,
} from "./chat/useChatScroll";
import { scrollerAtRest, ViewportKeeper, type ScrollActivity } from "./chat/TranscriptViewport";
import {
  isTranscriptAtRest,
  isUpwardWheelIntent,
  shouldFillFromTop,
  shouldPrefetchOlderPage,
  shouldShowJumpToLatest,
} from "./chat/transcript-scroll-policy";
import {
  indexUserMessageHistory,
  isAtOrBeforeWatermark,
  mergeUserMessages,
  placeUnsentMessages,
  sameUnsentMessages,
  settlePendingSends,
  type PendingSend,
} from "./chat/user-message-merge";
import type { UnsentMessageView } from "../../shared/unsent-message.js";
import { timeAgo } from "../time";
import type { VoiceBackgroundJob } from "../hooks/useBackgroundVoiceJobs";
import { writeClipboardText } from "../lib/clipboard";
import { haptic } from "../lib/haptics";
import { getAppAbsoluteUrl } from "../lib/app-url";
import { textMatchesSearchQuery } from "../lib/search-text";
import { deriveLiveRunHeaderState } from "../lib/live-run-phase";
import { summarizeAutopilotRuns } from "../lib/autopilot-runs";
import { resolveExternalSessionWorkAction } from "../lib/external-session-work";
import { buildToolCallForest, getActiveToolCallRoots, segmentChatEntries } from "../lib/tool-call-tree";
import { findSupersededProgressBlockIndices, groupActivitySegments, mapLatestAgentBlocks, resolveTurnImageVisuals } from "../lib/chat-activity";
import { describeToolCall, describeToolCallBriefly } from "../lib/tool-presentation";
import {
  attachTranscriptAgents,
  buildAgentPlaceholders,
  describeWaitingOnAgents,
  getWorkingAgents,
  withoutWorkingAgents,
  type AgentAttachmentCache,
} from "../lib/transcript-agents";
import { buildTranscriptAgentDirectory, getTopLevelAgentToolCallId } from "../../shared/transcript-agents.js";
import type { SubmitVoiceCapture } from "../lib/voice-submit-mode";
import { useSessionStream, type LiveReasoningBlock } from "../useSessionStream";
import { useToast } from "../useToast";
import { useOverlayParam } from "../hooks/useOverlayParam";
import { holdPageReload } from "../lib/voice-capture-guard";
import { useMcpStatusSnapshotQuery } from "../hooks/queries/useMcpStatus";
import { useSessionAttachmentsQuery } from "../hooks/queries/useSessionAttachments";
import { useSessionUsageMetricsQuery } from "../hooks/queries/useSessionUsageMetrics";
import { useSettingsQuery } from "../hooks/queries/useSettings";
import useLongPressMenu from "../hooks/useLongPressMenu";
import { queryKeys } from "../queryClient";
import type { Draft } from "../useDrafts";
import { DEFAULT_SEND_MODE, isAutopilot, type SendMode } from "../../shared/send-mode.js";
import type { SessionContextResponse } from "../../shared/session-context.js";
import { isColdCacheCompactCandidate, resolveContextHygieneSettings } from "../../shared/context-hygiene.js";
import type { RunNotice } from "../../shared/session-stream.js";
import type { BridgeSearchResponse } from "../../shared/search.js";
import MessageBubble from "./MessageBubble";
import CompletionCard from "./CompletionCard";
import VerificationCard from "./VerificationCard";
import DocPreviewSheet from "./DocPreviewSheet";
import { BridgeReferenceContext } from "./BridgeReference";
import { docsRoute } from "./docs/docs-model";
import ElicitationCard from "./ElicitationCard";
import ShellAuthCard from "./ShellAuthCard";
import ElicitationCancellationNotice from "./ElicitationCancellationNotice";
import { MessageActionsMenu, type MessageActionMenuTarget } from "./MessageActions";
import VisualArtifactCard from "./VisualArtifactCard";
import SkillLoadedCard from "./SkillLoadedCard";
import AskUserRecordBlock from "./chat/AskUserRecord";
import ActivityBlock from "./chat/ActivityBlock";
import { ChatRunActiveProvider } from "./chat/chat-run-context";
import { TranscriptAgentsProvider, type TranscriptAgentsContextValue } from "./chat/transcript-agents-context";
import CoordinationBlock from "./chat/CoordinationBlock";
import LiveStatusLine from "./chat/LiveStatusLine";
import { useElapsedLabel } from "../hooks/useElapsedLabel";
import { useNow } from "../hooks/useNow";
import AutopilotRunLine from "./chat/AutopilotRunLine";
import { DS, cx } from "../design/tokens";
import { AutopilotIcon, Button, IconButton, Notice } from "../design/primitives";
import ChatInput, { type ComposerTool } from "./ChatInput";
import ChatAttachmentsView from "./ChatAttachmentsView";
import PlanSheet from "./PlanSheet";
import McpStatusBar from "./McpStatusBar";
import ModelComparisonBar from "./ModelComparisonBar";
import ModelComparisonRecord from "./ModelComparisonRecord";
import { TriggerHistoryButton } from "./TriggerSheet";
import { ModelHiddenContext } from "./chat/model-hidden-context";
import { isModelHidden, useModelComparisonQuery } from "../hooks/queries/useModelComparison";
import { recentToolFailures, statusLineHasProblem } from "./mcp-status-display";
import SessionAgentsBar from "./SessionAgentsBar";
import { ArrowDown, ArrowLeft, Check, CircleAlert, CircleSlash, ClipboardList, Copy, MessageSquarePlus, Minimize2, Paperclip, Terminal, X } from "lucide-react";
import { isAnnexSession } from "../../shared/annex.js";
import { useSessionResetJob, useSessionResetJobs } from "../hooks/useSessionResetJobs";
import { HandoffSummaryCard, SessionResetBanner } from "./SessionResetBanner";
import { formatCompactTokens } from "./SessionContextHelpers";
import { LoadingSkeletonRegion, Skeleton, SkeletonText } from "./shared/Skeleton";
import { prefersReducedMotion } from "../lib/motion";
import { isRecord } from "../../shared/is-record.js";

const INITIAL_PAGE_SIZE = 50;
/** Older pages make the server read the whole event log, so fewer, larger pages cost less. */
const OLDER_PAGE_SIZE = 200;
const STREAM_RENDER_INTERVAL_MS = 60;
/** Leading read, then one trailing read per window, so tool-event bursts can't storm the reader. */
const HISTORY_REFRESH_THROTTLE_MS = 250;
/** Most entries a refresh of the newest history re-reads; older loaded ones stay as they are. */
const HISTORY_REFRESH_MAX_LIMIT = 200;
/** A sync faster than this shows no indicator; slower ones get a full-width strip, not a flash. */
const HISTORY_SYNC_INDICATOR_DELAY_MS = 150;
const LIVE_ASSISTANT_ID_PREFIX = "live-assistant-";
const LIVE_STREAMING_MESSAGE_ID = `${LIVE_ASSISTANT_ID_PREFIX}stream`;
function isLiveAssistantKey(key: string | null): boolean {
  return key !== null && key.startsWith(LIVE_ASSISTANT_ID_PREFIX);
}
/** How long attaching to a run's stream may take before the status line calls it reconnecting. */
const RECONNECT_LABEL_DELAY_MS = 600;
/** How long a pause after visible output must last before the status line appears under it. */
const MID_RUN_STATUS_DELAY_MS = 350;
/** Column width (not viewport) where reply actions fit beside the rail; side panels change it. */
const ACTION_GUTTER_MIN_COLUMN_PX = 1024;
const CHAT_RAIL_CLASS = DS.layout.readingColumn;
const SEARCH_MATCH_PAGE_SIZE = 20;

interface PendingCompactSend {
  sessionId: string;
  composerKey: string;
  draft: Draft;
  jobId: string | null;
}

interface ChatViewProps {
  composerKey: string;
  sessionId: string | null;
  hasPlan?: boolean;
  sessionModelSummary?: ReactNode;
  /** Task/context lens control rendered in the chat header bar when not hosted by Helm. */
  contextLens?: ReactNode;
  /** The chat is on a routed model (Copilot Fusion), whose window is the one its last step used. */
  routedModel?: boolean;
  onMessageSent: () => void;
  draft?: Draft | null;
  onDraftChange?: (text: string, attachments?: Attachment[]) => void;
  onDraftClear?: () => void;
  onCreateAndSend?: (
    prompt: string,
    attachments?: Attachment[],
    mode?: SendMode,
    clientMessageId?: string,
    /** Called with the new chat's id before the view moves to it, so this send goes along. */
    onSessionCreated?: (sessionId: string) => void,
  ) => Promise<void>;
  /** Puts a message back in the composer, keeping what is written there. */
  onRestoreDraft?: (draft: { text: string; attachments?: Attachment[] }) => void;
  emptyState?: ReactNode;
  defaultSendMode?: SendMode;
  voiceJob?: VoiceBackgroundJob | null;
  onSubmitVoiceCapture: SubmitVoiceCapture;
  onReviewVoiceJob?: (composerKey: string) => void;
  onClearVoiceJobError?: (composerKey: string) => void;
  onRetryVoiceJobUpload?: (composerKey: string) => void;
  onDiscardVoiceRecording?: (composerKey: string) => void;
  reloadToken?: number;
  /** Incremented when an external source (e.g. a trigger) starts work on this session */
  busySignal?: number;
  /** Incremented when server history was truncated and the loaded window must be replaced. */
  historySignal?: number;
  externallyInUse?: boolean;
  backgroundAgents?: BackgroundAgentsSummary;
  onForkSession?: (sessionId: string, opts?: { toEventId?: string }) => Promise<void> | void;
  onRenderedReadThrough?: (sessionId: string, readThroughActivityAt: string) => void; newWorkDisabled?: boolean; newWorkDisabledHint?: string;
  /** Rendered between the transcript and the composer (the hands-free dock). */
  composerAccessory?: ReactNode;
  /** Hides the composer's record button while something else owns the microphone. */
  hideVoiceInput?: boolean;
  /** A button for the composer's toolbar, beside the record button. */
  composerTool?: ComposerTool;
  composerPlaceholder?: string;
  /** Incremented to move focus into the composer (desktop only). */
  composerFocusRequest?: number;
  /** Focus the composer when the chat opens (desktop only); off when chats share a screen. */
  autoFocusComposer?: boolean;
  /** A pane shown by a saved layout must not resume an idle runtime just to display it. */
  warmOnOpen?: boolean;
  /** Follow the end of the transcript rather than parking at the start of a tall reply. */
  followTail?: boolean;
  /** Owns the page's overlay and message-link parameters; one chat per screen does. */
  urlOwner?: boolean;
  /** Where a host such as Helm's phone menu renders the status line; null hides it. */
  statusLineTarget?: HTMLElement | null;
  /** Whether the status line has a problem, so a host that folds it away can mark its opener. */
  onStatusLineProblemChange?: (problem: boolean) => void;
  /** Called when a header action (Plan or Attachments) is invoked, e.g. to close a host menu. */
  onStatusLineAction?: () => void;
}

const NO_SEARCH_PARAMS = new URLSearchParams();
const IGNORE_OVERLAY_CLOSE = () => undefined;

type OverlayParam = ReturnType<typeof useOverlayParam>;

/** A chat that does not own the page's URL sees its overlays shut and cannot close another's. */
function ownedOverlay(overlay: OverlayParam, owner: boolean): OverlayParam {
  return owner ? overlay : { ...overlay, isOpen: false, value: null, close: IGNORE_OVERLAY_CLOSE };
}

function useThrottledText(value: string, intervalMs: number): string {
  const [displayValue, setDisplayValue] = useState(value);
  const lastUpdateRef = useRef(0);

  useEffect(() => {
    if (value === displayValue) return;
    if (!value || !value.startsWith(displayValue)) {
      lastUpdateRef.current = Date.now();
      setDisplayValue(value);
      return;
    }

    const elapsed = Date.now() - lastUpdateRef.current;
    const delay = Math.max(0, intervalMs - elapsed);
    const timeout = setTimeout(() => {
      lastUpdateRef.current = Date.now();
      setDisplayValue(value);
    }, delay);
    return () => clearTimeout(timeout);
  }, [displayValue, intervalMs, value]);

  return displayValue;
}

function getReasoningShapeKey(blocks: LiveReasoningBlock[]): string {
  return blocks
    .map((block) => `${block.id}:${block.sourceEventId ?? ""}:${block.completedAt ? "done" : "open"}`)
    .join("|");
}

/** Block opens, closes and commits show at once; growing text is batched like streamed replies. */
function useThrottledReasoning(blocks: LiveReasoningBlock[], intervalMs: number): LiveReasoningBlock[] {
  const [displayBlocks, setDisplayBlocks] = useState(blocks);
  const lastUpdateRef = useRef(0);
  const shapeKey = getReasoningShapeKey(blocks);
  const displayShapeKey = getReasoningShapeKey(displayBlocks);

  useEffect(() => {
    if (blocks === displayBlocks) return;
    if (shapeKey !== displayShapeKey) {
      lastUpdateRef.current = Date.now();
      setDisplayBlocks(blocks);
      return;
    }
    const sameText = blocks.every((block, index) => block.content === displayBlocks[index]?.content);
    if (sameText) return;
    const elapsed = Date.now() - lastUpdateRef.current;
    const timeout = setTimeout(() => {
      lastUpdateRef.current = Date.now();
      setDisplayBlocks(blocks);
    }, Math.max(0, intervalMs - elapsed));
    return () => clearTimeout(timeout);
  }, [blocks, displayBlocks, displayShapeKey, intervalMs, shapeKey]);

  return displayBlocks;
}

/** True only once `value` has stayed true for `delayMs`; false again immediately. */
function useSustained(value: boolean, delayMs: number): boolean {
  const [sustained, setSustained] = useState(false);
  useEffect(() => {
    if (!value) {
      setSustained(false);
      return;
    }
    const timeout = setTimeout(() => setSustained(true), delayMs);
    return () => clearTimeout(timeout);
  }, [delayMs, value]);
  return value && sustained;
}

/** Runs `onAdvance` when `counter` rises within one `scope`; a new scope only re-bases it. */
function useCounterAdvance(scope: unknown, counter: number, onAdvance: () => void): void {
  const seenRef = useRef({ scope, counter });
  const onAdvanceRef = useRef(onAdvance);
  onAdvanceRef.current = onAdvance;
  useEffect(() => {
    const seen = seenRef.current;
    seenRef.current = { scope, counter };
    if (seen.scope === scope && counter > seen.counter) onAdvanceRef.current();
  }, [counter, scope]);
}

function isChatMessageEntry(entry: ChatEntry): entry is ChatMessage & { type?: "message" } {
  return !entry.type || entry.type === "message";
}

function isSearchableEntry(entry: ChatEntry) {
  return isChatMessageEntry(entry) || entry.type === "coordination";
}

type FailedOptimisticChatMessage = ChatMessage & {
  id: string;
  delivery: ChatMessageDelivery & { failed: true };
};

/** Shallowest first: live=newest page, tail=finished run's entries, window=all loaded. */
const HISTORY_REACHES = ["live", "tail", "window"] as const;
type HistoryReach = (typeof HISTORY_REACHES)[number];

function deeperReach(a: HistoryReach = "tail", b: HistoryReach = "tail"): HistoryReach {
  return HISTORY_REACHES[Math.max(HISTORY_REACHES.indexOf(a), HISTORY_REACHES.indexOf(b))];
}

/** How a background refresh reconciles the loaded history window with disk. */
interface HistoryRefresh {
  /** "tail" unless said otherwise. */
  reach?: HistoryReach;
  /** Routine refreshes are the steady state of a run; they show no strip and disable no actions. */
  silent?: boolean;
  /** Replace the run's stream even if it looks healthy: it may have died while the tab slept. */
  reconnect?: boolean;
}

/** One disk read: "load" the newest page for a navigation, or a refresh of some reach. */
type HistoryReadMode = "load" | HistoryReach;

/** The open session's disk reads. Replaced on every navigation and inert once it is left. */
interface HistoryReader {
  /** The navigation's own read, behind the loading skeleton. */
  load(): void;
  /** Ask for a background refresh; requests before it starts collapse into one read. */
  refresh(request?: HistoryRefresh): void;
  /** Drop an in-flight visible refresh: its result predates the send about to start a run. */
  abandonVisibleRefresh(): void;
}

const NO_HISTORY_READER: HistoryReader = { load() {}, refresh() {}, abandonVisibleRefresh() {} };
const NO_AGENT_BLOCKS: ReadonlyMap<string, string> = new Map();
const NO_UNSENT_MESSAGES: readonly UnsentMessageView[] = [];
const NO_IDS: ReadonlySet<string> = new Set();

let clientMessageIdCounter = 0;

function createClientMessageId(): string {
  const cryptoRef = (globalThis as { crypto?: Crypto }).crypto;
  if (cryptoRef?.randomUUID) return `client-${cryptoRef.randomUUID()}`;
  clientMessageIdCounter += 1;
  return `client-${Date.now().toString(36)}-${clientMessageIdCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function isFailedOptimisticChatMessage(message: ChatMessage): message is FailedOptimisticChatMessage {
  return typeof message.id === "string" && message.delivery?.failed === true;
}

function createSendingDelivery(mode?: SendMode): ChatMessageDelivery {
  return mode === undefined ? { failed: false } : { failed: false, mode };
}

function haveSameAgentInstructions(
  left: readonly AgentInstruction[] | undefined,
  right: readonly AgentInstruction[] | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((instruction, index) => (
    instruction.kind === right[index]?.kind
    && instruction.content === right[index]?.content
  ));
}

function isLaterTimestamp(candidate: string | undefined, baseline: string | undefined): boolean {
  if (!candidate || !baseline) return false;
  const candidateTime = Date.parse(candidate);
  const baselineTime = Date.parse(baseline);
  return Number.isFinite(candidateTime)
    && Number.isFinite(baselineTime)
    && candidateTime > baselineTime;
}


function getMessageAnchorKey(message: ChatMessage, fallbackIndex: number): string {
  if (message.id) return message.id;
  if (message.turnId) return `turn:${message.turnId}:${message.role}`;
  return `${message.role}:${fallbackIndex}`;
}

const MESSAGE_TOUCH_CONTROL_SELECTOR = "button, input, textarea, select, [contenteditable]:not([contenteditable=\"false\"]), a, img, audio, video";
const MESSAGE_NATIVE_CONTEXT_SELECTOR = MESSAGE_TOUCH_CONTROL_SELECTOR;

function targetMatchesSelector(target: EventTarget | null, selector: string): boolean {
  const candidate = target as { closest?: (value: string) => unknown } | null;
  if (typeof candidate?.closest === "function") {
    return Boolean(candidate.closest(selector));
  }
  const parent = (target as { parentElement?: { closest?: (value: string) => unknown } } | null)?.parentElement;
  return typeof parent?.closest === "function" && Boolean(parent.closest(selector));
}

function browserSelectionIntersects(container: Node): boolean {
  const selection = window.getSelection?.();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0 || !selection.toString().trim()) {
    return false;
  }

  for (let index = 0; index < selection.rangeCount; index += 1) {
    try {
      if (selection.getRangeAt(index).intersectsNode(container)) return true;
    } catch {
      if (container.contains(selection.anchorNode) || container.contains(selection.focusNode)) return true;
    }
  }
  return false;
}

function shouldUseNativeMessageContextMenu(container: Node, target: EventTarget | null): boolean {
  return targetMatchesSelector(target, MESSAGE_NATIVE_CONTEXT_SELECTOR)
    || browserSelectionIntersects(container);
}

function isSameMessageTarget(
  target: MessageActionMenuTarget | null,
  message: ChatMessage,
  anchorKey: string,
): boolean {
  if (!target) return false;
  if (target.message.id || target.message.turnId) return target.key === anchorKey;
  return target.message === message;
}

function safeInternalPath(value: string | null): string | null {
  return value?.startsWith("/") && !value.startsWith("//") ? value : null;
}

function parseNonNegativeInteger(value: string | null): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}


function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbortError(error: unknown): boolean {
  return typeof DOMException !== "undefined" && error instanceof DOMException
    ? error.name === "AbortError"
    : error instanceof Error && error.name === "AbortError";
}

function getCommittedSourceEventIds(entries: ChatEntry[]): Set<string> {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (entry.sourceEventId) ids.add(entry.sourceEventId);
  }
  return ids;
}

function sortPendingRequests<T extends { requestedAt?: string }>(
  requests: T[],
): T[] {
  return requests
    .map((request, index) => {
      const requestedAt = request.requestedAt ? Date.parse(request.requestedAt) : Number.NaN;
      return { request, index, requestedAt };
    })
    .sort((a, b) => {
      const aHasTime = Number.isFinite(a.requestedAt);
      const bHasTime = Number.isFinite(b.requestedAt);
      if (aHasTime && bHasTime && a.requestedAt !== b.requestedAt) {
        return a.requestedAt - b.requestedAt;
      }
      if (aHasTime !== bHasTime) return aHasTime ? -1 : 1;
      return a.index - b.index;
    })
    .map(({ request }) => request);
}





const RUN_NOTICE_LABELS: Record<RunNotice["kind"], string> = {
  stopped: "Stopped",
  interrupted: "Interrupted",
  error: "Run failed",
  command: "Command output",
};

/** A run outcome not in `events.jsonl`, kept outside the transcript so disk stays the authority. */
function RunNoticeCard({ notice, onRetry, retryDisabled, retrying, retryError }: {
  notice: RunNotice;
  onRetry?: () => void;
  retryDisabled?: boolean;
  retrying?: boolean;
  retryError?: string | null;
}) {
  const resume = notice.kind === "interrupted" && !!notice.retryRunId;
  const detail = notice.message ?? notice.content;
  const isError = notice.kind === "error";
  return (
    <div className={CHAT_RAIL_CLASS}>
      <Notice
        tone={isError ? "danger" : notice.kind === "interrupted" ? "warning" : "neutral"}
        icon={isError ? <CircleAlert size={14} /> : notice.kind === "command" ? <Terminal size={14} /> : <CircleSlash size={14} />}
        title={resume ? "Persistent run interrupted" : RUN_NOTICE_LABELS[notice.kind]}
        className="max-w-xl"
      >
        {detail && <div className="mt-0.5 whitespace-pre-wrap text-[13px] leading-relaxed text-text-secondary">{detail}</div>}
        {onRetry && (
          <Button
            variant="secondary"
            className="mt-3"
            disabled={retryDisabled}
            aria-label={resume ? "Resume Persistent run" : "Retry failed response"}
            onClick={onRetry}
          >
            {resume ? (retrying ? "Resuming…" : "Resume") : (retrying ? "Retrying..." : "Retry response")}
          </Button>
        )}
        {retryError && <div role="alert" className="mt-2 text-sm text-text-secondary">{retryError}</div>}
      </Notice>
    </div>
  );
}



export default function ChatView({
  composerKey,
  sessionId,
  hasPlan,
  sessionModelSummary,
  contextLens,
  routedModel = false,
  onMessageSent,
  draft,
  onDraftChange,
  onDraftClear,
  onCreateAndSend,
  onRestoreDraft,
  emptyState,
  defaultSendMode = DEFAULT_SEND_MODE,
  voiceJob,
  onSubmitVoiceCapture,
  onReviewVoiceJob,
  onClearVoiceJobError,
  onRetryVoiceJobUpload,
  onDiscardVoiceRecording,
  reloadToken = 0,
  busySignal = 0,
  historySignal = 0,
  externallyInUse = false,
  backgroundAgents,
  onForkSession,
  onRenderedReadThrough, newWorkDisabled = false, newWorkDisabledHint,
  composerAccessory,
  hideVoiceInput,
  composerTool,
  composerPlaceholder,
  composerFocusRequest,
  statusLineTarget,
  onStatusLineProblemChange,
  onStatusLineAction,
  autoFocusComposer = true,
  warmOnOpen = true,
  followTail = false,
  urlOwner = true,
}: ChatViewProps) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const { data: settings } = useSettingsQuery();
  const [pageSearchParams] = useSearchParams();
  const routeSearchParams = urlOwner ? pageSearchParams : NO_SEARCH_PARAMS;
  const targetSourceEventId = routeSearchParams.get("message");
  const historyOnlyMode = routeSearchParams.get("history") === "1";
  const searchQuery = routeSearchParams.get("search")?.trim() ?? "";
  // A date-limited search passes its range on, so stepping through matches skips the same ones.
  const searchAfter = routeSearchParams.get("searchAfter") ?? "";
  const searchBefore = routeSearchParams.get("searchBefore") ?? "";
  const requestedMatchOffset = parseNonNegativeInteger(routeSearchParams.get("matchOffset"));
  const returnToSearch = safeInternalPath(routeSearchParams.get("from"));
  const historicalMode = Boolean(sessionId && (targetSourceEventId || historyOnlyMode));
  const attachmentsOverlay = ownedOverlay(useOverlayParam("attachments"), urlOwner);
  const showAttachments = Boolean(sessionId && attachmentsOverlay.isOpen);
  const visibleReadThrough = showAttachments ? undefined : onRenderedReadThrough;
  const keepViewportRef = useRef(false);
  const {
    entries, entriesRef, agentRecords, applyAgentRecords, hasMore, firstItemIndex,
    historyFetchedAtRef, sessionIdRef, applyHistory,
  } = useChatHistoryWindow({ sessionId, keepViewportRef, onRenderedReadThrough: visibleReadThrough });
  /** Optimistic sends, in flight or failed; kept out of `entries` so that stays disk-derived. */
  const [pendingSends, setPendingSends] = useState<PendingSend[]>([]);
  /** Messages the agent never got, as the last history read had them. */
  const [unsentMessages, setUnsentMessages] = useState<readonly UnsentMessageView[]>(NO_UNSENT_MESSAGES);
  /** Not-sent messages discarded (or being discarded) or resent here, hidden at once. */
  const [discardedUnsentIds, setDiscardedUnsentIds] = useState<ReadonlySet<string>>(NO_IDS);
  /** Every unsent message history has listed here; one that left the list was resolved. */
  const [listedUnsentIds, setListedUnsentIds] = useState<ReadonlySet<string>>(NO_IDS);
  /** The chat a first send in this view created; its sends come along when the view moves to it. */
  const adoptedDraftSessionRef = useRef<string | null>(null);
  /** Owns `creating` even if history retires `pendingSends` before HTTP settles. */
  const activeCreateSendIdRef = useRef<string | null>(null);
  const [retryingRun, setRetryingRun] = useState(false);
  const [retryRunError, setRetryRunError] = useState<string | null>(null);
  const retryingRunRef = useRef(false);
  const [loading, setLoading] = useState(false);
  const [refreshingHistory, setRefreshingHistory] = useState(false);
  const [warming, setWarming] = useState(false);
  // Changing a layout preference alone must not re-run a read or warm the session.
  const warmOnOpenRef = useRef(warmOnOpen);
  warmOnOpenRef.current = warmOnOpen;
  const planOverlay = ownedOverlay(useOverlayParam("sheet"), urlOwner);
  const docOverlay = ownedOverlay(useOverlayParam("doc"), urlOwner);
  const referenceContext = useContext(BridgeReferenceContext);
  const modelHidden = isModelHidden(useModelComparisonQuery(sessionId).data);
  const docReferenceContext = useMemo(() => ({
    ...referenceContext,
    onOpenDoc: (path: string) => docOverlay.open(path, { replace: docOverlay.isOpen }),
  }), [referenceContext, docOverlay.open, docOverlay.isOpen]);
  const showPlan = planOverlay.isOpen && planOverlay.value === "plan";
  // The agents list is a sheet on a phone, opened the same way so the back button closes it.
  const showAgents = planOverlay.isOpen && planOverlay.value === "agents";
  const openAgentsSheet = useCallback(() => planOverlay.open("agents"), [planOverlay.open]);
  const [creating, setCreating] = useState(false);
  const mcpStatusQuery = useMcpStatusSnapshotQuery(historicalMode ? null : sessionId);
  const sessionAttachmentsQuery = useSessionAttachmentsQuery(sessionId);
  const sessionUsageMetricsQuery = useSessionUsageMetricsQuery(historicalMode ? null : sessionId);
  const sessionCostLoading = Boolean(
    sessionId
    && !historicalMode
    && sessionUsageMetricsQuery.isLoading
    && !sessionUsageMetricsQuery.data,
  );
  const [sessionContext, setSessionContext] = useState<SessionContextResponse | null>(null);
  const [sessionContextError, setSessionContextError] = useState<string | null>(null);
  const [sessionContextLoading, setSessionContextLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [forkingBoundaryEventId, setForkingBoundaryEventId] = useState<string | null>(null);
  const [forkError, setForkError] = useState<string | null>(null);
  const [undoingEventId, setUndoingEventId] = useState<string | null>(null);
  const [undoError, setUndoError] = useState<string | null>(null);
  const [messageMenuTarget, setMessageMenuTarget] = useState<MessageActionMenuTarget | null>(null);
  const [selectingMessageTarget, setSelectingMessageTarget] = useState<MessageActionMenuTarget | null>(null);
  const [copiedMessageKey, setCopiedMessageKey] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [historicalUnavailable, setHistoricalUnavailable] = useState(false);
  const [historicalLoadError, setHistoricalLoadError] = useState<string | null>(null);
  const [historicalHasNewer, setHistoricalHasNewer] = useState(false);
  const [copiedMessageLink, setCopiedMessageLink] = useState(false);
  const [messageLinkCopyError, setMessageLinkCopyError] = useState<string | null>(null);
  const [searchMatchPage, setSearchMatchPage] = useState<{
    ids: string[];
    offset: number;
    total: number;
    coverage: BridgeSearchResponse["coverage"];
  } | null>(null);
  const [searchMatchPageLoading, setSearchMatchPageLoading] = useState(false);
  const [searchMatchPageError, setSearchMatchPageError] = useState<string | null>(null);
  const [slashCommands, setSlashCommands] = useState<SlashCommandInfo[]>([]);
  const [slashCommandsSupported, setSlashCommandsSupported] = useState(false);
  const slashCommandFetchKeyRef = useRef<string | null>(null);
  const {
    bind: bindMessageMenu,
    menu: messageMenu,
    openMenu: openMessageMenu,
    closeMenu,
    isTarget: isMessageLongPressTarget,
  } = useLongPressMenu<string>();

  /** Activity blocks the reader opened or closed by hand; everything else stays collapsed. */
  const [activityExpansion, setActivityExpansion] = useState<Record<string, boolean>>({});
  const liveActivityKeyRef = useRef<string | null>(null);
  /** The run state the last disk read reported; unknown until the first read of a session. */
  const [historyRunBusy, setHistoryRunBusy] = useState<boolean | null>(null);
  // Held in state, not a ref: the root only mounts once there is a session or a draft to show.
  const [chatRoot, setChatRoot] = useState<HTMLDivElement | null>(null);
  const [hasActionGutter, setHasActionGutter] = useState(false);

  useLayoutEffect(() => {
    if (!chatRoot) return;
    const measure = () => setHasActionGutter(chatRoot.clientWidth >= ACTION_GUTTER_MIN_COLUMN_PX);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(chatRoot);
    return () => observer.disconnect();
  }, [chatRoot]);

  useEffect(() => {
    setSelectingMessageTarget(null);
    setActivityExpansion({});
    setHistoryRunBusy(null);
  }, [sessionId]);

  const pendingSendsRef = useRef<PendingSend[]>([]);
  const loadingMoreRef = useRef(false);
  const scrollActivityRef = useRef<ScrollActivity>({ movedAt: 0, touching: false });
  const touchMovedRef = useRef(false);
  const touchCleanupRef = useRef<AbortController | null>(null);
  const viewportKeeperRef = useRef<ViewportKeeper>(null);
  const historyRef = useRef(NO_HISTORY_READER);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sourceMessageElementRefs = useRef(new Map<string, HTMLDivElement>());
  const latestMessageAnchorKeyRef = useRef<string | null>(null);
  const preLiveMessageKeyRef = useRef<string | null>(null);
  const pendingLiveCarryRef = useRef<{
    sessionId: string | null;
    turnInstanceId: string | null;
    mode: "parked" | "ignore";
    priorKey: string | null;
  } | null>(null);
  /** Armed on session navigation so the first painted history lands on the newest reply's top. */
  const pendingInitialAnchorRef = useRef(false);
  const pendingHistoricalAnchorRef = useRef<string | null>(null);
  const docReturnKey = useMemo(() => ["chat-doc-return", composerKey], [composerKey]);
  const openFullDoc = (path: string, hash: string) => {
    const position = captureReadingPosition();
    if (position) queryClient.setQueryData(docReturnKey, position);
    const params = new URLSearchParams(location.search);
    params.delete("doc");
    const search = params.toString();
    const returnTo = `${location.pathname}${search ? `?${search}` : ""}${location.hash}`;
    navigate(docsRoute(path, hash), { replace: true, state: { docsReturnTo: returnTo } });
  };
  const contextRefreshStreamingRef = useRef(false);
  const queuedSendRef = useRef<{
    sessionId: string | null;
    composerKey: string;
    prompt: string;
    attachments?: Attachment[];
    mode?: SendMode;
  } | null>(null);

  useEffect(() => () => {
    if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
  }, []);

  useEffect(() => {
    setHistoricalUnavailable(false);
    setHistoricalLoadError(null);
    setHistoricalHasNewer(false);
    setCopiedMessageLink(false);
    setMessageLinkCopyError(null);
    pendingHistoricalAnchorRef.current = targetSourceEventId;
  }, [sessionId, targetSourceEventId]);

  useEffect(() => {
    if (!historicalMode || !targetSourceEventId || !sessionId || !searchQuery) {
      setSearchMatchPage(null);
      setSearchMatchPageLoading(false);
      setSearchMatchPageError(null);
      return;
    }
    const controller = new AbortController();
    setSearchMatchPageLoading(true);
    setSearchMatchPageError(null);
    void searchBridge({
      q: searchQuery,
      scope: "session",
      sessionId,
      kind: "chat",
      limit: SEARCH_MATCH_PAGE_SIZE,
      offset: requestedMatchOffset,
      ...(searchAfter ? { after: searchAfter } : {}),
      ...(searchBefore ? { before: searchBefore } : {}),
    }, { signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      const hit = result.chats.items[0];
      setSearchMatchPage({
        ids: hit?.matches.map((match) => match.sourceEventId) ?? [],
        offset: requestedMatchOffset,
        total: hit?.matchCount ?? 0,
        coverage: result.coverage,
      });
    }, (reason: unknown) => {
      if (!controller.signal.aborted) {
        setSearchMatchPage(null);
        setSearchMatchPageError(reason instanceof Error ? reason.message : String(reason));
      }
    }).finally(() => {
      if (!controller.signal.aborted) setSearchMatchPageLoading(false);
    });
    return () => controller.abort();
  }, [historicalMode, requestedMatchOffset, searchAfter, searchBefore, searchQuery, sessionId]);

  useEffect(() => {
    setSearchMatchPage(null);
    setSearchMatchPageError(null);
  }, [historicalMode, requestedMatchOffset, searchAfter, searchBefore, searchQuery, sessionId]);

  const refreshMcpObservation = useCallback(() => {
    if (!sessionId) return;
    // Runtime events are refresh hints, not a second writer of connection/readiness state.
    void queryClient.invalidateQueries(
      { queryKey: queryKeys.mcpStatus(sessionId), exact: true },
      { cancelRefetch: false },
    );
  }, [queryClient, sessionId]);

  const {
    streamingContent,
    liveAssistantSegments = [],
    liveReasoning = [],
    pendingUserMessages = [],
    intentText,
    compacting = false,
    compactionStartedAt,
    hold: streamHold = null,
    holdStartedAt,
    liveTools = [],
    liveVisuals = [],
    liveCompletion,
    liveContextBoundaries = [],
    isStreaming,
    streamStatus,
    hadVisibleOutput,
    pendingOrigin,
    runMode,
    customAutopilot,
    runId,
    pendingUserInputs = [],
    pendingElicitations = [],
    pendingShellAuths = [],
    elicitationCancellation,
    runNotice,
    providerRetry,
    historyEpoch,
    contextSummary: streamContextSummary,
    sendMessage,
    retryFailedRun,
    restoreRunNotice,
    abortSession,
    reconnect,
    ensureConnected,
    dropFinishedRunOutput,
    activeTurnId,
    activeTurnInstanceId,
    mainAgentIdle = false,
  } = useSessionStream(historicalMode ? null : sessionId, onMessageSent, onMessageSent, refreshMcpObservation);
  const historyEpochRef = useRef(historyEpoch);
  historyEpochRef.current = historyEpoch;
  const [pendingHandoffSummary, setPendingHandoffSummary] = useState<string | null>(null);
  const { startReset, dismissJob, openSession, jobsById: resetJobs } = useSessionResetJobs();
  const [pendingCompactSend, setPendingCompactSend] = useState<PendingCompactSend | null>(null);
  const compactSendHere = !historicalMode && pendingCompactSend?.sessionId === sessionId
    && pendingCompactSend.composerKey === composerKey;
  const [dismissedCacheExpiry, setDismissedCacheExpiry] = useState<ReadonlyMap<string, string>>(() => new Map());
  const sessionResetJob = useSessionResetJob(historicalMode ? null : sessionId);
  const activeResetJob = sessionResetJob && !isSessionResetJobTerminal(sessionResetJob.status) ? sessionResetJob : null;
  const activeResetMode = activeResetJob?.mode
    ?? (streamHold === "context-compact" ? "compact" : streamHold === "context-handoff" ? "fresh" : null);
  const compactingLocally = compactSendHere && !activeResetJob;
  const isCompacting = compacting
    || streamHold === "context-compact"
    || streamHold === "context-handoff"
    || streamHold === "image-compaction"
    || compactingLocally;
  const [fallbackCompactionStartedAt, setFallbackCompactionStartedAt] = useState<string | null>(null);
  const serverCompactionStartedAt = compacting ? compactionStartedAt : (streamHold ? holdStartedAt : undefined);
  useEffect(() => {
    if (!isCompacting) {
      setFallbackCompactionStartedAt(null);
      return;
    }
    if (!serverCompactionStartedAt) {
      setFallbackCompactionStartedAt((current) => current ?? new Date().toISOString());
    }
  }, [isCompacting, serverCompactionStartedAt]);
  const compactionElapsed = useElapsedLabel(
    serverCompactionStartedAt ?? fallbackCompactionStartedAt ?? undefined,
    isCompacting && !activeResetJob,
  );
  useEffect(() => {
    retryingRunRef.current = false;
    setRetryingRun(false);
    setRetryRunError(null);
    setPendingHandoffSummary(null);
  }, [sessionId]);
  useEffect(() => {
    if (isStreaming) setRetryRunError(null);
  }, [isStreaming]);
  const {
    scrollContainerRef,
    contentRef,
    observeTail,
    modeRef,
    setMode,
    isFollowing,
    parkCandidateKeyRef,
    latestAssistantKeyRef,
    messageElementRefs,
    showJumpToLatest,
    setShowJumpToLatest,
    setScrollTop,
    getMessageTopWithinScroller,
    getThreshold,
    syncScroll,
    landOnAnchor,
    jumpToLatest,
    resumeFollowing,
    detach,
    resetForNavigation,
    processScrollEvent,
  } = useChatScroll({
    followTail,
    disabled: historicalMode || showAttachments,
    isTouching: () => scrollActivityRef.current.touching,
  });
  // A live item leaves the overlay once its source event's entry is in the loaded window.
  const committedSourceEventIds = useMemo(() => getCommittedSourceEventIds(entries), [entries]);
  // Also check the watermark: entries above the loaded window are on disk but not in entries.
  const userMessageHistory = useMemo(
    () => indexUserMessageHistory(entries, unsentMessages),
    [entries, unsentMessages],
  );
  const committedWatermarkMs = userMessageHistory.watermarkMs;
  const isCommittedByWatermark = useCallback(
    (timestamp?: string) => isAtOrBeforeWatermark(timestamp, committedWatermarkMs),
    [committedWatermarkMs],
  );
  const userMessageMerge = useMemo(
    () => mergeUserMessages({ history: userMessageHistory, live: pendingUserMessages, placeholders: pendingSends }),
    [pendingSends, pendingUserMessages, userMessageHistory],
  );
  const uncommittedAssistantSegments = useMemo(
    () => liveAssistantSegments.filter((segment) => {
      // Bridge-native text has no disk counterpart at all, so no watermark applies to it.
      if (segment.bridgeNative) return true;
      if (segment.sourceEventId && committedSourceEventIds.has(segment.sourceEventId)) return false;
      return !isCommittedByWatermark(segment.timestamp);
    }),
    [committedSourceEventIds, isCommittedByWatermark, liveAssistantSegments],
  );
  /** Thinking is saved on its turn's assistant message; hand off by that message id. */
  const committedReasoningMessageIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of entries) {
      if (entry.type === "reasoning" && entry.reasoning.messageEventId) {
        ids.add(entry.reasoning.messageEventId);
      }
    }
    return ids;
  }, [entries]);
  const uncommittedReasoning = useMemo(
    () => liveReasoning.filter((block) => {
      if (!block.content.trim()) return false;
      if (!block.sourceEventId) return true;
      if (committedReasoningMessageIds.has(block.sourceEventId)) return false;
      // The message that persisted this thinking is already in loaded history, or older than it.
      if (committedSourceEventIds.has(block.sourceEventId)) return false;
      return !isCommittedByWatermark(block.committedAt);
    }),
    [committedReasoningMessageIds, committedSourceEventIds, isCommittedByWatermark, liveReasoning],
  );
  /** In-flight tools only — drives the run-status header and the spinner on tool cards. */
  const activeTools = useMemo(
    () => liveTools.filter((tool) => !tool.completedAt),
    [liveTools],
  );
  const liveToolsById = useMemo(
    () => new Map(liveTools.map((tool) => [tool.toolCallId, tool])),
    [liveTools],
  );
  const committedToolCallIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of entries) {
      if (entry.type === "tool") ids.add(entry.toolCall.toolCallId);
    }
    return ids;
  }, [entries]);
  /** Agents report on their launch call, often above the window; don't add those at the bottom. */
  const earlierAgentLaunchIds = useMemo(
    () => new Set(agentRecords.map((agent) => agent.toolCallId)),
    [agentRecords],
  );
  /** Tools disk history has not surfaced at all yet; these append to the overlay. */
  const uncommittedLiveTools = useMemo(
    () => liveTools.filter((tool) => (
      !committedToolCallIds.has(tool.toolCallId)
      && !isCommittedByWatermark(tool.startedAt)
      // The stream saw this call start, or it is not a launch the session's history already has.
      && (tool.startedAt !== undefined || !earlierAgentLaunchIds.has(tool.toolCallId))
    )),
    [committedToolCallIds, earlierAgentLaunchIds, isCommittedByWatermark, liveTools],
  );
  const committedArtifactIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of entries) {
      if (entry.type === "visual") ids.add(entry.visual.artifactId);
    }
    return ids;
  }, [entries]);
  const uncommittedVisuals = useMemo(
    () => liveVisuals.filter((visual) => (
      !committedArtifactIds.has(visual.artifactId) && !isCommittedByWatermark(visual.timestamp)
    )),
    [committedArtifactIds, isCommittedByWatermark, liveVisuals],
  );
  const uncommittedCompletion = useMemo(() => {
    if (!liveCompletion) return null;
    const committed = entries.some((entry) => entry.type === "completion"
      && (!liveCompletion.sourceEventId || entry.sourceEventId === liveCompletion.sourceEventId));
    if (committed || isCommittedByWatermark(liveCompletion.timestamp)) return null;
    return liveCompletion;
  }, [entries, isCommittedByWatermark, liveCompletion]);
  const uncommittedContextBoundaries = useMemo(
    () => liveContextBoundaries.filter((boundary) => {
      if (boundary.sourceEventId && committedSourceEventIds.has(boundary.sourceEventId)) return false;
      const boundaryMs = boundary.timestamp ? Date.parse(boundary.timestamp) : Number.NaN;
      const matchedInHistory = entries.some((entry) => {
        if (entry.type !== "context_boundary" || entry.contextBoundary.kind !== boundary.kind) return false;
        if (boundary.sourceEventId && entry.sourceEventId === boundary.sourceEventId) return true;
        if (Number.isFinite(boundaryMs) && entry.timestamp) {
          const entryMs = Date.parse(entry.timestamp);
          if (Number.isFinite(entryMs) && Math.abs(entryMs - boundaryMs) <= 5_000) return true;
        }
        return !boundary.timestamp
          && entry.contextBoundary.messagesCleared === boundary.messagesCleared
          && entry.contextBoundary.tokensRemoved === boundary.tokensRemoved;
      });
      if (matchedInHistory) return false;
      if (Number.isFinite(boundaryMs) && committedWatermarkMs !== null && boundaryMs < committedWatermarkMs) {
        return false;
      }
      return true;
    }),
    [committedSourceEventIds, committedWatermarkMs, entries, liveContextBoundaries],
  );

  useLayoutEffect(() => {
    if (!sessionId || showAttachments) return;
    let liveReadThrough: string | undefined;
    for (const segment of uncommittedAssistantSegments) {
      liveReadThrough = maxActivityTimestamp(liveReadThrough, segment.timestamp);
    }
    for (const message of userMessageMerge.liveEntries) {
      liveReadThrough = maxActivityTimestamp(liveReadThrough, message.timestamp);
    }
    if (liveReadThrough) onRenderedReadThrough?.(sessionId, liveReadThrough);
  }, [onRenderedReadThrough, sessionId, showAttachments, uncommittedAssistantSegments, userMessageMerge.liveEntries]);

  type ReadingPosition = { scrollTop: number; anchorKey?: string; offset: number };
  const attachmentsScrollRef = useRef<(ReadingPosition & { sessionId: string; stickToBottom: boolean }) | null>(null);
  const wasShowingAttachmentsRef = useRef(showAttachments);
  const lastAttachmentsRefreshSignalRef = useRef<string | null>(null);

  useEffect(() => {
    attachmentsScrollRef.current = null;
    lastAttachmentsRefreshSignalRef.current = null;
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    const signal = `${sessionId}:${historyEpoch}:${liveVisuals.length}:${isStreaming ? "1" : "0"}`;
    const previous = lastAttachmentsRefreshSignalRef.current;
    lastAttachmentsRefreshSignalRef.current = signal;
    if (previous && previous.startsWith(`${sessionId}:`) && previous !== signal) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.sessionAttachments(sessionId), exact: true });
    }
  }, [historyEpoch, isStreaming, liveVisuals.length, queryClient, sessionId]);

  useEffect(() => {
    if (showAttachments && sessionId) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.sessionAttachments(sessionId), exact: true });
    }
  }, [queryClient, sessionId, showAttachments]);

  const captureReadingPosition = useCallback((): ReadingPosition | null => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return null;
    const top = scroller.getBoundingClientRect().top;
    const anchor = [...messageElementRefs.current].find(([, element]) => element.getBoundingClientRect().bottom > top);
    return {
      scrollTop: getSafeScrollTop(scroller),
      anchorKey: anchor?.[0],
      offset: anchor ? anchor[1].getBoundingClientRect().top - top : 0,
    };
  }, [messageElementRefs, scrollContainerRef]);

  const restoreReadingPosition = useCallback((scroller: HTMLElement, saved: ReadingPosition) => {
    const top = saved.anchorKey ? getMessageTopWithinScroller(saved.anchorKey) : null;
    setScrollTop(scroller, top == null ? saved.scrollTop : top - saved.offset);
    const dist = getDistanceFromBottom(scroller);
    const threshold = getThreshold();
    const away = dist > threshold;
    const nextMode = away
      ? { kind: "detached" as const }
      : { kind: "following" as const, ignoreParkKey: null };
    setMode(nextMode);
    setShowJumpToLatest(shouldShowJumpToLatest(nextMode, dist, threshold));
  }, [getMessageTopWithinScroller, getThreshold, setMode, setScrollTop, setShowJumpToLatest]);

  const captureScrollBeforeAttachments = useCallback(() => {
    const position = captureReadingPosition();
    if (sessionId && position) {
      attachmentsScrollRef.current = {
        ...position,
        sessionId,
        stickToBottom: modeRef.current.kind === "following",
      };
    }
  }, [captureReadingPosition, modeRef, sessionId]);

  useLayoutEffect(() => {
    const wasShowing = wasShowingAttachmentsRef.current;
    wasShowingAttachmentsRef.current = showAttachments;
    if (!wasShowing || showAttachments) return;
    const saved = attachmentsScrollRef.current;
    attachmentsScrollRef.current = null;
    const scroller = scrollContainerRef.current;
    if (!saved || saved.sessionId !== sessionId || !scroller) return;
    if (saved.stickToBottom) jumpToLatest(null);
    else restoreReadingPosition(scroller, saved);
  }, [jumpToLatest, restoreReadingPosition, scrollContainerRef, sessionId, showAttachments]);

  useEffect(() => {
    if (!sessionId || historicalMode || loading || creating) {
      setSlashCommands([]);
      setSlashCommandsSupported(false);
      slashCommandFetchKeyRef.current = null;
      return;
    }
    const fetchKey = `${sessionId}:${isStreaming ? "busy" : "idle"}`;
    if (slashCommandFetchKeyRef.current === fetchKey) return;
    slashCommandFetchKeyRef.current = fetchKey;
    let cancelled = false;
    fetchSlashCommands(sessionId)
      .then((result) => {
        if (cancelled) return;
        setSlashCommands(result.commands);
        setSlashCommandsSupported(result.supported);
      })
      .catch(() => {
        if (cancelled) return;
        setSlashCommands([]);
        setSlashCommandsSupported(false);
      });
    return () => {
      cancelled = true;
    };
  }, [creating, historicalMode, isStreaming, loading, sessionId]);

  const refreshMcpStatus = useCallback(async () => {
    if (!sessionId || historicalMode) return;
    await mcpStatusQuery.refetch();
  }, [mcpStatusQuery.refetch, sessionId]);

  const handleMcpAuthenticate = useCallback(async (
    serverName: string,
    options: { forceReauth?: boolean } = {},
  ) => {
    if (!sessionId) throw new Error("Open a session before signing in to an MCP server.");
    const result = await loginMcpServer(sessionId, serverName, options);
    refreshMcpObservation();
    return result;
  }, [sessionId, refreshMcpObservation]);

  const contextRequestSeqRef = useRef(0);
  const contextAbortRef = useRef<AbortController | null>(null);
  const refreshSessionContext = useCallback(async (
    targetSessionId: string,
    options: { background?: boolean } = {},
  ) => {
    const requestSeq = ++contextRequestSeqRef.current;
    contextAbortRef.current?.abort();
    const controller = new AbortController();
    contextAbortRef.current = controller;
    if (!options.background) setSessionContextLoading(true);
    setSessionContextError(null);
    try {
      const nextContext = await fetchSessionContext(targetSessionId, { signal: controller.signal });
      if (requestSeq !== contextRequestSeqRef.current || controller.signal.aborted) return;
      setSessionContext(nextContext);
    } catch (error) {
      if (requestSeq !== contextRequestSeqRef.current || controller.signal.aborted || isAbortError(error)) return;
      setSessionContextError(getErrorMessage(error));
    } finally {
      if (requestSeq === contextRequestSeqRef.current && !controller.signal.aborted) {
        setSessionContextLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!sessionId || historicalMode) {
      contextRequestSeqRef.current += 1;
      contextAbortRef.current?.abort();
      contextAbortRef.current = null;
      contextRefreshStreamingRef.current = false;
      setSessionContext(null);
      setSessionContextError(null);
      setSessionContextLoading(false);
      return;
    }
    setSessionContext(null);
    setSessionContextError(null);
    void refreshSessionContext(sessionId);
    return () => {
      contextRequestSeqRef.current += 1;
      contextAbortRef.current?.abort();
      contextAbortRef.current = null;
    };
  }, [historicalMode, historySignal, refreshSessionContext, reloadToken, sessionId]);

  useEffect(() => {
    const wasStreaming = contextRefreshStreamingRef.current;
    contextRefreshStreamingRef.current = isStreaming;
    if (!sessionId || historicalMode || !wasStreaming || isStreaming) return;
    void refreshSessionContext(sessionId, { background: true });
    void queryClient.invalidateQueries({
      queryKey: queryKeys.sessionUsageMetrics(sessionId),
      exact: true,
    });
  }, [historicalMode, isStreaming, queryClient, refreshSessionContext, sessionId]);

  const handleToggleActivity = useCallback((key: string, expanded: boolean) => {
    setActivityExpansion((current) => ({ ...current, [key]: expanded }));
    // Opening earlier work stops following new output; the block still being written keeps it.
    if (expanded && key !== liveActivityKeyRef.current) detach();
  }, [detach]);

  const handleJumpToLatest = useCallback(() => {
    jumpToLatest();
  }, [jumpToLatest]);

  const handleExitHistoricalMode = useCallback(() => {
    navigate(location.pathname, { replace: true });
  }, [location.pathname, navigate]);

  const handleCopyMessageLink = useCallback(() => {
    if (!targetSourceEventId) return;
    const url = getAppAbsoluteUrl(location.pathname);
    url.searchParams.set("message", targetSourceEventId);
    setMessageLinkCopyError(null);
    void writeClipboardText(url.toString()).then(
      () => setCopiedMessageLink(true),
      (reason: unknown) => setMessageLinkCopyError(reason instanceof Error ? reason.message : String(reason)),
    );
  }, [location.pathname, targetSourceEventId]);

  // Load history when the session, or the saved message being viewed, changes.
  const prevSessionRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const prevSession = prevSessionRef.current;
    prevSessionRef.current = sessionId;
    setForkError(null);
    setUndoError(null);
    setUndoingEventId(null);
    setLoadMoreError(null);
    // A first send that created this chat comes along with the view; anything else stays behind.
    const adoptingDraft = sessionId !== null && adoptedDraftSessionRef.current === sessionId;
    if (!adoptingDraft) {
      adoptedDraftSessionRef.current = null;
      activeCreateSendIdRef.current = null;
      pendingSendsRef.current = [];
      setPendingSends([]);
      setCreating(false);
    }
    if (prevSession !== sessionId) {
      setUnsentMessages(NO_UNSENT_MESSAGES);
      setDiscardedUnsentIds(NO_IDS);
      setListedUnsentIds(NO_IDS);
    }
    resetForNavigation(!historicalMode);
    if (prevSession !== undefined && prevSession !== sessionId) {
      latestMessageAnchorKeyRef.current = null;
      preLiveMessageKeyRef.current = null;
    }
    pendingLiveCarryRef.current = null;
    messageElementRefs.current.clear();
    loadingMoreRef.current = false;
    setLoadingMore(false);
    if (prevSession !== sessionId) {
      // Arm only per navigation; a re-run for the same session must not yank the reading position.
      pendingInitialAnchorRef.current = sessionId !== null && !historicalMode;
    }
    if (!sessionId) {
      applyAgentRecords(NO_AGENT_RECORDS);
      applyHistory([], NO_HISTORY);
      setLoading(false);
      setRefreshingHistory(false);
      setWarming(false);
      return;
    }

    const controller = new AbortController();
    const navigatedAt = performance.now();
    let loadReported = false;
    let readId = 0;
    let visibleRefresh = false;
    const endRead = () => {
      setLoading(false);
      visibleRefresh = false;
      setRefreshingHistory(false);
    };

    // Disk alone orders the committed transcript, so every read replaces what it covers.
    const read = async (
      mode: HistoryReadMode,
      { silent = false, reconnect: replaceStream = false }: HistoryRefresh = {},
    ): Promise<void> => {
      const id = ++readId;
      const superseded = () => controller.signal.aborted || id !== readId;
      if (mode === "load") {
        setLoading(true);
        setWarming(false);
        if (historicalMode) {
          setHistoricalUnavailable(false);
          setHistoricalLoadError(null);
        }
      }
      visibleRefresh = mode !== "load" && !silent;
      setRefreshingHistory(visibleRefresh);
      const loaded = Math.max(INITIAL_PAGE_SIZE, entriesRef.current.length);
      const limit = mode === "window"
        ? loaded
        : mode === "tail" ? Math.min(HISTORY_REFRESH_MAX_LIMIT, loaded) : INITIAL_PAGE_SIZE;
      const noticeEpoch = historyEpochRef.current;
      try {
        const { messages: fetched, runState, runNotice: savedRunNotice, total, warm, lastVisibleActivityAt, startOffset, hasNewer, agents, unsentMessages: fetchedUnsent, pendingHandoffSummary: fetchedHandoffSummary } = await fetchMessagesFast(
          sessionId,
          targetSourceEventId ? { before: 50, after: 50, aroundEventId: targetSourceEventId } : { limit },
        );
        if (superseded()) return;
        if (!historicalMode) {
          setPendingHandoffSummary(fetchedHandoffSummary ?? null);
          const nextUnsent = fetchedUnsent ?? NO_UNSENT_MESSAGES;
          setUnsentMessages((current) => (sameUnsentMessages(current, nextUnsent) ? current : nextUnsent));
          if (nextUnsent.length > 0) {
            setListedUnsentIds((current) => (nextUnsent.every((message) => current.has(message.id))
              ? current
              : new Set([...current, ...nextUnsent.map((message) => message.id)])));
          }
        }
        // Before the entries, so the snapshot cached with them holds the agents they name.
        applyAgentRecords(agents ?? NO_AGENT_RECORDS);
        const windowStart = Math.max(0, total - fetched.length);
        // Reusing already-loaded entry objects spares their rows a render.
        const msgs = mode === "load"
          ? fetched
          : keepLoadedEntries(entriesRef.current, firstItemIndex.current, fetched, windowStart);
        const busy = runState !== "idle";
        setHistoryRunBusy(busy);
        const disk = { ownerSessionId: sessionId, lastVisibleActivityAt: lastVisibleActivityAt ?? null };
        if (historicalMode) {
          const found = !targetSourceEventId || msgs.some((entry) => isSearchableEntry(entry)
            && (entry.sourceEventId === targetSourceEventId || entry.id === targetSourceEventId));
          setHistoricalUnavailable(!found);
          setHistoricalHasNewer(Boolean(hasNewer));
          resetForNavigation(false);
          applyHistory(found ? msgs : [], {
            ...disk,
            firstItemIndex: startOffset ?? windowStart,
            persistSnapshot: false,
            reportReadThrough: false,
          });
        } else if (mode === "live" || mode === "tail") {
          const merged = replaceHistoryWindow(entriesRef.current, firstItemIndex.current, msgs, total);
          // More arrived than this read covers; reach further back rather than show a hole.
          if (merged.hasGap) {
            return await read(mode === "live" ? "tail" : "window", { silent, reconnect: replaceStream });
          }
          applyHistory(merged.entries, { ...disk, firstItemIndex: merged.firstItemIndex, keepViewport: true });
        } else if (mode === "window" && entriesRef.current.length > limit) {
          // An older page went in above while this was read; replacing the window would drop it.
          return await read("window", { silent, reconnect: replaceStream });
        } else {
          applyHistory(msgs, { ...disk, firstItemIndex: windowStart, keepViewport: mode === "window" });
        }
        endRead();
        if (historicalMode) return;
        restoreRunNotice(sessionId, savedRunNotice, noticeEpoch);

        if (!loadReported) {
          // Time from navigation to fresh messages on screen.
          loadReported = true;
          reportTiming("page.sessionLoad", Math.round(performance.now() - navigatedAt), {
            sessionId,
            metadata: { messageCount: msgs.length, warm, busy },
          }).catch(() => {});
        }
        if (busy) {
          if (replaceStream) reconnect(sessionId);
          else ensureConnected(sessionId);
        } else if (!warm && warmOnOpenRef.current) {
          setWarming(true);
          warmSession(sessionId)
            .then(() => {
              if (controller.signal.aborted) return;
              setWarming(false);
              void queryClient.invalidateQueries({
                queryKey: queryKeys.sessionUsageMetrics(sessionId),
                exact: true,
              });
            })
            .catch(() => {
              if (!controller.signal.aborted) setWarming(false);
            });
        }
      } catch (err) {
        if (superseded()) return;
        if (historicalMode) {
          applyHistory([], NO_HISTORY);
          if (targetSourceEventId && err instanceof ApiError && err.status === 404) {
            setHistoricalUnavailable(true);
          } else {
            setHistoricalLoadError(`Could not load this saved message: ${getErrorMessage(err)}`);
          }
        } else if (mode === "load") {
          applyHistory(
            [{ role: "assistant", content: `Error loading history: ${getErrorMessage(err)}` }],
            NO_HISTORY,
          );
        }
        endRead();
      }
    };

    // One read at a time, throttled; requests in between collapse into the next read.
    let queued: HistoryRefresh | null = null;
    let inFlight: Promise<void> | null = null;
    let lastRefreshAt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const start = (mode: HistoryReadMode, request?: HistoryRefresh) => {
      const reading = read(mode, request).finally(() => {
        if (inFlight !== reading) return;
        inFlight = null;
        pump();
      });
      inFlight = reading;
    };
    const pump = () => {
      if (!queued || inFlight || timer != null || controller.signal.aborted) return;
      const wait = lastRefreshAt + HISTORY_REFRESH_THROTTLE_MS - Date.now();
      if (wait > 0) {
        timer = setTimeout(() => {
          timer = null;
          pump();
        }, wait);
        return;
      }
      const request = queued;
      queued = null;
      lastRefreshAt = Date.now();
      start(request.reach ?? "tail", request);
    };
    const reader: HistoryReader = {
      load: () => start("load"),
      refresh: (request = {}) => {
        queued = queued
          ? {
              reach: deeperReach(queued.reach, request.reach),
              silent: queued.silent && request.silent,
              reconnect: queued.reconnect || request.reconnect,
            }
          : request;
        // A read in flight while the tab slept may never return, so waking does not wait for it.
        if (request.reconnect) inFlight = null;
        pump();
      },
      abandonVisibleRefresh: () => {
        if (!visibleRefresh) return;
        readId += 1;
        endRead();
      },
    };
    historyRef.current = reader;

    const cachedSnapshot = historicalMode ? null : getCachedChatSnapshot(queryClient, sessionId);
    if (cachedSnapshot && cachedSnapshot.entries.length > 0) {
      // A cached window paints at once; anything may have changed, so the read covers all of it.
      applyAgentRecords(cachedSnapshot.agents ?? NO_AGENT_RECORDS);
      applyHistory(cachedSnapshot.entries, {
        ownerSessionId: sessionId,
        firstItemIndex: cachedSnapshot.firstItemIndex,
        fetchedAt: cachedSnapshot.fetchedAt,
      });
      setLoading(false);
      setWarming(false);
      reader.refresh({ reach: "window" });
    } else {
      applyAgentRecords(NO_AGENT_RECORDS);
      applyHistory([], NO_HISTORY);
      reader.load();
    }

    // Close plan sheet when switching sessions (close is a stable callback)
    // eslint-disable-next-line react-hooks/exhaustive-deps
    planOverlay.close();

    // Reconnect when the tab wakes from sleep (mobile screen-off, etc.)
    const onVisible = () => {
      if (historicalMode || document.visibilityState !== "visible") return;
      reader.refresh({ silent: true, reconnect: true });
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      controller.abort();
      if (timer != null) clearTimeout(timer);
      historyRef.current = NO_HISTORY_READER;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [
    applyAgentRecords,
    applyHistory,
    // Switching between two drafts changes nothing else here, and must still clear the first.
    composerKey,
    ensureConnected,
    restoreRunNotice,
    historicalMode,
    queryClient,
    reconnect,
    resetForNavigation,
    sessionId,
    targetSourceEventId,
  ]);

  // Reconnect when an external source starts work on this session
  const prevBusySignalRef = useRef(busySignal);
  useEffect(() => {
    prevBusySignalRef.current = busySignal;
  }, [historicalMode, sessionId, targetSourceEventId]);
  useEffect(() => {
    if (historicalMode) {
      prevBusySignalRef.current = busySignal;
      return;
    }
    const prev = prevBusySignalRef.current;
    const action = resolveExternalSessionWorkAction({
      sessionId,
      previousBusySignal: prev,
      nextBusySignal: busySignal,
      isStreaming,
      pendingOrigin,
      isRefreshingHistory: refreshingHistory,
      isLoadingHistory: loading,
      isLoadingOlderMessages: loadingMore,
      isCreatingSession: creating,
    });
    if (action === "defer") {
      return;
    }
    prevBusySignalRef.current = busySignal;
    if (action === "reconnect") historyRef.current.refresh();
  }, [busySignal, creating, historicalMode, isStreaming, loading, loadingMore, pendingOrigin, refreshingHistory, sessionId]);

  // History was truncated (undo, or a trigger replaced its tail): distrust all loaded output.
  useCounterAdvance(sessionId, historySignal, () => {
    if (historicalMode) return;
    dropFinishedRunOutput();
    historyRef.current.refresh({ reach: "window" });
  });
  // Re-read only the newest entries (live while running, tail after); a window read costs more.
  useCounterAdvance(sessionId, historyEpoch, () => {
    if (historicalMode) return;
    historyRef.current.refresh({ silent: true, reach: isStreaming ? "live" : "tail" });
    if (sessionId && !isStreaming) {
      void refreshSessionContext(sessionId, { background: true });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.sessionUsageMetrics(sessionId),
        exact: true,
      });
    }
  });
  // Agent changes outside the streamed run only show in the session list's counts, so reread then.
  const backgroundAgentCounts = backgroundAgents
    ? `${backgroundAgents.running}:${backgroundAgents.idle}:${backgroundAgents.failed}:${backgroundAgents.total}`
    : "";
  const seenBackgroundAgentCountsRef = useRef({ sessionId, counts: backgroundAgentCounts });
  useEffect(() => {
    const seen = seenBackgroundAgentCountsRef.current;
    seenBackgroundAgentCountsRef.current = { sessionId, counts: backgroundAgentCounts };
    if (historicalMode || !sessionId || seen.sessionId !== sessionId || seen.counts === backgroundAgentCounts) return;
    if (!isStreaming) historyRef.current.refresh({ silent: true, reach: "tail" });
  }, [backgroundAgentCounts, historicalMode, isStreaming, sessionId]);

  const [showHistorySync, setShowHistorySync] = useState(false);
  useEffect(() => {
    if (!refreshingHistory) {
      setShowHistorySync(false);
      return;
    }
    const timer = setTimeout(() => setShowHistorySync(true), HISTORY_SYNC_INDICATOR_DELAY_MS);
    return () => clearTimeout(timer);
  }, [refreshingHistory]);

  const shouldKeepViewport = useCallback(
    () => keepViewportRef.current && modeRef.current.kind !== "following",
    [modeRef],
  );
  const shiftTranscript = useCallback((scroller: HTMLElement, delta: number) => {
    setScrollTop(scroller, getSafeScrollTop(scroller) + delta);
  }, [setScrollTop]);
  const transcriptAtRest = useCallback(() => isTranscriptAtRest(scrollActivityRef.current, Date.now()), []);

  const loadOlderMessages = useCallback(async () => {
    const before = firstItemIndex.current;
    if (!sessionId || historicalMode || before <= 0 || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setLoadMoreError(null);
    const requestSessionId = sessionId;
    const isStale = () => sessionIdRef.current !== requestSessionId || firstItemIndex.current !== before;
    try {
      // Ignore its agents: a later read of the newest page may land first and has newer ones.
      const { messages: older, total } = await fetchMessagesFast(requestSessionId, { limit: OLDER_PAGE_SIZE, before });
      await scrollerAtRest(scrollActivityRef.current);
      if (isStale()) return;
      if (total < before) {
        // History shrank under the loaded window, so its indexes no longer line up with disk.
        historyRef.current.refresh({ reach: "window", silent: true });
        return;
      }
      applyHistory([...older, ...entriesRef.current], {
        ownerSessionId: requestSessionId,
        firstItemIndex: before - older.length,
        keepViewport: true,
      });
    } catch (err) {
      if (!isStale()) setLoadMoreError(`Could not load older messages: ${getErrorMessage(err)}`);
    } finally {
      if (sessionIdRef.current === requestSessionId) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [applyHistory, historicalMode, sessionId]);

  const handleLoadOlderClick = useCallback(() => {
    detach();
    void loadOlderMessages();
  }, [detach, loadOlderMessages]);

  // Track bottom-following, and fetch the previous page as the reader heads for the top.
  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    viewportKeeperRef.current?.moved();
    const moved = processScrollEvent();
    if (!moved) return;
    if (!moved.heldOnPark) {
      scrollActivityRef.current.movedAt = Date.now();
      if (scrollActivityRef.current.touching) touchMovedRef.current = true;
    }

    if (shouldPrefetchOlderPage({
      previousScrollTop: moved.previousTop,
      scrollTop: moved.top,
      clientHeight: el.clientHeight,
      loadFailed: Boolean(loadMoreError),
    })) void loadOlderMessages();
  }, [loadMoreError, loadOlderMessages, processScrollEvent, scrollContainerRef]);

  const handleWheel = useCallback((event: ReactWheelEvent<HTMLDivElement>) => {
    const el = scrollContainerRef.current;
    if (!el || historicalMode || showAttachments) return;
    if (modeRef.current.kind === "following" && isUpwardWheelIntent(event, getSafeScrollTop(el))) {
      detach();
    }
  }, [detach, historicalMode, modeRef, scrollContainerRef, showAttachments]);

  const handleTouchStart = useCallback((event: ReactTouchEvent<HTMLDivElement>) => {
    const activity = scrollActivityRef.current;
    activity.touching = true;
    touchMovedRef.current = false;
    touchCleanupRef.current?.abort();
    const lifted = new AbortController();
    touchCleanupRef.current = lifted;
    const onMove = () => {
      touchMovedRef.current = true;
    };
    const onLift = (end: Event) => {
      if (((end as TouchEvent).touches?.length ?? 0) > 0) return;
      lifted.abort();
      if (touchCleanupRef.current === lifted) touchCleanupRef.current = null;
      activity.touching = false;
      activity.movedAt = Date.now();
      // Catch up only on a stationary tap so an iOS swipe/momentum flick is never swallowed.
      if (!touchMovedRef.current && modeRef.current.kind === "following") syncScroll();
    };
    const listenerOptions = { signal: lifted.signal };
    // Listen on target and window so replaced DOM nodes never leave touching stuck true.
    event.target.addEventListener("touchmove", onMove, listenerOptions);
    event.target.addEventListener("touchend", onLift, listenerOptions);
    event.target.addEventListener("touchcancel", onLift, listenerOptions);
    window.addEventListener("touchend", onLift, listenerOptions);
    window.addEventListener("touchcancel", onLift, listenerOptions);
  }, [modeRef, syncScroll]);

  useEffect(() => () => {
    touchCleanupRef.current?.abort();
    touchCleanupRef.current = null;
  }, []);

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || loading || loadMoreError || showAttachments) return;
    if (!shouldFillFromTop({
      clientHeight: el.clientHeight,
      maxScrollTop: getMaxScrollTop(el),
      scrollTop: getSafeScrollTop(el),
    })) return;
    void loadOlderMessages();
  }, [entries, loadMoreError, loadOlderMessages, loading, showAttachments]);

  /** Ref and state move together so sync callers (a double-clicked retry) see the latest state. */
  const updatePendingSends = useCallback((
    updater: (current: PendingSend[]) => PendingSend[],
  ) => {
    const next = updater(pendingSendsRef.current);
    pendingSendsRef.current = next;
    setPendingSends(next);
  }, []);

  /** Unsent messages no longer shown: discarded here, or resent by a send this view holds. */
  const hiddenUnsentIds = useMemo<ReadonlySet<string>>(() => {
    const resent = pendingSends.flatMap((send) => (send.resendOf ? [send.resendOf] : []));
    // Listed once and no longer: resent, discarded or delivered, here or on another device.
    const current = new Set(unsentMessages.map((message) => message.id));
    const resolved = [...listedUnsentIds].filter((id) => !current.has(id));
    if (resent.length === 0 && resolved.length === 0) return discardedUnsentIds;
    return new Set([...discardedUnsentIds, ...resent, ...resolved]);
  }, [discardedUnsentIds, listedUnsentIds, pendingSends, unsentMessages]);

  // Sends in delivery or failed exist only in this page; the server keeps queued ones.
  const hasUndeliveredMessage = pendingSends.some((send) => send.delivery !== undefined && !send.delivery.queued);
  useEffect(() => (hasUndeliveredMessage ? holdPageReload() : undefined), [hasUndeliveredMessage]);

  const updateOptimisticMessageDelivery = useCallback((
    messageId: string,
    ownerSessionId: string | null,
    delivery: ChatMessageDelivery | undefined,
  ) => {
    // Sends belong to the view that holds them: one left behind by moving to another chat is gone.
    if (!pendingSendsRef.current.some((send) => send.id === messageId)) return;
    updatePendingSends((current) => current.map((send) => send.id === messageId
      ? { ...send, delivery }
      : send));
  }, [updatePendingSends]);

  const removeOptimisticMessage = useCallback((
    messageId: string,
    _ownerSessionId: string | null,
  ) => {
    if (!pendingSendsRef.current.some((send) => send.id === messageId)) return;
    updatePendingSends((current) => current.filter((send) => send.id !== messageId));
  }, [updatePendingSends]);

  const deliverOptimisticMessage = useCallback(async (
    messageId: string,
    ownerSessionId: string | null,
    prompt: string,
    attachments: Attachment[] | undefined,
    mode: SendMode | undefined,
    resendOf?: string,
  ) => {
    try {
      let response: ChatMessageAcceptedResponse | void;
      if (ownerSessionId === null) {
        if (!onCreateAndSend) throw new Error("Draft session creation is unavailable.");
        response = await onCreateAndSend(prompt, attachments, mode, messageId, (createdSessionId) => {
          adoptedDraftSessionRef.current = createdSessionId;
        });
      } else if (resendOf) {
        response = await sendMessage(prompt, attachments, mode, messageId, resendOf);
      } else if (mode !== undefined) {
        response = await sendMessage(prompt, attachments, mode, messageId);
      } else {
        response = await sendMessage(prompt, attachments, undefined, messageId);
      }
      if (resendOf) setDiscardedUnsentIds((current) => new Set(current).add(resendOf));
      if (response?.mode === "command") {
        removeOptimisticMessage(messageId, ownerSessionId);
      } else if (response?.mode === "queued") {
        updateOptimisticMessageDelivery(messageId, ownerSessionId, {
          failed: false,
          queued: true,
          ...(mode === undefined ? {} : { mode }),
        });
      } else {
        updateOptimisticMessageDelivery(messageId, ownerSessionId, undefined);
      }
      if (ownerSessionId === null) {
        if (activeCreateSendIdRef.current === messageId) {
          adoptedDraftSessionRef.current = null;
          activeCreateSendIdRef.current = null;
          setCreating(false);
        }
        if (sessionIdRef.current) {
          historyRef.current.refresh({ reach: "window" });
        }
      }
    } catch (error) {
      // A busy chat refuses a new policy with 409 too; that one must show, not count as resent.
      if (resendOf && error instanceof ApiError && error.status === 409
        && (typeof mode !== "object" || (isRecord(error.details) && error.details.reason === "already_resent"))) {
        // Resent or discarded from somewhere else first: that outcome stands.
        removeOptimisticMessage(messageId, ownerSessionId);
        historyRef.current.refresh({ reach: "window" });
        return;
      }
      const errorMessage = getErrorMessage(error).trim() || "Message could not be sent.";
      haptic("error");
      updateOptimisticMessageDelivery(messageId, ownerSessionId, {
        failed: true,
        ...(mode === undefined ? {} : { mode }),
        error: errorMessage,
      });
      // Every new chat has no session id yet, so only the active draft send owns `creating`.
      if (ownerSessionId === null && activeCreateSendIdRef.current === messageId) {
        adoptedDraftSessionRef.current = null;
        activeCreateSendIdRef.current = null;
        setCreating(false);
      }
    }
  }, [onCreateAndSend, removeOptimisticMessage, sendMessage, updateOptimisticMessageDelivery]);

  const handleRetryMessage = useCallback(async (message: FailedOptimisticChatMessage) => {
    const currentSend = pendingSendsRef.current.find((send) => send.id === message.id);
    if (!currentSend || currentSend.delivery?.failed !== true) return;

    const ownerSessionId = sessionId;
    pendingLiveCarryRef.current = null;
    resumeFollowing();
    updateOptimisticMessageDelivery(
      currentSend.id,
      ownerSessionId,
      createSendingDelivery(currentSend.delivery.mode),
    );
    if (ownerSessionId === null) {
      activeCreateSendIdRef.current = currentSend.id;
      setCreating(true);
    }
    await deliverOptimisticMessage(
      currentSend.id,
      ownerSessionId,
      currentSend.content,
      currentSend.attachments,
      currentSend.delivery.mode,
      currentSend.resendOf,
    );
  }, [deliverOptimisticMessage, resumeFollowing, sessionId, updateOptimisticMessageDelivery]);

  /** Sends a not-sent message again as a new message at the end of the chat; the original goes. */
  const handleResendUnsent = useCallback((message: ChatMessage) => {
    const originalId = message.clientMessageId;
    if (!sessionId || !originalId || !message.unsent) return;
    if (pendingSendsRef.current.some((send) => send.resendOf === originalId)) return;
    const storedMode = unsentMessages.find((unsent) => unsent.id === originalId)?.mode;
    const mode = isStreaming && typeof storedMode !== "object"
      ? undefined : storedMode ?? message.agentMode ?? DEFAULT_SEND_MODE;
    const messageId = createClientMessageId();
    historyRef.current.abandonVisibleRefresh();
    pendingLiveCarryRef.current = null;
    resumeFollowing();
    updatePendingSends((current) => [
      ...current,
      {
        id: messageId,
        content: message.content,
        delivery: createSendingDelivery(mode),
        resendOf: originalId,
        ...(message.attachments?.length ? { attachments: message.attachments } : {}),
      },
    ]);
    void deliverOptimisticMessage(messageId, sessionId, message.content, message.attachments, mode, originalId);
  }, [deliverOptimisticMessage, isStreaming, resumeFollowing, sessionId, unsentMessages, updatePendingSends]);

  const handleDiscardUnsent = useCallback(async (message: ChatMessage) => {
    const id = message.clientMessageId;
    if (!sessionId || !id) return;
    setDiscardedUnsentIds((current) => new Set(current).add(id));
    try {
      await discardUnsentMessage(sessionId, id);
      if (sessionIdRef.current !== sessionId) return;
      setUnsentMessages((current) => current.filter((unsent) => unsent.id !== id));
    } catch {
      haptic("error");
      if (sessionIdRef.current !== sessionId) return;
      setDiscardedUnsentIds((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  }, [sessionId]);

  /** Puts a not-sent message back in the composer to change it, and takes it out of the chat. */
  const handleEditUnsent = useCallback((message: ChatMessage) => {
    if (!onRestoreDraft) return;
    onRestoreDraft({
      text: message.content === "(attachment)" ? "" : message.content,
      ...(message.attachments?.length ? { attachments: message.attachments } : {}),
    });
    void handleDiscardUnsent(message);
  }, [handleDiscardUnsent, onRestoreDraft]);

  const { showToast } = useToast();
  const handleStop = useCallback(async () => {
    try {
      await abortSession();
    } catch (error) {
      if (sessionIdRef.current === sessionId) showToast({ tone: "error", title: getErrorMessage(error) });
    }
  }, [abortSession, sessionId, showToast]);

  const handleSend = useCallback(async (prompt: string, attachments?: Attachment[], mode?: SendMode) => {
    // Never queue Stop for a later run, even if history is still loading.
    if (prompt.trim().toLowerCase() === "/stop") {
      onDraftClear?.();
      await handleStop();
      return;
    }
    if (loading) {
      queuedSendRef.current = { sessionId, composerKey, prompt, attachments, mode };
      return;
    }
    if (creating || (isStreaming && !sessionId)) return;

    // Draft mode: create session on first message
    if (!sessionId && onCreateAndSend) {
      const draftMode = mode ?? DEFAULT_SEND_MODE;
      const draftMessageId = createClientMessageId();
      activeCreateSendIdRef.current = draftMessageId;
      pendingLiveCarryRef.current = null;
      resumeFollowing();
      setCreating(true);
      updatePendingSends(() => [{
        id: draftMessageId,
        content: prompt,
        delivery: createSendingDelivery(draftMode),
        ...(attachments?.length ? { attachments } : {}),
      }]);
      await deliverOptimisticMessage(
        draftMessageId,
        null,
        prompt,
        attachments,
        draftMode,
      );
      return;
    }

    if (!sessionId) return;
    onDraftClear?.();
    historyRef.current.abandonVisibleRefresh();
    pendingLiveCarryRef.current = null;
    resumeFollowing();
    const messageMode = isStreaming && typeof mode !== "object" ? undefined : (mode ?? DEFAULT_SEND_MODE);
    const messageId = createClientMessageId();
    updatePendingSends((current) => [
      ...current,
      {
        id: messageId,
        content: prompt,
        delivery: createSendingDelivery(messageMode),
        ...(attachments?.length ? { attachments } : {}),
      },
    ]);
    await deliverOptimisticMessage(messageId, sessionId, prompt, attachments, messageMode);
  }, [
    composerKey,
    creating,
    deliverOptimisticMessage,
    handleStop,
    isStreaming,
    loading,
    onCreateAndSend,
    onDraftClear,
    resumeFollowing,
    sessionId,
    updatePendingSends,
  ]);

  useEffect(() => {
    const queuedSend = queuedSendRef.current;
    if (!queuedSend) return;
    if (loading || creating || (isStreaming && !queuedSend.sessionId)) return;
    if (queuedSend.sessionId !== sessionId || queuedSend.composerKey !== composerKey) {
      queuedSendRef.current = null;
      return;
    }
    queuedSendRef.current = null;
    void handleSend(queuedSend.prompt, queuedSend.attachments, queuedSend.mode);
  }, [composerKey, creating, handleSend, isStreaming, loading, sessionId]);

  const pendingUserInputRequests = useMemo(
    () => sortPendingRequests(pendingUserInputs),
    [pendingUserInputs],
  );
  const pendingElicitationRequests = useMemo(
    () => sortPendingRequests(pendingElicitations),
    [pendingElicitations],
  );
  const pendingShellAuthRequests = useMemo(
    () => sortPendingRequests(pendingShellAuths),
    [pendingShellAuths],
  );
  const hasPendingInteractions = pendingUserInputRequests.length > 0
    || pendingElicitationRequests.length > 0
    || pendingShellAuthRequests.length > 0;

  const handleSubmitUserInput = useCallback(async (
    requestId: string,
    payload: UserInputAnswerEndpointPayload,
  ) => {
    if (!sessionId) throw new Error("Session not available");
    await submitUserInputResponse(sessionId, requestId, payload);
  }, [sessionId]);

  const handleSubmitElicitation = useCallback(async (
    requestId: string,
    payload: ElicitationResponseEndpointPayload,
  ) => {
    if (!sessionId) throw new Error("Session not available");
    await submitElicitationResponse(sessionId, requestId, payload);
  }, [sessionId]);

  const handleSubmitShellAuth = useCallback(async (
    requestId: string,
    payload: ShellAuthResponseEndpointPayload,
  ) => {
    if (!sessionId) throw new Error("Session not available");
    await submitShellAuthResponse(sessionId, requestId, payload);
  }, [sessionId]);

  const activeToolCalls = useMemo<ToolCall[]>(
    () => activeTools.map((tool) => ({
      toolCallId: tool.toolCallId,
      name: tool.name,
      turnId: tool.turnId,
      turnInstanceId: tool.turnInstanceId,
      args: tool.args,
      parentToolCallId: tool.parentToolCallId,
      isSubAgent: tool.isSubAgent,
      agentInstructions: tool.agentInstructions,
      startedAt: tool.startedAt,
      progressText: tool.progressText,
    })),
    [activeTools],
  );
  const displayedStreamingContent = useThrottledText(streamingContent, STREAM_RENDER_INTERVAL_MS);
  const hasStreamingText = displayedStreamingContent.trim().length > 0;
  const displayedReasoning = useThrottledReasoning(uncommittedReasoning, STREAM_RENDER_INTERVAL_MS);
  /** Rendered after committed history, never merged in: only what disk lacks, plus own sends. */
  const liveEntries = useMemo<ChatEntry[]>(() => {
    // A not-sent message discarded or resent here leaves at once, including its live copy.
    const nextEntries: ChatEntry[] = userMessageMerge.liveEntries.filter((entry) => (
      !entry.unsent || !entry.clientMessageId || !hiddenUnsentIds.has(entry.clientMessageId)
    ));
    // Per call: thinking, text, tools. The just-ended turn (read in flight) goes first.
    const endedTurnEntries: ChatEntry[] = [];
    const currentTurnEntries: ChatEntry[] = [];
    const bucketFor = (turnInstanceId?: string) => (
      turnInstanceId && activeTurnInstanceId && turnInstanceId !== activeTurnInstanceId
        ? endedTurnEntries
        : currentTurnEntries
    );
    for (const block of displayedReasoning) {
      bucketFor(block.turnInstanceId).push({
        id: `live-reasoning-${block.id}`,
        type: "reasoning",
        content: block.content,
        ...(block.turnId ? { turnId: block.turnId } : {}),
        ...(block.turnInstanceId ? { turnInstanceId: block.turnInstanceId } : {}),
        ...(block.committedAt ?? block.completedAt
          ? { timestamp: block.committedAt ?? block.completedAt }
          : {}),
        reasoning: {
          ...(block.sourceEventId ? { messageEventId: block.sourceEventId } : {}),
          ...(block.startedAt ? { startedAt: block.startedAt } : {}),
          ...(isStreaming && !block.completedAt ? { streaming: true } : {}),
        },
      });
    }
    for (const segment of uncommittedAssistantSegments) {
      bucketFor(segment.turnInstanceId).push({
        id: `${LIVE_ASSISTANT_ID_PREFIX}${segment.id}`,
        type: "message",
        role: "assistant",
        content: segment.content,
        ...(segment.progressUpdate ? { progressUpdate: true } : {}),
        ...(segment.turnId ? { turnId: segment.turnId } : {}),
        ...(segment.turnInstanceId ? { turnInstanceId: segment.turnInstanceId } : {}),
        ...(segment.timestamp ? { timestamp: segment.timestamp } : {}),
      });
    }
    // Sub-agent calls have their own turn; place them by time vs this turn's text, as disk does.
    let currentTurnTextAt = Number.POSITIVE_INFINITY;
    for (const segment of uncommittedAssistantSegments) {
      if (bucketFor(segment.turnInstanceId) !== currentTurnEntries) continue;
      const at = segment.timestamp ? Date.parse(segment.timestamp) : Number.NaN;
      if (Number.isFinite(at)) currentTurnTextAt = Math.min(currentTurnTextAt, at);
    }
    const agentBucketFor = (startedAt?: string) => {
      const at = startedAt ? Date.parse(startedAt) : Number.NaN;
      return Number.isFinite(at) && at >= currentTurnTextAt ? currentTurnEntries : endedTurnEntries;
    };
    for (const tool of uncommittedLiveTools) {
      (tool.parentToolCallId ? agentBucketFor(tool.startedAt) : bucketFor(tool.turnInstanceId)).push({
        id: `live-tool-${tool.toolCallId}`,
        type: "tool",
        turnId: tool.turnId,
        turnInstanceId: tool.turnInstanceId,
        sourceEventId: tool.sourceEventId,
        toolCall: {
          toolCallId: tool.toolCallId,
          name: tool.name,
          turnId: tool.turnId,
          turnInstanceId: tool.turnInstanceId,
          args: tool.args,
          parentToolCallId: tool.parentToolCallId,
          isSubAgent: tool.isSubAgent,
          agentInstructions: tool.agentInstructions,
          startedAt: tool.startedAt,
          progressText: tool.progressText,
          completedAt: tool.completedAt,
          success: tool.success,
          result: tool.result,
        },
      });
    }
    for (const visual of uncommittedVisuals) {
      bucketFor(visual.turnInstanceId).push({
        id: `live-visual-${visual.artifactId}`,
        type: "visual",
        ...(visual.turnId ? { turnId: visual.turnId } : {}),
        ...(visual.turnInstanceId ? { turnInstanceId: visual.turnInstanceId } : {}),
        visual,
        ...(visual.timestamp ? { timestamp: visual.timestamp } : {}),
      });
    }
    nextEntries.push(...endedTurnEntries, ...currentTurnEntries);
    if (uncommittedCompletion) {
      nextEntries.push({
        id: `live-completion-${uncommittedCompletion.sourceEventId ?? "run"}`,
        type: "completion",
        content: uncommittedCompletion.completion.content,
        completion: uncommittedCompletion.completion,
        ...(uncommittedCompletion.turnId ? { turnId: uncommittedCompletion.turnId } : {}),
        ...(uncommittedCompletion.turnInstanceId
          ? { turnInstanceId: uncommittedCompletion.turnInstanceId }
          : {}),
        ...(uncommittedCompletion.timestamp ? { timestamp: uncommittedCompletion.timestamp } : {}),
      });
    }
    for (const boundary of uncommittedContextBoundaries) {
      nextEntries.push({
        id: boundary.id,
        type: "context_boundary",
        ...(boundary.sourceEventId ? { sourceEventId: boundary.sourceEventId } : {}),
        ...(boundary.timestamp ? { timestamp: boundary.timestamp } : {}),
        contextBoundary: {
          kind: boundary.kind,
          ...(boundary.messagesCleared !== undefined ? { messagesCleared: boundary.messagesCleared } : {}),
          ...(boundary.tokensRemoved !== undefined ? { tokensRemoved: boundary.tokensRemoved } : {}),
        },
      });
    }
    nextEntries.push(...userMessageMerge.placeholderEntries);
    if (isStreaming && hasStreamingText) {
      nextEntries.push({
        id: LIVE_STREAMING_MESSAGE_ID,
        type: "message",
        role: "assistant",
        content: displayedStreamingContent,
        turnId: activeTurnId,
        turnInstanceId: activeTurnInstanceId,
      });
    }
    return nextEntries;
  }, [
    activeTurnId,
    activeTurnInstanceId,
    displayedReasoning,
    displayedStreamingContent,
    hasStreamingText,
    hiddenUnsentIds,
    isStreaming,
    uncommittedAssistantSegments,
    uncommittedCompletion,
    uncommittedContextBoundaries,
    uncommittedLiveTools,
    uncommittedVisuals,
    userMessageMerge,
  ]);

  // Learn each send's saved ids from its live copy, and drop the sends history now holds.
  useEffect(() => {
    const current = pendingSendsRef.current;
    if (settlePendingSends(current, pendingUserMessages, userMessageHistory) === current) return;
    updatePendingSends((latest) => settlePendingSends(latest, pendingUserMessages, userMessageHistory));
  }, [pendingSends, pendingUserMessages, updatePendingSends, userMessageHistory]);
  const committedEntries = useMemo(() => {
    if (liveToolsById.size === 0) return entries;
    return entries.map((entry) => {
      if (entry.type !== "tool") return entry;
      const live = liveToolsById.get(entry.toolCall.toolCallId);
      if (!live) return entry;
      // Disk owns where the tool sits; the stream can only be fresher about its state.
      const gainsResult = live.result !== undefined
        && live.result !== entry.toolCall.result
        && (
          live.isSubAgent === true
            ? (
                entry.toolCall.completedAt === undefined
                || isLaterTimestamp(live.completedAt, entry.toolCall.completedAt)
              )
            : live.completedAt !== undefined && entry.toolCall.completedAt === undefined
        );
      const gainsProgress = !!live.progressText && live.progressText !== entry.toolCall.progressText;
      const gainsCompletion = live.completedAt !== undefined
        && live.completedAt !== entry.toolCall.completedAt;
      const gainsIdentity = live.isSubAgent === true && live.name !== "unknown" && (
        live.name !== entry.toolCall.name
        || entry.toolCall.isSubAgent !== true
      );
      const gainsInstructions = live.agentInstructions !== undefined
        && !haveSameAgentInstructions(live.agentInstructions, entry.toolCall.agentInstructions);
      if (
        !gainsResult
        && !gainsProgress
        && !gainsCompletion
        && !gainsIdentity
        && !gainsInstructions
      ) return entry;
      return {
        ...entry,
        toolCall: {
          ...entry.toolCall,
          ...(gainsProgress ? { progressText: live.progressText } : {}),
          ...(gainsIdentity
            ? { name: live.name, isSubAgent: live.isSubAgent ?? entry.toolCall.isSubAgent }
            : {}),
          ...(gainsInstructions ? { agentInstructions: live.agentInstructions } : {}),
          ...(gainsCompletion
            ? {
                completedAt: live.completedAt,
                success: live.success ?? entry.toolCall.success,
              }
            : {}),
          ...(gainsResult
            ? {
                completedAt: live.completedAt ?? entry.toolCall.completedAt,
                success: live.success ?? entry.toolCall.success,
                result: live.result,
              }
            : {}),
        },
      };
    });
  }, [entries, liveToolsById]);
  /** A step with no end runs only while something can still end it; else it never finished. */
  const runActive = isStreaming
    || creating
    || historyRunBusy !== false
    || (backgroundAgents?.running ?? 0) > 0
    || externallyInUse;
  // The same goes for an agent the records show working.
  const agentDirectory = useMemo(
    () => buildTranscriptAgentDirectory(runActive ? agentRecords : withoutWorkingAgents(agentRecords)),
    [agentRecords, runActive],
  );
  const agentAttachmentCache = useRef<AgentAttachmentCache>(new WeakMap()).current;
  // Messages the agent never got sit where they were sent, among the saved ones.
  const transcriptEntries = useMemo(
    () => placeUnsentMessages(committedEntries, unsentMessages, { hasOlder: hasMore, hidden: hiddenUnsentIds }),
    [committedEntries, hasMore, hiddenUnsentIds, unsentMessages],
  );
  const displayEntries = useMemo(
    () => attachTranscriptAgents(
      liveEntries.length > 0 ? [...transcriptEntries, ...liveEntries] : transcriptEntries,
      agentDirectory,
      agentAttachmentCache,
    ),
    [agentAttachmentCache, agentDirectory, transcriptEntries, liveEntries],
  );
  const mcpStatusState: "loading" | "ready" | "error" | "stale" = !sessionId
    ? "ready"
    : mcpStatusQuery.error
      ? mcpStatusQuery.data === undefined ? "error" : "stale"
      : mcpStatusQuery.data === undefined ? "loading" : "ready";
  const statusLineProblem = useMemo(() => Boolean(onStatusLineProblemChange) && statusLineHasProblem({
    servers: mcpStatusQuery.data?.servers ?? [],
    statusState: mcpStatusState,
    toolReadiness: mcpStatusQuery.data?.toolReadiness ?? undefined,
    toolFailureCount: recentToolFailures(displayEntries).length,
  }), [displayEntries, mcpStatusQuery.data, mcpStatusState, onStatusLineProblemChange]);
  useEffect(() => {
    onStatusLineProblemChange?.(statusLineProblem);
  }, [onStatusLineProblemChange, statusLineProblem]);
  const placeStatusLine = (line: ReactNode) => (statusLineTarget ? createPortal(line, statusLineTarget) : line);
  const { messageAnchorKeys, latestMessageKey, latestMessageRole } = useMemo(() => {
    const keys = new WeakMap<object, string>();
    let key: string | null = null;
    let role: ChatMessage["role"] | null = null;
    for (const [index, entry] of displayEntries.entries()) {
      if (!isChatMessageEntry(entry)) continue;
      key = getMessageAnchorKey(entry, index);
      role = entry.role;
      keys.set(entry, key);
    }
    return { messageAnchorKeys: keys, latestMessageKey: key, latestMessageRole: role };
  }, [displayEntries]);
  useEffect(() => {
    if (!selectingMessageTarget) return;
    const stillVisible = displayEntries.some((entry, index) => (
      isChatMessageEntry(entry)
      && isSameMessageTarget(
        selectingMessageTarget,
        entry,
        messageAnchorKeys.get(entry) ?? getMessageAnchorKey(entry, index),
      )
    ));
    if (!stillVisible) setSelectingMessageTarget(null);
  }, [displayEntries, messageAnchorKeys, selectingMessageTarget]);
  const toolEntries = useMemo(
    () => displayEntries.flatMap((entry) => entry.type === "tool" && entry.toolCall ? [entry.toolCall] : []),
    [displayEntries],
  );
  // A step's agent is usually launched above the loaded window; a stand-in gives the step its row.
  const toolForest = useMemo(
    () => buildToolCallForest([...buildAgentPlaceholders(toolEntries, agentDirectory), ...toolEntries]),
    [agentDirectory, toolEntries],
  );
  const activeToolForest = useMemo(() => buildToolCallForest(activeToolCalls), [activeToolCalls]);
  const activeRootNodes = useMemo(() => getActiveToolCallRoots(activeToolForest.roots), [activeToolForest.roots]);
  const { blocks: renderBlocks, attachedVisualsByMessage, visualsByCanonicalUrl } = useMemo(
    () => resolveTurnImageVisuals(
      groupActivitySegments(segmentChatEntries(displayEntries), {
        includeUnfinishedQuestions: !runActive,
        agents: agentDirectory,
      }),
      { streamingMessageId: LIVE_STREAMING_MESSAGE_ID },
    ),
    [agentDirectory, displayEntries, runActive],
  );
  const supersededProgressBlocks = useMemo(
    () => findSupersededProgressBlockIndices(renderBlocks),
    [renderBlocks],
  );
  // Keeps the old map unless an agent moved stretch, so rows that read it rarely re-render.
  const latestAgentBlocksRef = useRef<ReadonlyMap<string, string>>(NO_AGENT_BLOCKS);
  const latestBlockByAgent = useMemo(() => {
    const latest = mapLatestAgentBlocks(renderBlocks, latestAgentBlocksRef.current);
    latestAgentBlocksRef.current = latest;
    return latest;
  }, [renderBlocks]);
  const transcriptAgents = useMemo<TranscriptAgentsContextValue>(
    () => ({ directory: agentDirectory, latestBlockByAgent }),
    [agentDirectory, latestBlockByAgent],
  );
  /** The main agent stopped but its agents still run: how many it waits on. */
  const waitingOnAgents = useMemo(() => {
    if (!isStreaming || !mainAgentIdle) return undefined;
    const working = getWorkingAgents(agentDirectory);
    return working.length > 0 ? describeWaitingOnAgents(working) : undefined;
  }, [agentDirectory, isStreaming, mainAgentIdle]);
  /** Each agent's newest step in this run, keyed by its launch call; holds still between turns. */
  const agentLatestSteps = useMemo(() => {
    const steps = new Map<string, string>();
    for (const tool of liveTools) {
      if (!tool.parentToolCallId) continue;
      const presentation = describeToolCall(
        tool,
        tool.completedAt ? (tool.success === false ? "failed" : "done") : "running",
      );
      steps.set(
        getTopLevelAgentToolCallId(tool.parentToolCallId, agentDirectory),
        describeToolCallBriefly(presentation),
      );
    }
    return steps;
  }, [agentDirectory, liveTools]);
  /** Loaded step count per agent, for the agents list, so a step shows there as it is taken. */
  const agentLoadedStepCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const agent of agentDirectory.all) {
      const loaded = toolForest.nodesById.get(agent.toolCallId)?.loadedChildCount;
      if (loaded) counts.set(agent.toolCallId, loaded);
    }
    return counts;
  }, [agentDirectory, toolForest]);
  const autopilotRuns = useMemo(() => summarizeAutopilotRuns(renderBlocks), [renderBlocks]);
  /** The last block: the next step lands there, so it shows "still working" between steps. */
  const trailingActivityKey = useMemo(() => {
    const trailing = renderBlocks[renderBlocks.length - 1];
    return trailing?.type === "activity" ? trailing.key : null;
  }, [renderBlocks]);
  const liveActivityKey = isStreaming && !hasStreamingText && !(isCompacting && activeRootNodes.length === 0)
    ? trailingActivityKey
    : null;
  liveActivityKeyRef.current = liveActivityKey;
  const runHeaderState = useMemo(() => deriveLiveRunHeaderState({
    creating,
    isStreaming,
    streamStatus,
    pendingOrigin,
    runMode,
    streamingContent,
    activeTrackCount: activeRootNodes.length,
    intentText,
    hadVisibleOutput,
    compacting,
    hold: streamHold,
    pendingCompactSend: compactingLocally,
  }), [
    creating,
    isStreaming,
    streamStatus,
    pendingOrigin,
    runMode,
    streamingContent,
    activeRootNodes.length,
    intentText,
    hadVisibleOutput,
    compacting,
    streamHold,
    compactingLocally,
  ]);
  // Name reconnecting only when slow, or the status blinks Reconnecting on its way to Thinking.
  const reconnectIsSlow = useSustained(runHeaderState?.phase === "reconnecting", RECONNECT_LABEL_DELAY_MS);
  /** Mid-run gaps after output are usually ms, so wait for a real pause before showing it. */
  const statusLineWanted = Boolean(runHeaderState) && !hasStreamingText && (!liveActivityKey || isCompacting);
  const midRunPause = statusLineWanted && hadVisibleOutput && !isCompacting;
  const midRunPauseSustained = useSustained(midRunPause, MID_RUN_STATUS_DELAY_MS);
  const showStatusLine = statusLineWanted && (!midRunPause || midRunPauseSustained);
  const trailingBlock = renderBlocks[renderBlocks.length - 1];
  const trailingAssistantKey = !followTail
    && !hasPendingInteractions
    && !liveActivityKey
    && trailingBlock?.type === "message"
    && trailingBlock.entry.role === "assistant"
    ? latestMessageKey
    : null;
  const latestAssistantKey = !followTail && latestMessageRole === "assistant" ? latestMessageKey : null;
  parkCandidateKeyRef.current = trailingAssistantKey;
  latestAssistantKeyRef.current = latestAssistantKey;

  // Carry parked/ignored live stream identity onto its disk commit, and unpark on new work.
  useLayoutEffect(() => {
    const previousKey = latestMessageAnchorKeyRef.current;
    latestMessageAnchorKeyRef.current = latestMessageKey;
    const currentMode = modeRef.current;
    const turnId = activeTurnInstanceId ?? null;

    if (previousKey !== latestMessageKey) {
      if (!isLiveAssistantKey(previousKey) && isLiveAssistantKey(latestMessageKey)) {
        preLiveMessageKeyRef.current = previousKey;
      }

      const heldLiveKey = currentMode.kind === "parked" && isLiveAssistantKey(currentMode.anchorKey)
        ? currentMode.anchorKey
        : currentMode.kind === "following" && isLiveAssistantKey(currentMode.ignoreParkKey)
          ? currentMode.ignoreParkKey
          : null;
      if (heldLiveKey !== null && heldLiveKey !== latestMessageKey) {
        const carryMode = currentMode.kind === "parked" ? "parked" : "ignore";
        const isGenuineReplacement = latestMessageRole === "assistant"
          && latestMessageKey !== null
          && latestMessageKey !== preLiveMessageKeyRef.current;
        if (isGenuineReplacement) {
          pendingLiveCarryRef.current = null;
          setMode(carryMode === "parked"
            ? { kind: "parked", anchorKey: latestMessageKey, origin: "live" }
            : { kind: "following", ignoreParkKey: latestMessageKey });
        } else {
          pendingLiveCarryRef.current = {
            sessionId,
            turnInstanceId: turnId,
            mode: carryMode,
            priorKey: latestMessageKey,
          };
        }
        return;
      }

      const carry = pendingLiveCarryRef.current;
      if (carry) {
        const sameContext = carry.sessionId === sessionId
          && (carry.turnInstanceId === null || turnId === null || carry.turnInstanceId === turnId);
        const committedReply = sameContext
          && latestMessageRole === "assistant"
          && latestMessageKey !== null
          && latestMessageKey !== carry.priorKey
          && !isLiveAssistantKey(latestMessageKey);
        if (committedReply) {
          pendingLiveCarryRef.current = null;
          if (carry.mode === "parked") {
            landOnAnchor(latestMessageKey, "live");
          } else {
            setMode({ kind: "following", ignoreParkKey: latestMessageKey });
          }
          return;
        }
        if (!sameContext || isLiveAssistantKey(latestMessageKey) || latestMessageRole === "user") {
          pendingLiveCarryRef.current = null;
        }
      }

      if (previousKey && currentMode.kind === "parked") {
        setMode({ kind: "following", ignoreParkKey: null });
      }
    }

    if (modeRef.current.kind === "parked") {
      const releaseLoadPark = modeRef.current.origin === "load" && (isStreaming || creating);
      if (hasPendingInteractions || releaseLoadPark) {
        setMode({ kind: "following", ignoreParkKey: modeRef.current.anchorKey });
      }
    }
  }, [
    activeTurnInstanceId,
    creating,
    hasPendingInteractions,
    isStreaming,
    landOnAnchor,
    latestMessageKey,
    latestMessageRole,
    modeRef,
    sessionId,
    setMode,
  ]);

  // Land on the newest reply's start once per navigation; `entries` covers cached sessions.
  useLayoutEffect(() => {
    if (!pendingInitialAnchorRef.current || loading) return;
    pendingInitialAnchorRef.current = false;
    const docReturn = queryClient.getQueryData<ReadingPosition>(docReturnKey);
    const scroller = scrollContainerRef.current;
    if (docReturn && scroller) {
      queryClient.removeQueries({ queryKey: docReturnKey, exact: true });
      restoreReadingPosition(scroller, docReturn);
      return;
    }
    const landingKey = !isStreaming && !creating && !hasPendingInteractions ? latestAssistantKey : null;
    landOnAnchor(landingKey);
  }, [
    creating,
    docReturnKey,
    entries,
    hasPendingInteractions,
    isStreaming,
    landOnAnchor,
    latestAssistantKey,
    loading,
    queryClient,
    restoreReadingPosition,
    scrollContainerRef,
  ]);

  // Single pre-paint sync for disk commits, streaming growth, tools, status, and prompts.
  useLayoutEffect(() => {
    keepViewportRef.current = false;
    if (pendingInitialAnchorRef.current || loading || historicalMode || showAttachments) return;
    syncScroll();
  }, [
    activeTools.length,
    displayedReasoning,
    displayedStreamingContent,
    entries,
    hasPendingInteractions,
    historicalMode,
    liveActivityKey,
    liveEntries.length,
    loading,
    pendingElicitationRequests.length,
    pendingShellAuthRequests.length,
    pendingUserInputRequests.length,
    runHeaderState?.phase,
    showAttachments,
    syncScroll,
  ]);

  const handleRetryRun = useCallback(async () => {
    if (!sessionId || !runNotice?.retryRunId || retryingRunRef.current) return;
    const ownerSessionId = sessionId;
    retryingRunRef.current = true;
    setRetryingRun(true);
    setRetryRunError(null);
    pendingLiveCarryRef.current = null;
    resumeFollowing();
    try {
      await retryFailedRun(runNotice.retryRunId);
      if (sessionIdRef.current === ownerSessionId) haptic("light");
    } catch (error) {
      if (sessionIdRef.current !== ownerSessionId) return;
      setRetryRunError(getErrorMessage(error));
      haptic("error");
      if (error instanceof ApiError && error.status === 409) historyRef.current.refresh({ reach: "window" });
    } finally {
      if (sessionIdRef.current === ownerSessionId) {
        retryingRunRef.current = false;
        setRetryingRun(false);
      }
    }
  }, [resumeFollowing, retryFailedRun, runNotice, sessionId]);

  // Pending-only UI; live tools and assistant text render in the normal chat flow.
  const retryNow = useNow(providerRetry?.phase === "waiting");
  const retrySeconds = providerRetry ? Math.max(0, Math.min(5, Math.ceil((Date.parse(providerRetry.retryAt) - retryNow) / 1000))) : 0;
  const providerRetryLabel = providerRetry?.phase === "retrying"
    ? "Retrying response"
    : retrySeconds > 0 ? `Retrying in ${retrySeconds} second${retrySeconds === 1 ? "" : "s"}` : "Preparing retry";

  const pendingContent = useMemo(() => {
    const parts: React.ReactNode[] = [];

    if (isStreaming && providerRetry) {
      parts.push(
        <div key="provider-retry" className={CHAT_RAIL_CLASS}>
          <LiveStatusLine
            label={providerRetryLabel}
            detail="Provider error, retrying once"
            description="Stop cancels the retry. Completed actions are not automatically replayed."
            autopilot={isAutopilot(runMode)}
          />
        </div>,
      );
    } else if (showStatusLine && runHeaderState && !activeResetJob) {
      const attaching = runHeaderState.phase === "reconnecting" && !reconnectIsSlow;
      const compactingPhase = runHeaderState.phase === "compacting";
      const showAutopilot = !attaching && !streamHold && !compactingLocally && isAutopilot(runMode);
      parts.push(
        <div key="run-header" className={CHAT_RAIL_CLASS}>
          {waitingOnAgents && !compactingPhase ? (
            <LiveStatusLine
              label={waitingOnAgents.label}
              detail={waitingOnAgents.detail}
              description="The main agent is waiting for these agents to report back."
              autopilot={showAutopilot}
            />
          ) : (
            <LiveStatusLine
              label={attaching ? "Thinking" : runHeaderState.label}
              detail={compactingPhase ? undefined : (intentText || undefined)}
              elapsed={compactingPhase ? (compactionElapsed ?? undefined) : undefined}
              working={compactingPhase}
              description={attaching ? undefined : `${runHeaderState.title}. ${runHeaderState.detail}`}
              autopilot={showAutopilot}
            />
          )}
        </div>,
      );
    }

    for (const request of pendingUserInputRequests) {
      parts.push(
        <UserInputQuestionCard
          key={`user-input-${request.requestId}`}
          request={request}
          onSubmit={handleSubmitUserInput}
        />,
      );
    }

    for (const request of pendingElicitationRequests) {
      parts.push(
        <ElicitationCard
          key={`elicitation-${request.requestId}`}
          request={request}
          onSubmit={handleSubmitElicitation}
        />,
      );
    }

    for (const request of pendingShellAuthRequests) {
      parts.push(
        <ShellAuthCard
          key={`shell-auth-${request.requestId}`}
          request={request}
          onSubmit={handleSubmitShellAuth}
        />,
      );
    }

    if (elicitationCancellation) {
      parts.push(
        <ElicitationCancellationNotice
          key={`elicitation-canceled-${elicitationCancellation.requestId}`}
          notice={elicitationCancellation}
        />,
      );
    }

    if (runNotice) {
      parts.push(<RunNoticeCard
        key={`run-notice-${runNotice.kind}`}
        notice={runNotice}
        onRetry={runNotice.retryRunId && !historicalMode && sessionId
          ? () => { void handleRetryRun(); }
          : undefined}
        retryDisabled={newWorkDisabled || externallyInUse || loading || warming || isStreaming || historyRunBusy || retryingRun}
        retrying={retryingRun}
        retryError={retryRunError}
      />);
    } else if (retryRunError) {
      parts.push(<Notice key="retry-error" tone="danger" title="Could not retry" role="alert">{retryRunError}</Notice>);
    }

    if (parts.length === 0) return null;
    return <div className="space-y-3 pb-4">{parts}</div>;
  }, [
    handleSubmitElicitation,
    handleSubmitShellAuth,
    handleSubmitUserInput,
    handleRetryRun,
    historicalMode,
    sessionId,
    newWorkDisabled,
    externallyInUse,
    loading,
    warming,
    isStreaming,
    historyRunBusy,
    retryingRun,
    retryRunError,
    elicitationCancellation,
    intentText,
    pendingElicitationRequests,
    pendingShellAuthRequests,
    pendingUserInputRequests,
    reconnectIsSlow,
    runHeaderState,
    runMode,
    runNotice,
    providerRetry,
    providerRetryLabel,
    showStatusLine,
    waitingOnAgents,
    activeResetJob,
    compactingLocally,
    compactionElapsed,
    streamHold,
  ]);

  const isDraft = !sessionId && !!onCreateAndSend;
  const cachedHistoryAt = historyFetchedAtRef.current;
  const historySyncDetail = showHistorySync && cachedHistoryAt && Date.now() - cachedHistoryAt >= 60_000
    ? `Showing messages from ${timeAgo(new Date(cachedHistoryAt).toISOString())} while checking for new ones`
    : "Showing cached messages while checking for new ones";
  const composerDisabled = newWorkDisabled || warming || loading || creating || Boolean(undoingEventId)
    || Boolean(activeResetMode) || compactSendHere;
  const composerDisabledHint = newWorkDisabled
    ? newWorkDisabledHint
    : activeResetMode === "compact" || compactSendHere
      ? "Compacting context…"
      : activeResetMode === "fresh"
        ? "Summarizing for new chat…"
        : loading
          ? "Loading history…"
          : creating
            ? "Starting chat…"
            : warming
              ? "Reconnecting…"
              : undoingEventId
                ? "Undoing chat history…"
                : undefined;
  const forkFromHereDisabled = loading
    || isStreaming
    || creating
    || warming
    || refreshingHistory
    || Boolean(undoingEventId);
  const handleForkFromHere = useCallback(async (message: ChatMessage) => {
    if (!sessionId || !onForkSession || !message.forkBoundaryEventId) return;
    setForkError(null);
    setForkingBoundaryEventId(message.forkBoundaryEventId);
    try {
      await onForkSession(sessionId, { toEventId: message.forkBoundaryEventId });
    } catch (err) {
      console.error("Failed to fork session from message:", err);
      setForkError(`Fork failed: ${getErrorMessage(err)}`);
    } finally {
      setForkingBoundaryEventId((current) =>
        current === message.forkBoundaryEventId ? null : current,
      );
    }
  }, [onForkSession, sessionId]);

  const closeMessageMenu = useCallback(() => {
    closeMenu();
    setMessageMenuTarget(null);
  }, [closeMenu]);

  const openMessageActionsMenu = useCallback((x: number, y: number, key: string, message: ChatMessage) => {
    setMessageMenuTarget({ key, message });
    openMessageMenu(x, y, key);
  }, [openMessageMenu]);

  const handleCopySpecificMessage = useCallback((key: string, message: ChatMessage) => {
    void writeClipboardText(message.content).then(() => {
      setCopiedMessageKey(key);
      if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = setTimeout(() => {
        setCopiedMessageKey((current) => (current === key ? null : current));
      }, 1_800);
    }).catch((err) => {
      console.error("Failed to copy message:", err);
    });
  }, []);
  /** One shared object, so a bubble re-renders only when its message changes. */
  const messageActions = useMemo(
    () => ({ onCopy: handleCopySpecificMessage, onOpenMenu: openMessageActionsMenu }),
    [handleCopySpecificMessage, openMessageActionsMenu],
  );

  const handleCopyMessage = useCallback(() => {
    const target = messageMenuTarget;
    if (!target) return;
    closeMessageMenu();
    handleCopySpecificMessage(target.key, target.message);
  }, [closeMessageMenu, handleCopySpecificMessage, messageMenuTarget]);

  const handleSelectMessageText = useCallback(() => {
    const target = messageMenuTarget;
    if (!target) return;
    closeMessageMenu();
    window.getSelection?.()?.removeAllRanges();
    setSelectingMessageTarget(target);
  }, [closeMessageMenu, messageMenuTarget]);

  const handleFinishSelectingMessageText = useCallback(() => {
    window.getSelection?.()?.removeAllRanges();
    setSelectingMessageTarget(null);
  }, []);

  const handleForkMessageMenu = useCallback(() => {
    const target = messageMenuTarget;
    if (!target) return;
    closeMessageMenu();
    void handleForkFromHere(target.message);
  }, [closeMessageMenu, handleForkFromHere, messageMenuTarget]);

  const handleUndoFromHere = useCallback(async (message: ChatMessage) => {
    if (!sessionId || !message.undoEventId) return;
    const confirmed = window.confirm(
      // copy-ok: what undo cannot reverse
      "Undo this turn and every later turn?\n\n"
      // copy-ok: what undo cannot reverse
      + "This removes chat history from this point. It does not reverse files, commands, tasks, docs, browser actions, or other external side effects.",
    );
    if (!confirmed) return;

    const targetSessionId = sessionId;
    const undoEventId = message.undoEventId;
    setUndoError(null);
    setUndoingEventId(undoEventId);
    try {
      await undoSessionTurn(targetSessionId, undoEventId);
      if (sessionIdRef.current !== targetSessionId) return;
      // A turn that just ran is on screen twice over: as history, and as what its run left behind.
      dropFinishedRunOutput();
      const boundaryIndex = entriesRef.current.findIndex(
        (entry) => isChatMessageEntry(entry) && entry.undoEventId === undoEventId,
      );
      if (boundaryIndex >= 0) {
        const nextEntries = entriesRef.current.slice(0, boundaryIndex);
        applyHistory(nextEntries, {
          lastVisibleActivityAt: getLatestEntryActivityTimestamp(nextEntries) ?? null,
        });
      }
      historyRef.current.refresh({ reach: "window" });
    } catch (error) {
      console.error("Failed to undo chat turn:", error);
      setUndoError(`Undo failed: ${getErrorMessage(error)}`);
    } finally {
      setUndoingEventId((current) => current === undoEventId ? null : current);
    }
  }, [applyHistory, dropFinishedRunOutput, sessionId]);

  const handleEditUnsentMenu = useCallback(() => {
    const target = messageMenuTarget;
    if (!target) return;
    closeMessageMenu();
    handleEditUnsent(target.message);
  }, [closeMessageMenu, handleEditUnsent, messageMenuTarget]);

  const handleDiscardUnsentMenu = useCallback(() => {
    const target = messageMenuTarget;
    if (!target) return;
    closeMessageMenu();
    void handleDiscardUnsent(target.message);
  }, [closeMessageMenu, handleDiscardUnsent, messageMenuTarget]);

  const handleUndoMessageMenu = useCallback(() => {
    const target = messageMenuTarget;
    if (!target) return;
    closeMessageMenu();
    void handleUndoFromHere(target.message);
  }, [closeMessageMenu, handleUndoFromHere, messageMenuTarget]);

  const historicalMatchIds = useMemo(() => {
    if (!historicalMode || !searchQuery) return [];
    const afterTime = searchAfter ? Date.parse(searchAfter) : undefined;
    const beforeTime = searchBefore ? Date.parse(searchBefore) : undefined;
    return displayEntries.flatMap((entry) => {
      if (!isSearchableEntry(entry) || !textMatchesSearchQuery(entry.content, searchQuery)) return [];
      if (afterTime !== undefined || beforeTime !== undefined) {
        const time = Date.parse(entry.timestamp ?? "");
        if (!Number.isFinite(time) || (afterTime !== undefined && time < afterTime) || (beforeTime !== undefined && time >= beforeTime)) return [];
      }
      const sourceId = entry.sourceEventId ?? entry.id;
      return sourceId ? [sourceId] : [];
    });
  }, [displayEntries, historicalMode, searchAfter, searchBefore, searchQuery]);
  const activeSearchMatchPage = searchMatchPage?.ids.includes(targetSourceEventId ?? "")
    ? searchMatchPage
    : null;
  const navigableMatchIds = activeSearchMatchPage
    ? activeSearchMatchPage.ids
    : historicalMatchIds;
  const navigableMatchOffset = activeSearchMatchPage
    ? activeSearchMatchPage.offset
    : 0;
  const navigableMatchTotal = activeSearchMatchPage
    ? activeSearchMatchPage.total
    : navigableMatchIds.length;
  const matchCoveragePartial = activeSearchMatchPage && (
    activeSearchMatchPage.coverage.state !== "ready"
    || activeSearchMatchPage.coverage.errors.length > 0
  );
  const historicalMatchIndex = targetSourceEventId
    ? navigableMatchIds.indexOf(targetSourceEventId)
    : -1;
  const scrollToSourceMessage = useCallback((sourceEventId: string) => {
    const node = sourceMessageElementRefs.current.get(sourceEventId);
    node?.scrollIntoView?.({ block: "center", behavior: prefersReducedMotion() ? "auto" : "smooth" });
  }, []);
  const moveHistoricalMatch = useCallback(async (direction: -1 | 1) => {
    if (!sessionId || navigableMatchIds.length === 0) return;
    const currentIndex = Math.max(0, historicalMatchIndex);
    const nextIndex = currentIndex + direction;
    let nextId = navigableMatchIds[nextIndex];
    let nextOffset = navigableMatchOffset;
    if (!nextId && searchMatchPage && searchQuery) {
      const adjacentOffset = direction > 0
        ? searchMatchPage.offset + searchMatchPage.ids.length
        : Math.max(0, searchMatchPage.offset - SEARCH_MATCH_PAGE_SIZE);
      const hasAdjacentPage = direction > 0
        ? adjacentOffset < searchMatchPage.total
        : searchMatchPage.offset > 0;
      if (!hasAdjacentPage) return;
      setSearchMatchPageLoading(true);
      setSearchMatchPageError(null);
      try {
        const result = await searchBridge({
          q: searchQuery,
          scope: "session",
          sessionId,
          kind: "chat",
          limit: SEARCH_MATCH_PAGE_SIZE,
          offset: adjacentOffset,
          ...(searchAfter ? { after: searchAfter } : {}),
          ...(searchBefore ? { before: searchBefore } : {}),
        });
        const hit = result.chats.items[0];
        const ids = hit?.matches.map((match) => match.sourceEventId) ?? [];
        if (ids.length === 0) return;
        const adjacentId = direction > 0 ? ids[0] : ids.at(-1);
        if (!adjacentId) return;
        nextId = adjacentId;
        nextOffset = adjacentOffset;
        setSearchMatchPage({
          ids,
          offset: adjacentOffset,
          total: hit?.matchCount ?? 0,
          coverage: result.coverage,
        });
      } catch (reason) {
        setSearchMatchPageError(reason instanceof Error ? reason.message : String(reason));
        return;
      } finally {
        setSearchMatchPageLoading(false);
      }
    }
    if (!nextId) return;
    const next = new URLSearchParams(routeSearchParams);
    next.set("message", nextId);
    next.set("matchOffset", String(nextOffset));
    navigate(`${location.pathname}?${next.toString()}`, { replace: true });
  }, [
    historicalMatchIndex,
    location.pathname,
    navigate,
    navigableMatchIds,
    navigableMatchOffset,
    routeSearchParams,
    searchAfter,
    searchBefore,
    searchMatchPage,
    searchQuery,
    sessionId,
  ]);

  useLayoutEffect(() => {
    if (!historicalMode || loading || !targetSourceEventId || historicalUnavailable) return;
    if (pendingHistoricalAnchorRef.current !== targetSourceEventId) return;
    pendingHistoricalAnchorRef.current = null;
    scrollToSourceMessage(targetSourceEventId);
  }, [entries, historicalMode, historicalUnavailable, loading, scrollToSourceMessage, targetSourceEventId]);

  if (!sessionId && !isDraft) {
    return (
      <div className="flex-1 flex items-center justify-center text-text-muted text-lg">
        Create or select a session to start
      </div>
    );
  }

  /** Render the transcript in order, folding each run of thinking and tool calls into one block. */
  const renderedEntries = useMemo(() => {
    const result: React.ReactNode[] = [];

    renderBlocks.forEach((segment, index) => {
      if (segment.type === "activity") {
        result.push(
          <div key={segment.key} className={`${CHAT_RAIL_CLASS} pt-3`}>
            <ActivityBlock
              block={segment}
              toolForest={toolForest}
              expanded={activityExpansion[segment.key] ?? false}
              onToggle={handleToggleActivity}
              live={segment.key === liveActivityKey}
              latest={segment.key === trailingActivityKey}
              liveLabel={intentText}
              waiting={segment.key === liveActivityKey ? waitingOnAgents : undefined}
            />
          </div>,
        );
        return;
      }

      if (segment.type === "coordination-segment") {
        const match = targetSourceEventId && segment.entries.some((entry) => (entry.sourceEventId ?? entry.id) === targetSourceEventId);
        const expansionKey = match ? `${segment.key}:match:${targetSourceEventId}` : segment.key;
        const expanded = activityExpansion[expansionKey] ?? Boolean(match);
        result.push(
          <div key={segment.key} className={`${CHAT_RAIL_CLASS} pt-3`}>
            <CoordinationBlock entries={segment.entries} expanded={expanded}
              onToggle={() => handleToggleActivity(expansionKey, !expanded)}
              target={targetSourceEventId} anchors={sourceMessageElementRefs.current} />
          </div>,
        );
        return;
      }

      if (segment.type === "question") {
        result.push(
          <div key={segment.key} className={`${CHAT_RAIL_CLASS} pt-4`}>
            <AskUserRecordBlock toolCall={segment.toolCall} />
          </div>,
        );
        return;
      }

      if (segment.type === "verification") {
        result.push(
          <div key={segment.key} className={`${CHAT_RAIL_CLASS} pt-3`}>
            <VerificationCard toolCall={segment.toolCall} />
          </div>,
        );
        return;
      }

      if (segment.type === "visual-segment") {
        const { entry } = segment;
        result.push(
          <div key={entry.id ?? `visual-${index}`} className={`${CHAT_RAIL_CLASS} pt-3`}>
            <VisualArtifactCard visual={entry.visual} />
          </div>,
        );
        return;
      }

      if (segment.type === "skill-segment") {
        const { entry } = segment;
        result.push(
          <div key={entry.id ?? `skill-${index}`} className={`${CHAT_RAIL_CLASS} pt-3`}>
            <SkillLoadedCard entry={entry} />
          </div>,
        );
        return;
      }

      if (segment.type === "completion-segment") {
        const { entry } = segment;
        result.push(
          <div key={entry.id ?? `completion-${index}`} className={`${CHAT_RAIL_CLASS} pt-3`}>
            <CompletionCard entry={entry} autopilot={autopilotRuns.get(entry)} />
          </div>,
        );
        return;
      }

      if (segment.type === "continuation-segment") {
        const { entry, count } = segment;
        result.push(
          <div
            key={entry.id ?? `continuation-${index}`}
            className={`${CHAT_RAIL_CLASS} pt-3`}
            data-autopilot-continuation={count}
          >
            <div
              className="flex items-center gap-2 text-xs"
              title="Autopilot started the next turn itself to keep working toward the task"
            >
              <span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
              <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-agent">
                <AutopilotIcon size={12} />
                {count > 1 ? `Continued on its own ×${count}` : "Continued on its own"}
              </span>
              <span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
            </div>
          </div>,
        );
        return;
      }

      if (segment.type === "context-boundary-segment") {
        const { entry } = segment;
        const { kind, messagesCleared } = entry.contextBoundary;
        const count = messagesCleared && messagesCleared > 0 ? messagesCleared : undefined;
        const label = kind === "cleared"
          ? (count ? `Context reset · ${count} message${count === 1 ? "" : "s"} cleared` : "Context reset")
          : (count ? `Context compacted · ${count} message${count === 1 ? "" : "s"}` : "Context compacted");
        result.push(
          <div
            key={entry.id ?? `context-boundary-${index}`}
            className={`${CHAT_RAIL_CLASS} pt-3`}
            data-context-boundary={kind}
          >
            <div className={cx("flex items-center gap-2", DS.text.meta)}>
              <span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
              <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-text-secondary">
                {label}
              </span>
              <span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
            </div>
          </div>,
        );
        return;
      }

      const msg = segment.entry as ChatMessage;
      const messageKey = msg.id ?? msg.turnId ?? `${msg.role}-${index}`;
      const messageAnchorKey = messageAnchorKeys.get(msg) ?? getMessageAnchorKey(msg, index);
      const messageSourceId = msg.sourceEventId ?? msg.id;
      const isLiveStreamingMessage = msg.id === LIVE_STREAMING_MESSAGE_ID;
      const isSelectingText = isSameMessageTarget(selectingMessageTarget, msg, messageAnchorKey);
      const failedOptimisticMessage = isFailedOptimisticChatMessage(msg) ? msg : null;
      const canRetryFailedMessage = Boolean(
        failedOptimisticMessage && (sessionId !== null || onCreateAndSend),
      );
      const menuBindings = isLiveStreamingMessage || isSelectingText
        ? null
        : bindMessageMenu(messageAnchorKey, () => {});
      const isLongPressTarget = !isLiveStreamingMessage && isMessageLongPressTarget(messageAnchorKey);
      // A reply reads as the continuation of the work that produced it, so it sits closer to it.
      const followsActivity = msg.role === "assistant" && renderBlocks[index - 1]?.type === "activity";
      result.push(
        <div
          key={messageKey}
          ref={(node) => {
            if (node) {
              messageElementRefs.current.set(messageAnchorKey, node);
              if (messageSourceId) sourceMessageElementRefs.current.set(messageSourceId, node);
            } else {
              messageElementRefs.current.delete(messageAnchorKey);
              if (messageSourceId) sourceMessageElementRefs.current.delete(messageSourceId);
            }
          }}
          data-chat-message-key={messageAnchorKey}
          data-latest-chat-message={messageAnchorKey === latestMessageKey ? "true" : undefined}
          data-message-actions-trigger={menuBindings ? "true" : undefined}
          data-message-text-selection={isSelectingText ? "true" : undefined}
          data-source-event-id={messageSourceId}
          className={`${CHAT_RAIL_CLASS} relative ${followsActivity ? "pt-2" : "pt-5"} transition-colors ${
            isLongPressTarget ? "bg-bg-hover/50" : ""
          } ${historicalMode && messageSourceId === targetSourceEventId ? "bg-warning/10 ring-1 ring-inset ring-warning/30" : ""}`}
          onContextMenu={menuBindings ? (event: ReactMouseEvent<HTMLDivElement>) => {
            if (shouldUseNativeMessageContextMenu(event.currentTarget, event.target)) return;
            setMessageMenuTarget({ key: messageAnchorKey, message: msg });
            menuBindings.onContextMenu(event);
          } : undefined}
          onTouchStart={menuBindings ? (event: ReactTouchEvent<HTMLDivElement>) => {
            if (targetMatchesSelector(event.target, MESSAGE_TOUCH_CONTROL_SELECTOR)) return;
            if (!menuBindings) return;
            setMessageMenuTarget({ key: messageAnchorKey, message: msg });
            menuBindings.onTouchStart(event);
          } : undefined}
          onTouchMove={menuBindings?.onTouchMove}
          onTouchEnd={menuBindings?.onTouchEnd}
          onTouchCancel={menuBindings?.onTouchCancel}
        >
          <MessageBubble
            message={msg}
            progressNote={supersededProgressBlocks.has(index)}
            attachedVisuals={attachedVisualsByMessage.get(msg)}
            visualsByCanonicalUrl={visualsByCanonicalUrl.size > 0 ? visualsByCanonicalUrl : undefined}
            actions={isLiveStreamingMessage || isSelectingText ? undefined : messageActions}
            messageKey={messageAnchorKey}
            copied={copiedMessageKey === messageAnchorKey}
            isStreaming={isLiveStreamingMessage}
            selectingText={isSelectingText}
            onFinishSelectingText={isSelectingText ? handleFinishSelectingMessageText : undefined}
            sessionId={sessionId ?? undefined}
            onRetry={canRetryFailedMessage && failedOptimisticMessage
              ? () => { void handleRetryMessage(failedOptimisticMessage); }
              : undefined}
            onResendUnsent={msg.unsent && msg.clientMessageId && sessionId && !historicalMode
              ? () => handleResendUnsent(msg)
              : undefined}
          />
        </div>,
      );
    });

    return result;
  }, [
    activityExpansion,
    autopilotRuns,
    bindMessageMenu,
    copiedMessageKey,
    handleToggleActivity,
    intentText,
    latestMessageKey,
    liveActivityKey,
    messageAnchorKeys,
    renderBlocks,
    messageActions,
    handleFinishSelectingMessageText,
    handleResendUnsent,
    handleRetryMessage,
    isMessageLongPressTarget,
    onCreateAndSend,
    openMessageActionsMenu,
    selectingMessageTarget,
    sessionId,
    supersededProgressBlocks,
    historicalMode,
    targetSourceEventId,
    toolForest,
    trailingActivityKey,
    waitingOnAgents,
  ]);

  const messageMenuForkBoundary = messageMenuTarget?.message.role === "assistant"
    ? messageMenuTarget.message.forkBoundaryEventId
    : undefined;
  const messageMenuForkLoading = Boolean(
    messageMenuForkBoundary && forkingBoundaryEventId === messageMenuForkBoundary,
  );
  const messageMenuUndoBoundary = messageMenuTarget?.message.undoEventId;
  const messageMenuUndoLoading = Boolean(
    messageMenuUndoBoundary && undoingEventId === messageMenuUndoBoundary,
  );

  const handleToggleAttachments = useCallback(() => {
    onStatusLineAction?.();
    if (showAttachments) {
      attachmentsOverlay.close();
      return;
    }
    captureScrollBeforeAttachments();
    attachmentsOverlay.open("1");
  }, [attachmentsOverlay, captureScrollBeforeAttachments, onStatusLineAction, showAttachments]);

  const attachmentsCount = sessionAttachmentsQuery.data?.counts.total ?? 0;
  const attachmentsButton = sessionId ? (
    <Button
      size="sm"
      variant="ghost"
      aria-pressed={showAttachments}
      aria-label={attachmentsCount > 0 ? `Attachments (${attachmentsCount})` : "Attachments"}
      title={showAttachments ? "Return to chat" : "View chat attachments"}
      className={cx("gap-1 px-2 md:h-6", showAttachments && DS.surface.selected)}
      icon={<Paperclip size={13} aria-hidden="true" />}
      onClick={handleToggleAttachments}
    >
      <span className="max-sm:hidden @max-[40rem]/chat-header:hidden">Attachments</span>
      {attachmentsCount > 0 && (
        <span className="tabular-nums text-text-faint">{attachmentsCount}</span>
      )}
    </Button>
  ) : null;

  const planButton = (
    <Button
      size="sm"
      variant="ghost"
      icon={<ClipboardList size={13} />}
      onClick={() => {
        onStatusLineAction?.();
        planOverlay.open("plan");
      }}
      title="Open this session's plan"
    >
      Plan
    </Button>
  );

  const canResetContext = Boolean(!historicalMode && sessionId && !isAnnexSession(sessionId));
  const resetActionsDisabled = isStreaming || historyRunBusy || Boolean(activeResetMode) || loading || warming || creating || compactSendHere;
  const triggerReset = useCallback((mode: "compact" | "fresh") => {
    if (!sessionId || resetActionsDisabled) return;
    void startReset(sessionId, mode === "fresh" ? { mode, carryForward: true } : { mode }).catch((err) => {
      showToast({ tone: "error", title: getErrorMessage(err) });
    });
  }, [resetActionsDisabled, sessionId, showToast, startReset]);
  const matchingStreamSummary = streamContextSummary?.sessionId === sessionId ? streamContextSummary : null;
  const summaryFromHttp = sessionContext?.summary?.sessionId === sessionId ? sessionContext.summary : null;
  const streamSummaryNewer = Boolean(
    matchingStreamSummary && summaryFromHttp
    && (matchingStreamSummary.updatedAt > summaryFromHttp.updatedAt
      || matchingStreamSummary.compactionCount > summaryFromHttp.compactionCount),
  );
  const cacheExpiresAt = streamSummaryNewer ? null : sessionContext?.insights?.cacheExpiresAt;
  const lastActivityAt = streamSummaryNewer
    ? null
    : (summaryFromHttp?.latestSnapshotAt ?? summaryFromHttp?.updatedAt ?? null);
  const lastCompactionAt = streamSummaryNewer ? null : (sessionContext?.insights?.lastCompaction?.occurredAt ?? null);
  const coldCacheDismissKey = cacheExpiresAt ?? lastActivityAt;
  const tokensUsed = (streamSummaryNewer ? matchingStreamSummary : summaryFromHttp)?.tokensUsed;
  const { minTokens } = resolveContextHygieneSettings(settings?.contextHygiene);
  const coldCacheTokens = sessionId && canResetContext && !resetActionsDisabled && !composerDisabled
    && !externallyInUse && !streamHold && !sessionContextLoading && !sessionContextError
    && summaryFromHttp && coldCacheDismissKey
    && dismissedCacheExpiry.get(sessionId) !== coldCacheDismissKey && typeof tokensUsed === "number"
    && isColdCacheCompactCandidate({
      tokensUsed, cacheExpiresAt, lastActivityAt, lastCompactionAt, nowMs: Date.now(), minTokens,
    })
    ? tokensUsed
    : null;
  const hasDraftText = Boolean(draft?.text.trim());
  const compactFromComposer = () => {
    if (!sessionId || !coldCacheDismissKey || coldCacheTokens === null) return;
    if (!draft?.text.trim()) {
      triggerReset("compact");
      return;
    }

    const request = { sessionId, composerKey, draft, jobId: null };
    setPendingCompactSend(request);
    void startReset(sessionId, { mode: "compact" }).then(({ job }) => {
      setPendingCompactSend((current) => current === request ? { ...request, jobId: job.id } : current);
    }).catch((error) => {
      setPendingCompactSend((current) => current === request ? null : current);
      showToast({ tone: "error", title: "Compaction failed", description: getErrorMessage(error) });
    });
  };
  useEffect(() => {
    if (!pendingCompactSend) return;
    if (!compactSendHere) {
      setPendingCompactSend(null);
      return;
    }
    if (!pendingCompactSend.jobId) return;
    const job = resetJobs[pendingCompactSend.jobId];
    if (job && !isSessionResetJobTerminal(job.status)) return;

    // Leaving or editing the composer cancels the send, not the reset or the draft.
    const canSend = job?.status === "succeeded" && draft === pendingCompactSend.draft && !newWorkDisabled;
    if (canSend && loading) return;
    setPendingCompactSend(null);
    if (job?.status !== "succeeded") {
      showToast({
        id: `session-reset-${pendingCompactSend.jobId}`,
        tone: "error",
        title: job ? "Compaction failed" : "Compaction not confirmed",
        description: "Your draft was kept.",
        haptic: false,
      });
    }
    if (!canSend || !draft) return;
    for (const attachment of draft.attachments ?? []) {
      if (attachment.type === "uploaded" && attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl);
    }
    haptic("light");
    void handleSend(draft.text.trim(), draft.attachments, defaultSendMode);
  }, [compactSendHere, defaultSendMode, draft, handleSend, loading, newWorkDisabled, pendingCompactSend, resetJobs, showToast]);
  const contextPanelActions = canResetContext ? (
    <>
      <Button
        size="sm"
        icon={<Minimize2 size={13} aria-hidden="true" />}
        disabled={resetActionsDisabled}
        onClick={() => triggerReset("compact")}
      >
        {activeResetMode === "compact" ? "Compacting…" : "Compact in place"}
      </Button>
      <Button
        size="sm"
        icon={<MessageSquarePlus size={13} aria-hidden="true" />}
        disabled={resetActionsDisabled}
        onClick={() => triggerReset("fresh")}
      >
        {activeResetMode === "fresh" ? "Summarizing…" : "New chat with summary"}
      </Button>
    </>
  ) : undefined;
  const showHandoffCard = Boolean(
    pendingHandoffSummary
    && !historicalMode
    && displayEntries.length === 0
    && pendingSends.length === 0,
  );

  const headerActions = (contextLens || attachmentsButton || hasPlan) ? (
    <div className="flex shrink-0 items-center gap-0.5">
      {contextLens}
      {attachmentsButton}
      {hasPlan && planButton}
    </div>
  ) : undefined;

  return (
    <ModelHiddenContext.Provider value={modelHidden}>
    <BridgeReferenceContext.Provider value={docReferenceContext}>
    <div
      ref={setChatRoot}
      className="chat-ui flex-1 flex flex-col min-h-0"
      data-action-gutter={hasActionGutter ? "true" : undefined}
    >
      {historicalMode && (
        <div className="shrink-0 border-b border-border px-3 py-1.5 sm:px-4">
          <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            {returnToSearch && <Button variant="ghost" className="-ml-2" icon={<ArrowLeft size={14} />} onClick={() => navigate(returnToSearch)}>Back to results</Button>}
            <span className="min-w-0 text-text-muted">Viewing saved history. The chat is not resumed.{historicalHasNewer ? " Newer messages are available." : ""}</span>
            <div className="ml-auto flex flex-wrap items-center gap-1">
              {navigableMatchTotal > 1 && <>
                <Button variant="ghost" disabled={searchMatchPageLoading || navigableMatchOffset + historicalMatchIndex <= 0} onClick={() => { void moveHistoricalMatch(-1); }}>Previous match</Button>
                <span className="px-1 tabular-nums text-text-muted">{activeSearchMatchPage
                  ? `${Math.max(1, navigableMatchOffset + historicalMatchIndex + 1)} of ${navigableMatchTotal}${matchCoveragePartial ? " indexed" : ""}`
                  : `${Math.max(1, historicalMatchIndex + 1)} of ${navigableMatchTotal} in loaded context`}</span>
                <Button variant="ghost" disabled={searchMatchPageLoading || navigableMatchOffset + historicalMatchIndex + 1 >= navigableMatchTotal} onClick={() => { void moveHistoricalMatch(1); }}>Next match</Button>
              </>}
              {targetSourceEventId && <Button variant="ghost" icon={copiedMessageLink ? <Check size={13} /> : <Copy size={13} />} onClick={handleCopyMessageLink}>
                {copiedMessageLink ? "Copied" : "Copy link"}
              </Button>}
              {attachmentsButton}
              {hasPlan && planButton}
              <Button onClick={handleExitHistoricalMode}>Jump to latest</Button>
            </div>
          </div>
          {messageLinkCopyError && <p role="alert" className="mx-auto mt-1 w-full max-w-4xl text-xs text-error">Could not copy the message link: {messageLinkCopyError}</p>}
          {searchMatchPageError && <p role="alert" className="mx-auto mt-1 w-full max-w-4xl text-xs text-error">Could not load full-chat match navigation: {searchMatchPageError}</p>}
          {activeSearchMatchPage && matchCoveragePartial && <p role="status" className="mx-auto mt-1 w-full max-w-4xl text-xs text-warning">
            Full-chat navigation reflects partial search coverage ({activeSearchMatchPage.coverage.state}).
            {activeSearchMatchPage.coverage.errors.length > 0 ? ` ${activeSearchMatchPage.coverage.errors.join(" ")}` : ""}
          </p>}
          {!activeSearchMatchPage && searchQuery && !searchMatchPageLoading && !searchMatchPageError && <p role="status" className="mx-auto mt-1 w-full max-w-4xl text-xs text-warning">
            Previous and Next cover only the loaded history.
          </p>}
        </div>
      )}
      {/* One line of chrome: what this session is, what it runs on, and how it is doing. */}
      {!historicalMode && statusLineTarget !== null && placeStatusLine(<McpStatusBar
        leading={sessionModelSummary}
        actions={headerActions}
        detailAction={sessionId && <TriggerHistoryButton key={sessionId} sessionId={sessionId} />}
        contextActions={contextPanelActions}
        records={sessionId ? <ModelComparisonRecord sessionId={sessionId} /> : undefined}
        chatEntries={displayEntries}
        context={sessionContext}
        contextError={sessionContextError}
        contextLoading={sessionContextLoading}
        liveContextSummary={streamContextSummary}
        // Cost would hint at the model while a comparison is undecided.
        sessionCostLoading={modelHidden ? false : sessionCostLoading}
        sessionCostUsd={modelHidden ? undefined : sessionUsageMetricsQuery.data?.costUsd}
        sessionUsage={sessionUsageMetricsQuery.data}
        sessionUsageUpdatedAt={sessionUsageMetricsQuery.dataUpdatedAt}
        routedModel={routedModel}
        sessionCostError={modelHidden ? undefined : sessionUsageMetricsQuery.error instanceof Error
          ? sessionUsageMetricsQuery.error.message
          : sessionUsageMetricsQuery.error ? String(sessionUsageMetricsQuery.error) : undefined}
        servers={mcpStatusQuery.data?.servers ?? []}
        toolReadiness={mcpStatusQuery.data?.toolReadiness ?? undefined}
        statusState={mcpStatusState}
        statusError={mcpStatusQuery.error instanceof Error
          ? mcpStatusQuery.error.message
          : mcpStatusQuery.error ? String(mcpStatusQuery.error) : undefined}
        onAuthenticate={sessionId ? handleMcpAuthenticate : undefined}
        onRefresh={sessionId ? refreshMcpStatus : undefined}
      />)}
      {!historicalMode && (
        <SessionAgentsBar
          sessionId={sessionId}
          backgroundAgents={backgroundAgents}
          agents={agentDirectory}
          latestSteps={agentLatestSteps}
          loadedStepCounts={agentLoadedStepCounts}
          sheetOpen={showAgents}
          onOpenSheet={openAgentsSheet}
          onCloseSheet={planOverlay.close}
        />
      )}
      {!historicalMode && sessionId && <ModelComparisonBar sessionId={sessionId} busy={isStreaming} />}
      {externallyInUse && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5 text-xs text-text-muted sm:px-4" role="status">
          <Terminal size={12} className="shrink-0 text-info" aria-hidden="true" />
          <span>Open in another Copilot client.</span>
        </div>
      )}
      {showAttachments && sessionId && (
        <ChatAttachmentsView
          data={sessionAttachmentsQuery.data}
          loading={sessionAttachmentsQuery.isLoading}
          fetching={sessionAttachmentsQuery.isFetching}
          error={sessionAttachmentsQuery.error instanceof Error
            ? sessionAttachmentsQuery.error.message
            : sessionAttachmentsQuery.error ? String(sessionAttachmentsQuery.error) : null}
          onRefresh={() => { void sessionAttachmentsQuery.refetch(); }}
          onClose={attachmentsOverlay.close}
        />
      )}
      {/* Keep transcript and composer mounted so uploads and voice survive. */}
      <div className={cx("@container-[size]/chat flex min-h-0 flex-1 flex-col", showAttachments && "hidden")}>
      {loading && displayEntries.length === 0 ? (
        <LoadingSkeletonRegion
          isLoading
          label="Loading chat history"
          className="flex-1 flex items-end overflow-hidden pb-6"
        >
          {/* The shape of a transcript: a prompt in its bubble, a reply as plain text. */}
          <div className={`${CHAT_RAIL_CLASS} space-y-6`}>
            <div className="ml-auto w-2/5 max-w-md rounded-2xl bg-bg-elevated px-4 py-3">
              <SkeletonText lines={1} widths={["70%"]} />
            </div>
            <div className="max-w-2xl">
              <SkeletonText lines={3} widths={["94%", "82%", "48%"]} />
            </div>
            <Skeleton height={10} width={168} shape="pill" />
            <div className="max-w-2xl">
              <SkeletonText lines={4} widths={["90%", "96%", "74%", "38%"]} />
            </div>
          </div>
        </LoadingSkeletonRegion>
      ) : historicalUnavailable ? (
        <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="text-base font-medium text-text-primary">This saved message is unavailable.</p>
          {returnToSearch && <Button onClick={() => navigate(returnToSearch)}>Back to results</Button>}
        </div>
      ) : historicalLoadError ? (
        <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="text-base font-medium text-error">{historicalLoadError}</p>
          <div className="flex flex-wrap justify-center gap-2">
            <Button onClick={() => historyRef.current.load()}>Retry</Button>
            {returnToSearch && <Button variant="ghost" onClick={() => navigate(returnToSearch)}>Back to results</Button>}
          </div>
        </div>
      ) : displayEntries.length === 0 && !runNotice && !isStreaming && !creating && !compactingLocally && !hasPendingInteractions ? (
        showHandoffCard && pendingHandoffSummary ? (
          <div className="flex flex-1 flex-col overflow-y-auto px-3 py-4">
            <div className={`${CHAT_RAIL_CLASS} w-full space-y-4`}>
              <HandoffSummaryCard summary={pendingHandoffSummary} />
            </div>
            {emptyState ?? (
              <div className="flex flex-1 items-center justify-center px-6 py-8 text-center text-sm text-text-faint">
                Send a message to get started
              </div>
            )}
          </div>
        ) : (
          emptyState ?? (
            <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-text-faint">
              Send a message to get started
            </div>
          )
        )
      ) : (
        <div className="relative flex flex-1 min-h-0 flex-col">
          <div
            ref={historicalMode ? scrollContainerRef : observeTail}
            className={cx("flex-1 overflow-y-auto overflow-x-hidden",
              !historicalMode && isFollowing && "[overflow-anchor:none]")}
            onScroll={handleScroll}
            onWheel={handleWheel}
            onTouchStart={handleTouchStart}
          >
            {showHistorySync && (
              // Zero height: the strip overlays the transcript, so toggling it moves nothing.
              <div className="sticky top-0 z-10 h-0">
                <div role="status" aria-live="polite" className="border-b border-border bg-bg-primary/90 backdrop-blur-sm">
                  <div className="history-sync-bar" aria-hidden="true" />
                  <div className="flex items-center justify-center gap-2 px-3 py-1.5 text-xs">
                    <span className={cx("font-medium", DS.motion.live)}>Syncing chat history…</span>
                    <span className="hidden text-text-faint sm:inline">{historySyncDetail}</span>
                  </div>
                </div>
              </div>
            )}
            {!historicalMode && (hasMore || loadMoreError) && (
              // One fixed-height row for every state, so switching never nudges the transcript.
              <div className="flex min-h-12 items-center justify-center gap-2 px-3 text-xs md:min-h-10">
                {loadMoreError ? (
                  <>
                    <span role="alert" className="text-error">{loadMoreError}</span>
                    <Button variant="ghost" size="sm" onClick={handleLoadOlderClick}>Retry</Button>
                  </>
                ) : loadingMore ? (
                  <span role="status" className={cx("text-text-muted", DS.motion.live)}>Loading older messages…</span>
                ) : (
                  <Button variant="ghost" size="sm" onClick={handleLoadOlderClick}>Load older messages</Button>
                )}
              </div>
            )}
            <div ref={contentRef}>
              {/* The cached transcript shimmers during the disk read; live content stays crisp. */}
              <ChatRunActiveProvider value={runActive}>
                <TranscriptAgentsProvider value={transcriptAgents}>
                  <ViewportKeeper
                    ref={viewportKeeperRef}
                    scrollerRef={scrollContainerRef}
                    className={showHistorySync ? "history-syncing" : undefined}
                    shouldKeep={shouldKeepViewport}
                    atRest={transcriptAtRest}
                    shift={shiftTranscript}
                  >
                    {renderedEntries}
                  </ViewportKeeper>
                </TranscriptAgentsProvider>
              </ChatRunActiveProvider>
              {pendingContent && <div className="pt-4">{pendingContent}</div>}
            </div>
            <div aria-hidden="true" className="h-4" />
          </div>
          {!historicalMode && showJumpToLatest && (
            <div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center px-3">
              <button
                type="button"
                aria-label="Jump to latest"
                title="Jump to latest"
                onClick={handleJumpToLatest}
                className={cx("pointer-events-auto flex h-9 w-9 items-center justify-center rounded-full border border-border bg-bg-elevated/95 text-text-secondary backdrop-blur transition-colors hover:bg-bg-hover hover:text-text-primary", DS.surface.lift, DS.focus)}
              >
                <ArrowDown size={16} aria-hidden="true" />
                <span className="sr-only">Jump to latest</span>
              </button>
            </div>
          )}
        </div>
      )}
      {messageMenu && messageMenuTarget && (
        <MessageActionsMenu
          position={messageMenu}
          fromTouch={messageMenu.touch === true}
          target={messageMenuTarget}
          copied={copiedMessageKey === messageMenuTarget.key}
          forkLoading={messageMenuForkLoading}
          forkDisabled={forkFromHereDisabled}
          undoLoading={messageMenuUndoLoading}
          undoDisabled={forkFromHereDisabled}
          onClose={closeMessageMenu}
          onCopy={handleCopyMessage}
          onSelectText={handleSelectMessageText}
          onFork={handleForkMessageMenu}
          onUndo={handleUndoMessageMenu}
          {...(messageMenuTarget.message.unsent && messageMenuTarget.message.clientMessageId && sessionId && !historicalMode
            ? {
                ...(onRestoreDraft ? { onEditUnsent: handleEditUnsentMenu } : {}),
                onDiscardUnsent: handleDiscardUnsentMenu,
              }
            : {})}
        />
      )}
      {forkError && (
        <div className={`${CHAT_RAIL_CLASS} pb-2`}>
          <Notice tone="danger" icon={<CircleAlert size={14} />}>{forkError}</Notice>
        </div>
      )}
      {undoError && (
        <div className={`${CHAT_RAIL_CLASS} pb-2`}>
          <Notice tone="danger" icon={<CircleAlert size={14} />}>{undoError}</Notice>
        </div>
      )}
      {!historicalMode && sessionResetJob && (
        <div className={`${CHAT_RAIL_CLASS} pb-2`}>
          <SessionResetBanner
            job={sessionResetJob}
            onOpenNewChat={(targetId, targetTaskId) => openSession(targetId, targetTaskId)}
            onRetry={(job) => triggerReset(job.mode)}
            onDismiss={dismissJob}
          />
        </div>
      )}
      {!historicalMode && composerAccessory}
      {!historicalMode && isStreaming && isAutopilot(runMode) && (
        <AutopilotRunLine
          key={runId}
          mode={typeof runMode === "object" ? runMode : undefined}
          progress={customAutopilot}
          waitingForAnswer={hasPendingInteractions}
          sessionId={sessionId}
          runId={runId}
        />
      )}
      {coldCacheTokens !== null && sessionId && coldCacheDismissKey && (
        <div className={CHAT_RAIL_CLASS}>
          <div className={cx("flex flex-wrap items-center justify-between gap-x-2 gap-y-1 border-t py-1", DS.surface.hairline)}>
            <span className={DS.text.meta}>Cache expired · {formatCompactTokens(coldCacheTokens)} tokens</span>
            <div className="flex items-center gap-1">
              <Button size="sm" icon={<Minimize2 size={13} aria-hidden="true" />} onClick={compactFromComposer}>
                {hasDraftText ? "Compact & send" : "Compact first"}
              </Button>
              <IconButton
                label="Dismiss cache hint"
                onClick={() => setDismissedCacheExpiry((current) => new Map(current).set(sessionId, coldCacheDismissKey))}
              >
                <X size={13} aria-hidden="true" />
              </IconButton>
            </div>
          </div>
        </div>
      )}
      {!historicalMode && <ChatInput
        onSend={handleSend}
        onAbort={isStreaming && !activeResetMode && !streamHold ? handleStop : undefined}
        composerKey={composerKey}
        sessionId={sessionId}
        isDraft={isDraft}
        draft={draft}
        onDraftChange={onDraftChange}
        voiceJob={voiceJob}
        onSubmitVoiceCapture={onSubmitVoiceCapture}
        onReviewVoiceJob={onReviewVoiceJob}
        onClearVoiceJobError={onClearVoiceJobError}
        onRetryVoiceJobUpload={onRetryVoiceJobUpload}
        onDiscardVoiceRecording={onDiscardVoiceRecording}
        disabled={composerDisabled}
        disabledHint={composerDisabledHint}
        slashCommands={slashCommands}
        slashCommandsSupported={slashCommandsSupported}
        defaultSendMode={defaultSendMode}
        hideVoiceInput={hideVoiceInput}
        extraTool={composerTool}
        placeholder={composerPlaceholder}
        focusRequest={composerFocusRequest}
        autoFocus={autoFocusComposer}
      />}
      </div>
      {/* Plan sheet overlay */}
      {showPlan && sessionId && (
        <PlanSheet
          sessionId={sessionId}
          onClose={planOverlay.close}
        />
      )}
      {docOverlay.value && (
        <DocPreviewSheet docPath={docOverlay.value} onClose={docOverlay.close} onOpenFull={openFullDoc} />
      )}
    </div>
    </BridgeReferenceContext.Provider>
    </ModelHiddenContext.Provider>
  );
}
