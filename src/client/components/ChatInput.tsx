import { useId, useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo, type ReactNode } from "react";
import { ArrowUp, Check, Square, Paperclip, Loader2, Mic, MoreHorizontal, X } from "lucide-react";
import type { BlobAttachment, Attachment, SlashCommandInfo } from "../api";
import { uploadFile } from "../api";
import {
  isActiveVoiceBackgroundJob,
  type ActiveVoiceBackgroundJob,
  type VoiceBackgroundJob,
} from "../hooks/useBackgroundVoiceJobs";
import { useVoiceInput } from "../hooks/useVoiceInput";
import useLongPressMenu from "../hooks/useLongPressMenu";
import {
  resolveVoiceSubmitMode,
  type SubmitVoiceCapture,
  type VoiceSubmitMode,
} from "../lib/voice-submit-mode";
import { isDraftComposerKey } from "../lib/composer-key";
import { hasFinePointer, usesSoftKeyboard } from "../lib/pointer";
import { classifyComposerKey } from "../lib/composer-enter";
import {
  shouldClearAcceptedFlashHandoff,
  shouldFlashAcceptedHandoff,
  shouldFlashAcceptedStatus,
  shouldKeepAcceptedFlash,
  updateAcceptedFlashHandoff,
} from "../lib/voice-accepted-flash";
import { deriveVoiceUiState } from "../lib/voice-ui-state";
import type { Draft } from "../useDrafts";
import { DEFAULT_SEND_MODE, isAutopilot, PERSISTENT_MODE, type SendMode } from "../../shared/send-mode.js";
import { formatMinimums, PERSISTENT_HINT } from "../lib/autopilot-runs";
import ContextMenu, { CtxDivider, CtxItem, type ContextMenuPosition } from "./ContextMenu";
import { ComposerAttachmentTray, type ComposerImageQualityState } from "./ChatAttachments";
import { compressImageFile } from "../lib/image-compression";
import { VoiceRecordingWave } from "./VoiceRecordingWave";
import { VoiceReviewLine } from "./chat/VoiceReviewLine";
import { DS, cx } from "../design/tokens";
import { AutopilotIcon } from "../design/primitives";
import { haptic } from "../lib/haptics";
import { useIsMobile } from "../useIsMobile";

const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024; // 10 MB
const COMPOSER_RAIL_CLASS = `${DS.layout.readingColumn} pb-3 pt-1 md:pb-4`;
// Allow for all three tools, Autopilot and Send, then a useful line of text beside them.
const TOOL_ROW_WIDTH = 216;
const INLINE_COMPOSER_WIDTH = TOOL_ROW_WIDTH + 200;

interface SlashDraftState {
  query: string;
  hasArgumentStart: boolean;
}

function parseSlashDraft(value: string): SlashDraftState | null {
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  const match = value.match(/^\/([^\s/]*)([\s\S]*)$/);
  if (!match) return null;
  return {
    query: match[1] ?? "",
    hasArgumentStart: (match[2] ?? "").length > 0,
  };
}

function slashCommandTokens(command: SlashCommandInfo): string[] {
  return [command.name, ...(command.aliases ?? [])].map((token) => token.toLowerCase());
}

function matchesSlashQuery(command: SlashCommandInfo, query: string): boolean {
  const normalized = query.toLowerCase();
  if (!normalized) return true;
  return slashCommandTokens(command).some((token) => token.startsWith(normalized));
}

function isExactSlashCommand(command: SlashCommandInfo, query: string): boolean {
  const normalized = query.toLowerCase();
  return slashCommandTokens(command).some((token) => token === normalized);
}

/** Read a File as base64 (fallback for draft mode without sessionId) */
function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      // Strip "data:<mime>;base64," prefix
      resolve(result.split(",", 2)[1]);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** Identifies a list of attachments by what they are, not by object identity. */
function attachmentListKey(items: readonly Attachment[] | undefined): string {
  return (items ?? []).map((item) => item.type === "file"
    ? `file:${item.path}`
    : item.type === "blob"
      ? `blob:${item.displayName ?? ""}:${item.mimeType}:${item.data.length}:${item.data.slice(0, 16)}`
      : `uploaded:${item.displayName}:${item.mimeType}:${item.size}`).join("|");
}

function revokePreviewUrls(items: Attachment[]): void {
  for (const item of items) {
    if (item.type === "uploaded" && item.previewUrl) {
      URL.revokeObjectURL(item.previewUrl);
    }
  }
}

interface ImageVariantRecord {
  originalFile: File;
  compressedFile: File;
  originalSize: number;
  compressedSize: number;
  compressedAttachment?: Attachment;
  originalAttachment?: Attachment;
}

function revokeVariantUrls(record: ImageVariantRecord): void {
  const seen = new Set<string>();
  for (const att of [record.compressedAttachment, record.originalAttachment]) {
    if (att?.type === "uploaded" && att.previewUrl && !seen.has(att.previewUrl)) {
      seen.add(att.previewUrl);
      URL.revokeObjectURL(att.previewUrl);
    }
  }
}

interface ChatInputProps {
  onSend: (text: string, attachments?: Attachment[], mode?: SendMode) => void;
  onAbort?: () => void;
  composerKey: string;
  sessionId?: string | null;
  isDraft?: boolean;
  draft?: Draft | null;
  onDraftChange?: (text: string, attachments?: Attachment[]) => void;
  voiceJob?: VoiceBackgroundJob | null;
  onSubmitVoiceCapture: SubmitVoiceCapture;
  onReviewVoiceJob?: (composerKey: string) => void;
  onClearVoiceJobError?: (composerKey: string) => void;
  onRetryVoiceJobUpload?: (composerKey: string) => void;
  onDiscardVoiceRecording?: (composerKey: string) => void;
  /** When true, input is visible but send is disabled (e.g., session warming up) */
  disabled?: boolean;
  disabledHint?: string;
  slashCommands?: SlashCommandInfo[];
  slashCommandsSupported?: boolean;
  defaultSendMode?: SendMode;
  /** Hides the record button while something else owns the microphone (hands-free voice). */
  hideVoiceInput?: boolean;
  /** A tool shown beside the record button (the chat's hands-free switch). */
  extraTool?: ComposerTool;
  placeholder?: string;
  /** Incremented to request focus (desktop only, so touch devices do not raise the keyboard). */
  focusRequest?: number;
  /** Focus the composer when its key changes (desktop only). */
  autoFocus?: boolean;
}

/** A composer tool: a round button beside the record button, or a row in the tools menu. */
export interface ComposerTool {
  label: string;
  title: string;
  icon: ReactNode;
  active?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

const COMPOSER_TOOL_BUTTON_CLASS = "flex h-12 w-10 flex-shrink-0 items-center justify-center rounded-full transition-colors";

const AUTO_SEND_STRIKE = "m2 2 20 20";

/** Auto-send's paper plane; off adds a strike, with a gap cut so it reads at this size. */
function AutoSendIcon({ on }: { on: boolean }) {
  const gapId = useId();
  return (
    <svg
      viewBox="0 0 24 24"
      width={18}
      height={18}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="shrink-0"
      aria-hidden="true"
      focusable="false"
    >
      <mask id={gapId} maskUnits="userSpaceOnUse" x={0} y={0} width={24} height={24}>
        <rect width={24} height={24} fill="white" stroke="none" />
        <path d={AUTO_SEND_STRIKE} stroke="black" strokeWidth={5.5} />
      </mask>
      <g mask={on ? undefined : `url(#${gapId})`}>
        <path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z" />
        <path d="m21.854 2.147-10.94 10.939" />
      </g>
      {/* The dash starts past the line's 28.3 units while on, so its round cap leaves no dot. */}
      <path
        d={AUTO_SEND_STRIKE}
        strokeDasharray="29 31"
        style={{ strokeDashoffset: on ? 30 : 0 }}
        className="transition-[stroke-dashoffset] duration-150 ease-out motion-reduce:transition-none"
      />
    </svg>
  );
}

export default function ChatInput({
  onSend,
  onAbort,
  composerKey,
  sessionId,
  isDraft,
  draft,
  onDraftChange,
  voiceJob,
  onSubmitVoiceCapture,
  onReviewVoiceJob,
  onClearVoiceJobError,
  onRetryVoiceJobUpload,
  onDiscardVoiceRecording,
  disabled,
  disabledHint,
  slashCommands = [],
  slashCommandsSupported = false,
  defaultSendMode = DEFAULT_SEND_MODE,
  hideVoiceInput = false,
  extraTool,
  placeholder = "Type a message...",
  focusRequest = 0,
  autoFocus = true,
}: ChatInputProps) {
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [, setBusyTick] = useState(0);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const dragDepthRef = useRef(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastHeightRef = useRef(0);
  /** Hidden behind the recording line; measuring the text box then would collapse it. */
  const textareaHiddenRef = useRef(false);
  const composerRowRef = useRef<HTMLDivElement>(null);
  const finishRecordingRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef(input);
  const attachmentsRef = useRef<Attachment[]>(attachments);
  const busyByComposerRef = useRef<Map<string, number>>(new Map());
  const uploading = busyByComposerRef.current.get(composerKey) ?? 0;
  const uploadingRef = useRef(uploading);
  uploadingRef.current = uploading;
  const mountedRef = useRef(true);
  const composerKeyRef = useRef(composerKey);
  composerKeyRef.current = composerKey;
  const variantsByComposerRef = useRef<Map<string, Map<Attachment, ImageVariantRecord>>>(new Map());
  const attachmentQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const qualityToggleOpRef = useRef(0);
  const sendBlockedRef = useRef(Boolean(disabled));
  const agentBusyRef = useRef(Boolean(onAbort));
  /** Send mode for an auto-sent transcript, so dictating with Autopilot on starts Autopilot. */
  const nextSendModeRef = useRef<SendMode>(defaultSendMode);
  const pendingCaptureSendModeRef = useRef<{ mode: SendMode; choice: number } | null>(null);
  /** Counts send-mode choices, so a recording finishing late never undoes a newer one. */
  const sendModeChoiceRef = useRef(0);
  const restoredForRef = useRef<string | null>(null);
  const pendingCaptureSubmitModeRef = useRef<VoiceSubmitMode | null>(null);
  /** The composer whose recording is sent with its other content once transcribed. */
  const sendAfterTranscriptRef = useRef<string | null>(null);
  const acceptedFlashJobIdRef = useRef<string | null>(null);
  const acceptedFlashTimerRef = useRef<number | null>(null);
  const previousComposerKeyRef = useRef<string | null>(composerKey);
  const pendingAcceptedHandoffRef = useRef<{ originComposerKey: string; targetComposerKey: string } | null>(null);
  const previousVoiceJobRef = useRef<ActiveVoiceBackgroundJob | null>(null);
  const [showAcceptedConfirmation, setShowAcceptedConfirmation] = useState(false);
  /** Whether finishing the recording sends it. Each recording starts on. */
  const [autoSend, setAutoSend] = useState(true);
  const [recordingCancelled, setRecordingCancelled] = useState<"user" | "nothing-heard" | null>(null);
  const [selectedSlashCommandIndex, setSelectedSlashCommandIndex] = useState(0);
  const [slashHelpDismissed, setSlashHelpDismissed] = useState(false);
  const {
    bind: bindSendModeMenu,
    menu: sendModeMenu,
    closeMenu: closeSendModeMenu,
    isTarget: isSendModeMenuTarget,
    reset: resetSendModeMenu,
  } = useLongPressMenu<"send-mode" | "voice-finish">();
  const isMobile = useIsMobile();
  const [layout, setLayout] = useState<"inline" | "stacked" | "compact">("inline");
  const stacked = !isMobile && layout !== "inline";
  const [toolsMenu, setToolsMenu] = useState<ContextMenuPosition | null>(null);

  useEffect(() => {
    inputRef.current = input;
  }, [input]);

  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  useEffect(() => {
    uploadingRef.current = uploading;
  }, [uploading]);

  useEffect(() => {
    sendBlockedRef.current = Boolean(disabled);
    agentBusyRef.current = Boolean(onAbort);
  }, [disabled, onAbort]);

  const adjustTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el || textareaHiddenRef.current) return;
    el.style.height = "auto";
    const next = Math.min(el.scrollHeight, 200);
    lastHeightRef.current = next;
    el.style.height = `${next}px`;
  }, []);

  useLayoutEffect(() => {
    const row = composerRowRef.current;
    const text = textareaRef.current;
    if (!row || !text) return;
    let textWidth = text.clientWidth;
    const measure = () => {
      const width = row.clientWidth;
      if (!width) return;
      setLayout(width < TOOL_ROW_WIDTH ? "compact" : width < INLINE_COMPOSER_WIDTH ? "stacked" : "inline");
      // Zoom, focus and tool changes can rewrap a draft without a keystroke.
      if (textWidth !== text.clientWidth) {
        textWidth = text.clientWidth;
        if (textWidth && text.value) requestAnimationFrame(adjustTextareaHeight);
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    observer.observe(text);
    return () => observer.disconnect();
  }, [adjustTextareaHeight]);

  const updateDraft = useCallback((value: string, nextAttachments = attachmentsRef.current) => {
    onDraftChange?.(value, nextAttachments);
  }, [onDraftChange]);

  const applyComposerText = useCallback((value: string) => {
    inputRef.current = value;
    setInput(value);
    updateDraft(value);
    queueMicrotask(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange?.(value.length, value.length);
      adjustTextareaHeight();
    });
  }, [adjustTextareaHeight, updateDraft]);

  const adjustBusyAttachments = useCallback((targetKey: string, delta: number) => {
    const current = busyByComposerRef.current.get(targetKey) ?? 0;
    const next = Math.max(0, current + delta);
    if (next === 0) busyByComposerRef.current.delete(targetKey);
    else busyByComposerRef.current.set(targetKey, next);
    if (composerKeyRef.current === targetKey) uploadingRef.current = next;
    if (mountedRef.current) setBusyTick((tick) => tick + 1);
  }, []);

  const enqueueAttachmentOp = useCallback(<T,>(work: () => Promise<T>): Promise<T> => {
    const next = attachmentQueueRef.current.then(work, work);
    attachmentQueueRef.current = next.then(() => undefined, () => undefined);
    return next;
  }, []);

  const clearComposerVariants = useCallback((key: string) => {
    const map = variantsByComposerRef.current.get(key);
    if (!map) return;
    for (const record of new Set(map.values())) revokeVariantUrls(record);
    variantsByComposerRef.current.delete(key);
  }, []);

  const clearComposer = useCallback(() => {
    clearComposerVariants(composerKeyRef.current);
    revokePreviewUrls(attachmentsRef.current);
    inputRef.current = "";
    attachmentsRef.current = [];
    setInput("");
    setAttachments([]);
    setAttachmentError(null);
    lastHeightRef.current = 0;
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  }, [clearComposerVariants]);

  const clearAcceptedFlash = useCallback(() => {
    acceptedFlashJobIdRef.current = null;
    if (acceptedFlashTimerRef.current !== null) {
      window.clearTimeout(acceptedFlashTimerRef.current);
      acceptedFlashTimerRef.current = null;
    }
    setShowAcceptedConfirmation(false);
  }, []);

  const startAcceptedFlash = useCallback((jobId: string) => {
    acceptedFlashJobIdRef.current = jobId;
    setShowAcceptedConfirmation(true);
    if (acceptedFlashTimerRef.current !== null) {
      window.clearTimeout(acceptedFlashTimerRef.current);
    }
    acceptedFlashTimerRef.current = window.setTimeout(() => {
      acceptedFlashTimerRef.current = null;
      setShowAcceptedConfirmation(false);
    }, 2_000);
  }, []);

  const activeVoiceJob = isActiveVoiceBackgroundJob(voiceJob) ? voiceJob : null;
  const voiceJobError = voiceJob?.status === "error" ? voiceJob.error ?? null : null;
  const hasPendingVoiceRecording = voiceJob?.status === "error" && voiceJob.retryable === true;
  const canRetryVoiceJobUpload = hasPendingVoiceRecording && !!onRetryVoiceJobUpload;
  const canDiscardVoiceRecording = hasPendingVoiceRecording && !!onDiscardVoiceRecording;

  const stopVoiceRecordingRef = useRef<(sendMode?: SendMode) => void>(() => {});
  const nothingHeardRef = useRef<() => void>(() => {});
  const voice = useVoiceInput({
    contextKey: composerKey,
    onAudioCaptured: async ({ audio, contextKey }) => {
      // Only Finish in the recording's own chat, with auto-send on, sends; else it stays a draft.
      const finishedMode = contextKey === composerKey ? pendingCaptureSubmitModeRef.current : null;
      const submitMode = finishedMode ?? "insert";
      const capturedSendMode = submitMode === "autosend" ? pendingCaptureSendModeRef.current : null;
      const sendMode = capturedSendMode?.mode;
      pendingCaptureSubmitModeRef.current = null;
      pendingCaptureSendModeRef.current = null;
      const delivered = await onSubmitVoiceCapture({
        composerKey: contextKey,
        audio,
        submitMode,
        ...(sendMode ? { sendMode } : {}),
      });
      if (finishedMode && delivered === "insert") sendAfterTranscriptRef.current = contextKey;
      // Like a typed send, an auto-sent recording uses up this message's mode choice.
      if (
        delivered === "autosend"
        && capturedSendMode
        && capturedSendMode.mode !== defaultSendMode
        && capturedSendMode.choice === sendModeChoiceRef.current
      ) {
        chooseSendMode(defaultSendMode);
      }
    },
    onMaxDurationReached: () => stopVoiceRecordingRef.current(),
    onNothingHeard: () => nothingHeardRef.current(),
  });
  const canCancelRecording = voice.phase === "starting" || voice.phase === "recording";
  const discardVoiceRecording = useCallback((reason: "user" | "nothing-heard") => {
    if (!canCancelRecording || !voice.cancelRecording()) return false;
    pendingCaptureSubmitModeRef.current = null;
    pendingCaptureSendModeRef.current = null;
    setRecordingCancelled(reason);
    return true;
  }, [canCancelRecording, voice.cancelRecording]);
  const cancelVoiceRecording = useCallback(() => {
    discardVoiceRecording("user");
  }, [discardVoiceRecording]);
  nothingHeardRef.current = () => {
    if (discardVoiceRecording("nothing-heard")) haptic("warning");
  };
  const handleRecordingEscape = useCallback((event: React.KeyboardEvent) => {
    if (
      event.key !== "Escape"
      || !canCancelRecording
      || composingRef.current
      || event.nativeEvent?.isComposing
      || event.keyCode === 229
    ) return;
    event.preventDefault();
    event.stopPropagation();
    // Escape on Finish's menu closes the menu and keeps recording.
    if (sendModeMenu) closeSendModeMenu();
    else cancelVoiceRecording();
  }, [canCancelRecording, cancelVoiceRecording, closeSendModeMenu, sendModeMenu]);

  useEffect(() => {
    setRecordingCancelled(null);
  }, [composerKey]);
  // Pressing stop and running into the length limit end a recording the same way.
  stopVoiceRecordingRef.current = (sendMode) => {
    pendingCaptureSubmitModeRef.current = autoSend
      ? resolveVoiceSubmitMode({
          text: inputRef.current,
          attachmentCount: attachmentsRef.current.length,
          sendBlocked: sendBlockedRef.current,
          uploadingCount: uploadingRef.current,
        })
      : null;
    // Into a running turn a message has no mode of its own, unless it names a policy.
    const captureMode = sendMode ?? nextSendModeRef.current;
    pendingCaptureSendModeRef.current = !autoSend || (agentBusyRef.current && typeof captureMode !== "object")
      ? null
      : { mode: captureMode, choice: sendModeChoiceRef.current };
    void voice.stopRecording();
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearAcceptedFlash();
      for (const map of variantsByComposerRef.current.values()) {
        for (const record of new Set(map.values())) revokeVariantUrls(record);
      }
      variantsByComposerRef.current.clear();
      revokePreviewUrls(attachmentsRef.current);
    };
  }, [clearAcceptedFlash]);

  useEffect(() => {
    if (voice.phase === "idle" && !activeVoiceJob) {
      pendingCaptureSubmitModeRef.current = null;
      pendingCaptureSendModeRef.current = null;
    }
  }, [activeVoiceJob, voice.phase]);

  // The microphone starting and stopping is felt, so you know it is listening without looking.
  const recording = voice.phase === "recording";
  const wasRecordingRef = useRef(recording);
  useEffect(() => {
    if (recording === wasRecordingRef.current) return;
    wasRecordingRef.current = recording;
    haptic(recording ? "light" : "selection");
  }, [recording]);

  const recordingView = voice.phase === "starting" || voice.phase === "recording";
  textareaHiddenRef.current = recordingView;
  const wasRecordingViewRef = useRef(recordingView);
  useEffect(() => {
    if (recordingView === wasRecordingViewRef.current) return;
    wasRecordingViewRef.current = recordingView;
    // The pressed button is replaced, so a menu or press left on it must not outlive it.
    setToolsMenu(null);
    resetSendModeMenu();
    if (recordingView) return;
    adjustTextareaHeight();
    if (focusWasDropped() && hasFinePointer()) textareaRef.current?.focus();
  }, [adjustTextareaHeight, recordingView, resetSendModeMenu]);
  // The mic button is gone, so focus goes to the recording row, then Finish once recording.
  useEffect(() => {
    if (!recordingView) return;
    const row = composerRowRef.current;
    const dropped = focusWasDropped();
    if (!dropped && !row?.contains(document.activeElement)) return;
    if (voice.phase === "recording") finishRecordingRef.current?.focus({ preventScroll: true });
    else if (dropped) row?.focus({ preventScroll: true });
  }, [recordingView, voice.phase]);

  // A microphone that hears nothing is felt as soon as the recording row says so.
  const nothingHeard = voice.nothingHeard;
  useEffect(() => {
    if (nothingHeard) haptic("warning");
  }, [nothingHeard]);

  // A voice error that appears is felt too; one that was already there when you open a chat is not.
  const voiceFailed = Boolean(voiceJobError || voice.error);
  const voiceFailedRef = useRef({ composerKey, failed: voiceFailed });
  useEffect(() => {
    const previous = voiceFailedRef.current;
    voiceFailedRef.current = { composerKey, failed: voiceFailed };
    if (voiceFailed && !previous.failed && previous.composerKey === composerKey) haptic("error");
  }, [composerKey, voiceFailed]);

  useEffect(() => {
    const pendingAcceptedHandoff = updateAcceptedFlashHandoff(
      previousComposerKeyRef.current,
      composerKey,
      pendingAcceptedHandoffRef.current,
    );
    pendingAcceptedHandoffRef.current = pendingAcceptedHandoff;

    if (!shouldKeepAcceptedFlash(acceptedFlashJobIdRef.current, activeVoiceJob)) {
      clearAcceptedFlash();
    }

    const shouldFlashAccepted =
      shouldFlashAcceptedStatus(previousVoiceJobRef.current, activeVoiceJob)
      || shouldFlashAcceptedHandoff(
        pendingAcceptedHandoff?.originComposerKey ?? null,
        composerKey,
        activeVoiceJob,
      );

    if (
      shouldFlashAccepted
      && activeVoiceJob?.serverJobId
      && acceptedFlashJobIdRef.current !== activeVoiceJob.serverJobId
    ) {
      startAcceptedFlash(activeVoiceJob.serverJobId);
    }

    if (shouldClearAcceptedFlashHandoff(pendingAcceptedHandoff, composerKey, activeVoiceJob)) {
      pendingAcceptedHandoffRef.current = null;
    }

    previousComposerKeyRef.current = composerKey;
    previousVoiceJobRef.current = activeVoiceJob;
  }, [activeVoiceJob, clearAcceptedFlash, composerKey, startAcceptedFlash]);

  // Restore draft when the active composer target changes.
  useEffect(() => {
    if (restoredForRef.current === composerKey) return;
    restoredForRef.current = composerKey;
    composingRef.current = false;
    setAttachmentError(null);

    if (draft) {
      inputRef.current = draft.text;
      attachmentsRef.current = draft.attachments ?? [];
      setInput(draft.text);
      setAttachments(draft.attachments ?? []);
      requestAnimationFrame(() => adjustTextareaHeight());
    } else {
      inputRef.current = "";
      attachmentsRef.current = [];
      setInput("");
      setAttachments([]);
      lastHeightRef.current = 0;
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
      }
    }
  }, [composerKey, draft, adjustTextareaHeight]);

  useEffect(() => {
    if (restoredForRef.current !== composerKey) return;
    const nextText = draft?.text ?? "";
    if (nextText === inputRef.current) return;
    inputRef.current = nextText;
    setInput(nextText);
    requestAnimationFrame(() => adjustTextareaHeight());
  }, [adjustTextareaHeight, composerKey, draft?.text]);

  // Picks up attachments put back from outside, such as an unsent message taken back to edit.
  const draftAttachmentsKey = attachmentListKey(draft?.attachments);
  useEffect(() => {
    if (restoredForRef.current !== composerKey) return;
    if (draftAttachmentsKey === attachmentListKey(attachmentsRef.current)) return;
    const next = draft?.attachments ?? [];
    attachmentsRef.current = next;
    setAttachments(next);
    // Only the key matters: the draft object changes with every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composerKey, draftAttachmentsKey]);

  // Auto-focus on session change (desktop only — avoids keyboard popup on mobile)
  useEffect(() => {
    if (autoFocus && composerKey && hasFinePointer()) {
      textareaRef.current?.focus();
    }
    // Only a new composer focuses itself; turning autoFocus on later must not steal focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composerKey]);

  const handledFocusRequestRef = useRef(focusRequest);
  useEffect(() => {
    if (focusRequest === handledFocusRequestRef.current) return;
    handledFocusRequestRef.current = focusRequest;
    if (!hasFinePointer()) return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    const end = el.value.length;
    el.setSelectionRange?.(end, end);
  }, [focusRequest]);

  const prepareAttachmentFile = useCallback(async (
    file: File,
    targetSessionId: string | null | undefined,
  ): Promise<Attachment> => {
    if (targetSessionId) {
      const uploaded = await uploadFile(targetSessionId, file);
      if (file.type.startsWith("image/")) {
        uploaded.previewUrl = URL.createObjectURL(file);
      }
      return uploaded;
    }
    const data = await readFileAsBase64(file);
    const blob: BlobAttachment = {
      type: "blob",
      data,
      mimeType: file.type || "application/octet-stream",
      displayName: file.name,
    };
    return blob;
  }, []);

  const addFiles = useCallback((files: File[]) => {
    if (files.length === 0) return Promise.resolve();

    const targetComposerKey = composerKeyRef.current;
    const targetSessionId = sessionId;
    setAttachmentError(null);
    adjustBusyAttachments(targetComposerKey, files.length);

    return enqueueAttachmentOp(async () => {
      for (const file of files) {
        try {
          if (!mountedRef.current || composerKeyRef.current !== targetComposerKey) continue;
          const existingVariants = variantsByComposerRef.current.get(targetComposerKey);
          const existingPairs = existingVariants
            ? attachmentsRef.current.flatMap((att) => {
                const rec = existingVariants.get(att);
                return rec ? [[att, rec] as const] : [];
              })
            : [];
          const preferOriginal = existingPairs.length > 0
            && existingPairs.every(([att, rec]) => att === rec.originalAttachment);

          const compressed = await compressImageFile(file);
          const chosenFile = preferOriginal ? compressed.originalFile : compressed.file;
          if (chosenFile.size > MAX_ATTACHMENT_SIZE) {
            console.warn(`Skipping ${chosenFile.name}: exceeds 10 MB limit`);
            if (mountedRef.current && composerKeyRef.current === targetComposerKey) {
              setAttachmentError(`${chosenFile.name} exceeds 10 MB limit.`);
            }
            continue;
          }

          const prepared = await prepareAttachmentFile(chosenFile, targetSessionId);
          if (!mountedRef.current || composerKeyRef.current !== targetComposerKey) {
            if (prepared.type === "uploaded" && prepared.previewUrl) {
              URL.revokeObjectURL(prepared.previewUrl);
            }
            continue;
          }

          if (compressed.compressed) {
            let map = variantsByComposerRef.current.get(targetComposerKey);
            if (!map) {
              map = new Map();
              variantsByComposerRef.current.set(targetComposerKey, map);
            }
            const record: ImageVariantRecord = {
              originalFile: compressed.originalFile,
              compressedFile: compressed.file,
              originalSize: compressed.originalSize,
              compressedSize: compressed.finalSize,
              ...(preferOriginal ? { originalAttachment: prepared } : { compressedAttachment: prepared }),
            };
            map.set(prepared, record);
          }

          setAttachments((prev) => {
            const next = [...prev, prepared];
            attachmentsRef.current = next;
            updateDraft(inputRef.current, next);
            return next;
          });
        } catch (err) {
          console.error(`Failed to attach ${file.name}:`, err);
          if (mountedRef.current && composerKeyRef.current === targetComposerKey) {
            setAttachmentError(`Could not attach ${file.name}.`);
          }
        } finally {
          adjustBusyAttachments(targetComposerKey, -1);
        }
      }
    });
  }, [adjustBusyAttachments, enqueueAttachmentOp, prepareAttachmentFile, sessionId, updateDraft]);

  const handleToggleOriginal = useCallback((nextOriginal: boolean) => {
    const targetComposerKey = composerKeyRef.current;
    const targetSessionId = sessionId;
    const opId = ++qualityToggleOpRef.current;
    setAttachmentError(null);
    adjustBusyAttachments(targetComposerKey, 1);

    return enqueueAttachmentOp(async () => {
      const newlyCreated: Attachment[] = [];
      try {
        if (!mountedRef.current || composerKeyRef.current !== targetComposerKey) return;
        const map = variantsByComposerRef.current.get(targetComposerKey);
        if (!map) return;

        const pairs = attachmentsRef.current.flatMap((att) => {
          const rec = map.get(att);
          return rec ? [[att, rec] as const] : [];
        });
        if (pairs.length === 0) return;

        if (nextOriginal && pairs.some(([, rec]) => rec.originalSize > MAX_ATTACHMENT_SIZE)) {
          setAttachmentError("Original exceeds 10 MB limit.");
          return;
        }

        const replacements = new Map<Attachment, Attachment>();
        for (const [att, rec] of pairs) {
          const target = nextOriginal ? rec.originalAttachment : rec.compressedAttachment;
          if (target) {
            replacements.set(att, target);
            continue;
          }
          const sourceFile = nextOriginal ? rec.originalFile : rec.compressedFile;
          const prepared = await prepareAttachmentFile(sourceFile, targetSessionId);
          if (!mountedRef.current || composerKeyRef.current !== targetComposerKey || qualityToggleOpRef.current !== opId) {
            if (prepared.type === "uploaded" && prepared.previewUrl) URL.revokeObjectURL(prepared.previewUrl);
            return;
          }
          newlyCreated.push(prepared);
          if (nextOriginal) rec.originalAttachment = prepared;
          else rec.compressedAttachment = prepared;
          map.set(prepared, rec);
          replacements.set(att, prepared);
        }

        if (!mountedRef.current || composerKeyRef.current !== targetComposerKey || qualityToggleOpRef.current !== opId) {
          revokePreviewUrls(newlyCreated);
          return;
        }
        setAttachments((prev) => {
          const next = prev.map((att) => replacements.get(att) ?? att);
          attachmentsRef.current = next;
          updateDraft(inputRef.current, next);
          return next;
        });
      } catch (err) {
        console.error("Failed to switch image quality:", err);
        if (mountedRef.current && composerKeyRef.current === targetComposerKey) {
          setAttachmentError("Could not switch image quality.");
        }
      } finally {
        adjustBusyAttachments(targetComposerKey, -1);
      }
    });
  }, [adjustBusyAttachments, enqueueAttachmentOp, prepareAttachmentFile, sessionId, updateDraft]);

  const removeAttachment = useCallback((index: number) => {
    setAttachmentError(null);
    setAttachments((prev) => {
      const removed = prev[index];
      const map = variantsByComposerRef.current.get(composerKeyRef.current);
      const record = removed ? map?.get(removed) : undefined;
      if (record && map) {
        revokeVariantUrls(record);
        if (record.compressedAttachment) map.delete(record.compressedAttachment);
        if (record.originalAttachment) map.delete(record.originalAttachment);
      } else if (removed?.type === "uploaded" && removed.previewUrl) {
        URL.revokeObjectURL(removed.previewUrl);
      }
      const next = prev.filter((_, i) => i !== index);
      attachmentsRef.current = next;
      updateDraft(inputRef.current, next);
      return next;
    });
  }, [updateDraft]);

  const insertSlashCommand = useCallback((command: SlashCommandInfo) => {
    const current = inputRef.current;
    const draft = parseSlashDraft(current);
    if (!draft) return;
    const tokenEnd = 1 + draft.query.length;
    const rest = current.slice(tokenEnd);
    applyComposerText(`/${command.name}${rest || " "}`);
  }, [applyComposerText]);

  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    const pastedFiles: File[] = [];
    for (const item of Array.from(e.clipboardData.items)) {
      const file = item.getAsFile();
      if (file) pastedFiles.push(file);
    }
    if (pastedFiles.length > 0) {
      e.preventDefault();
      void addFiles(pastedFiles);
    }
  }, [addFiles]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragActive(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length > 0) {
      void addFiles(files);
    }
  }, [addFiles]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
  }, []);

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragActive(true);
  }, []);

  const handleDragLeave = useCallback(() => {
    if (dragDepthRef.current === 0) return;
    dragDepthRef.current -= 1;
    if (dragDepthRef.current === 0) setDragActive(false);
  }, []);

  const handleInput = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    inputRef.current = value;
    setInput(value);
    updateDraft(value);
    const el = e.target;
    el.style.height = "auto";
    const next = Math.min(el.scrollHeight, 200);
    lastHeightRef.current = next;
    el.style.height = `${next}px`;
  }, [updateDraft]);

  const manualSendBlockedByVoiceJob = !!activeVoiceJob?.serverOwned && isDraftComposerKey(composerKey);
  useEffect(() => setSlashHelpDismissed(false), [composerKey, input]);
  const slashDraft = useMemo(() => recordingView || slashHelpDismissed ? null : parseSlashDraft(input), [input, recordingView, slashHelpDismissed]);
  const exactSlashCommand = useMemo(() => {
    if (!slashDraft || !slashCommandsSupported) return undefined;
    return slashCommands.find((command) => isExactSlashCommand(command, slashDraft.query));
  }, [slashCommands, slashCommandsSupported, slashDraft]);
  const slashSuggestions = useMemo(() => {
    if (!slashDraft || !slashCommandsSupported) return [];
    if (slashDraft.hasArgumentStart && exactSlashCommand) return [];
    return slashCommands
      .filter((command) => matchesSlashQuery(command, slashDraft.query))
      .slice(0, 8);
  }, [exactSlashCommand, slashCommands, slashCommandsSupported, slashDraft]);
  const slashHelpOpen = slashSuggestions.length > 0 || exactSlashCommand !== undefined;
  const agentBusy = Boolean(onAbort);

  useEffect(() => {
    setSelectedSlashCommandIndex(0);
  }, [slashDraft?.query, slashSuggestions.length]);

  /** New chats take it from the launch panel; in an open chat it applies to one message only. */
  const [chosenSendMode, setChosenSendMode] = useState<SendMode>(defaultSendMode);
  const chooseSendMode = useCallback((mode: SendMode) => {
    sendModeChoiceRef.current += 1;
    setChosenSendMode(mode);
  }, []);
  useEffect(() => {
    chooseSendMode(defaultSendMode);
  }, [chooseSendMode, composerKey, defaultSendMode]);
  const nextSendMode: SendMode = isDraft ? defaultSendMode : chosenSendMode;
  const autopilotNext = isAutopilot(nextSendMode);
  const customMode = typeof nextSendMode === "object" ? nextSendMode : undefined;
  const persistent = customMode?.kind === "persistent";
  const modeLabel = persistent ? "Persistent" : customMode ? "Custom Autopilot" : "Autopilot";
  nextSendModeRef.current = nextSendMode;
  // A held dictation goes out by hand, in the mode it was recorded for.
  const heldSendMode = voiceJob?.status === "review" ? voiceJob.sendMode : undefined;
  useEffect(() => {
    if (heldSendMode) chooseSendMode(heldSendMode);
  }, [chooseSendMode, heldSendMode]);

  const handleSend = useCallback((mode: SendMode = nextSendMode) => {
    if (disabled || uploading > 0 || uploadingRef.current > 0 || manualSendBlockedByVoiceJob) return;

    const text = inputRef.current.trim();
    const currentAttachments = attachmentsRef.current;
    if (!text && currentAttachments.length === 0) return;

    for (const att of currentAttachments) {
      if (att.type === "uploaded" && att.previewUrl) {
        URL.revokeObjectURL(att.previewUrl);
      }
    }

    const cleanAttachments: Attachment[] = currentAttachments.map((att) =>
      att.type === "uploaded"
        ? { type: att.type, displayName: att.displayName, mimeType: att.mimeType, size: att.size }
        : att,
    );

    const cleanAttachmentsOrUndefined = cleanAttachments.length > 0 ? cleanAttachments : undefined;
    // A chosen policy never turns into plain steering: the server refuses it while a run is going.
    const selectedMode = onAbort && typeof mode !== "object" ? undefined : mode;

    onClearVoiceJobError?.(composerKey);
    setRecordingCancelled(null);
    haptic("light");
    if (selectedMode) {
      onSend(text || "(attachment)", cleanAttachmentsOrUndefined, selectedMode);
    } else {
      onSend(text || "(attachment)", cleanAttachmentsOrUndefined);
    }
    clearComposer();
    if (selectedMode) chooseSendMode(defaultSendMode);

    if (textareaRef.current && usesSoftKeyboard()) {
      textareaRef.current.blur();
    }
  }, [chooseSendMode, clearComposer, composerKey, defaultSendMode, disabled, manualSendBlockedByVoiceJob, nextSendMode, onAbort, onClearVoiceJobError, onSend, uploading]);

  // The transcript has joined the composer's other content: it all goes, as if Enter was pressed.
  useEffect(() => {
    const target = sendAfterTranscriptRef.current;
    if (!target) return;
    // A dictation held for review stays in the draft; that is the one exception to always sending.
    if (target !== composerKey || voiceJob?.status === "review" || (voiceJob?.status === "error" && voiceJob.retryable !== true)) {
      sendAfterTranscriptRef.current = null;
      return;
    }
    // A failure that can still be retried holds the send until the retry lands.
    if (voice.phase !== "idle" || voiceJob || disabled || uploading > 0) return;
    sendAfterTranscriptRef.current = null;
    handleSend();
  }, [composerKey, disabled, handleSend, uploading, voice.phase, voiceJob]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    const intent = classifyComposerKey(e, {
      composing: composingRef.current,
      usesSoftKeyboard,
      hasFinePointer,
    });
    if (intent === "composing" || intent === "newline") return;
    if (e.key === "Escape" && slashHelpOpen) {
      e.preventDefault();
      e.stopPropagation();
      setSlashHelpDismissed(true);
      textareaRef.current?.focus();
      return;
    }
    if (intent === "send") {
      e.preventDefault();
      handleSend();
      return;
    }
    if (slashSuggestions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedSlashCommandIndex((index) => (index + 1) % slashSuggestions.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedSlashCommandIndex((index) => (index + slashSuggestions.length - 1) % slashSuggestions.length);
        return;
      }
      if (e.key === "Tab" || intent === "submit") {
        e.preventDefault();
        insertSlashCommand(slashSuggestions[selectedSlashCommandIndex] ?? slashSuggestions[0]!);
        return;
      }
    }
    if (intent === "submit") {
      e.preventDefault();
      handleSend();
    }
  }, [handleSend, insertSlashCommand, selectedSlashCommandIndex, slashHelpOpen, slashSuggestions]);

  const hasContent = input.trim().length > 0 || attachments.length > 0;
  const canSend = hasContent && uploading === 0 && !disabled && !manualSendBlockedByVoiceJob;
  const composerVariants = variantsByComposerRef.current.get(composerKey);
  const variantPairs = composerVariants
    ? attachments.flatMap((att) => {
        const rec = composerVariants.get(att);
        return rec ? [[att, rec] as const] : [];
      })
    : [];
  const useOriginalImages = variantPairs.length > 0
    && variantPairs.every(([att, rec]) => att === rec.originalAttachment);
  const anyOriginalOverLimit = variantPairs.some(([, rec]) => rec.originalSize > MAX_ATTACHMENT_SIZE);
  const imageQuality: ComposerImageQualityState | undefined = !recordingView && variantPairs.length > 0
    ? {
        useOriginal: useOriginalImages,
        currentBytes: variantPairs.reduce((sum, [, rec]) => sum + (useOriginalImages ? rec.originalSize : rec.compressedSize), 0),
        originalBytes: variantPairs.reduce((sum, [, rec]) => sum + rec.originalSize, 0),
        disabled: uploading > 0 || (!useOriginalImages && anyOriginalOverLimit),
        disabledReason: !useOriginalImages && anyOriginalOverLimit ? "Original > 10 MB" : undefined,
        onToggle: (next) => { void handleToggleOriginal(next); },
      }
    : undefined;
  const voiceUi = deriveVoiceUiState({
    browserSupported: voice.browserSupported,
    statusAvailable: voice.status?.available === true,
    statusError: voice.statusError,
    voiceError: voice.error,
    voiceJobError,
    showAcceptedConfirmation,
    recorderPhase: voice.phase,
    isCheckingStatus: voice.isCheckingStatus,
    activeVoiceJob: activeVoiceJob
      ? {
          status: activeVoiceJob.status,
          submitMode: activeVoiceJob.submitMode,
          serverOwned: activeVoiceJob.serverOwned,
        }
      : null,
    autoSend,
    hasPendingRecording: hasPendingVoiceRecording,
    persistWarning: voiceJob?.persistWarning ?? null,
    recordingSeconds: voice.elapsedSeconds,
    maxRecordingSeconds: voice.status?.maxDurationSeconds,
    uploadPercent: voiceJob?.uploadPercent,
    nothingHeard: voice.nothingHeard,
  });
  const showVoiceButton = voiceUi.showButton && !hideVoiceInput;
  const collapseTools = layout === "compact"
    || (isMobile && input.trim().length > 0 && (!showVoiceButton || voiceUi.buttonState === "mic"));
  const toggleVoiceRecording = () => {
    if (voice.phase === "recording") {
      stopVoiceRecordingRef.current();
      return;
    }
    setRecordingCancelled(null);
    onClearVoiceJobError?.(composerKey);
    setAutoSend(true);
    pendingCaptureSubmitModeRef.current = null;
    void voice.startRecording();
  };
  useEffect(() => {
    if (!collapseTools) setToolsMenu(null);
  }, [collapseTools]);
  const voiceMessageClassName = voiceUi.tone === "error"
    ? "text-error"
    : voiceUi.tone === "success"
      ? "text-success"
      : voiceUi.tone === "accent"
        ? "text-accent"
        : "text-text-faint";
  const voiceMessage = voiceUi.message ?? (
    recordingCancelled && voice.phase === "idle" && !activeVoiceJob
      ? (recordingCancelled === "nothing-heard" ? "Nothing heard. Recording cancelled." : "Recording cancelled. Nothing sent.")
      : null
  );
  const showAbortControl = Boolean(onAbort && !hasContent);
  const sendTitle = disabled
    ? (disabledHint ?? "Warming up…")
    : onAbort
      ? "Send steering note"
      : autopilotNext
        ? `Start ${modeLabel}`
        : "Send message";
  const submitControlTitle = showAbortControl ? "Stop generating" : sendTitle;
  const modeMenuBindings = bindSendModeMenu(
    "send-mode",
    showAbortControl ? () => { haptic("medium"); onAbort?.(); } : () => handleSend(nextSendMode),
  );
  const handleMenuSend = useCallback((mode: SendMode) => {
    closeSendModeMenu();
    handleSend(mode);
  }, [closeSendModeMenu, handleSend]);
  const modeMenuEnabled = !showAbortControl;
  // Steering goes into the run already going, and a new chat picks its mode on the launch panel.
  const showAutopilotToggle = !isDraft && !onAbort;
  const finishBindings = bindSendModeMenu("voice-finish", () => stopVoiceRecordingRef.current());
  // Holding Finish offers what holding Send does, when Finish is going to send.
  const finishMenuEnabled = voice.phase === "recording" && autoSend && showAutopilotToggle;
  const finishWithMode = (mode: SendMode) => {
    closeSendModeMenu();
    chooseSendMode(mode);
    stopVoiceRecordingRef.current(mode);
  };
  const autopilotHint = customMode?.kind === "custom-autopilot" ? `Minimum: ${formatMinimums(customMode)}`
    : persistent ? `Persistent: ${PERSISTENT_HINT}` : "Autopilot keeps going until done. Questions still wait for you.";
  const autopilotToggle = showAutopilotToggle && (
    <button
      type="button"
      onClick={() => {
        haptic("selection");
        chooseSendMode(autopilotNext ? "interactive" : "autopilot");
      }}
      aria-pressed={autopilotNext}
      aria-label="Autopilot"
      title={autopilotNext
        ? "Autopilot is on for this message: Copilot keeps going until the task is done. Click to turn it off."
        : "Turn on Autopilot for this message: Copilot keeps going on its own until the task is done"}
      data-autopilot-toggle={autopilotNext ? "on" : "off"}
      className={cx(
        "flex h-10 flex-shrink-0 items-center justify-center gap-1.5 rounded-full transition-colors md:h-8",
        !recordingView && "ml-auto mb-1 md:mb-2",
        DS.focus,
        autopilotNext
          ? "w-10 text-agent hover:bg-bg-hover/60 md:w-8 @[40rem]/chat:w-auto @[40rem]/chat:px-2.5"
          : "w-10 text-text-muted hover:text-text-primary md:w-8",
      )}
    >
      <AutopilotIcon size={17} />
      {autopilotNext && <span className="hidden text-xs font-medium @[40rem]/chat:inline">{modeLabel}</span>}
    </button>
  );

  const autoSendToggle = (
    <button
      type="button"
      onClick={() => {
        haptic("selection");
        setAutoSend((on) => !on);
      }}
      aria-pressed={autoSend}
      aria-label="Auto-send"
      title={autoSend ? "Auto-send is on: Finish sends your words" : "Auto-send is off: Finish puts your words in the composer"}
      className={cx(
        "flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full transition-colors md:h-8 md:w-8",
        DS.focus,
        autoSend ? "text-accent hover:text-accent-hover" : "text-text-muted hover:text-text-primary",
      )}
    >
      <AutoSendIcon on={autoSend} />
    </button>
  );

  return (
    <div className="shrink-0" onKeyDown={handleRecordingEscape}>
      <div className={COMPOSER_RAIL_CLASS}>

        {attachmentError && !recordingView && (
          <div className="mb-2 truncate text-xs text-error" role="alert" title={attachmentError}>
            {attachmentError}
          </div>
        )}

        {voiceMessage && (
          <div
            className={cx(
              "mb-2 flex flex-wrap items-center gap-x-1 text-xs",
              voiceMessageClassName,
              recordingView && voiceUi.tone !== "error" && "sr-only",
            )}
          >
            <span
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              {voiceMessage}
            </span>
            {voiceUi.detail && !recordingView && <span className="tabular-nums">{voiceUi.detail}</span>}
            {canRetryVoiceJobUpload && (
              <button
                type="button"
                onClick={() => onRetryVoiceJobUpload?.(composerKey)}
                aria-label="Try sending voice message again"
                className="rounded-sm font-medium underline underline-offset-2 transition-colors hover:text-error-hover focus:outline-none focus:ring-2 focus:ring-error/40"
              >
                Try again
              </button>
            )}
            {canDiscardVoiceRecording && (
              <button
                type="button"
                onClick={() => {
                  sendAfterTranscriptRef.current = null;
                  onDiscardVoiceRecording?.(composerKey);
                }}
                aria-label="Discard the unsent voice recording"
                className="rounded-sm font-medium underline underline-offset-2 transition-colors hover:text-error-hover focus:outline-none focus:ring-2 focus:ring-error/40"
              >
                Discard
              </button>
            )}
          </div>
        )}

        {voiceJob?.status === "review" && voiceJob.review && !recordingView && hasContent && <VoiceReviewLine review={voiceJob.review} />}

        {slashHelpOpen && (
          <div
            className={`mb-2 overflow-hidden p-1 ${DS.surface.floating}`}
            role="listbox"
            aria-label="Slash command suggestions"
            onKeyDown={(event) => { if (event.key === "Escape") handleKeyDown(event); }}
          >
            {slashSuggestions.length > 0 ? (
              slashSuggestions.map((command, index) => {
                const commandDisabled = agentBusy && !command.allowDuringAgentExecution;
                return (
                  <button
                    key={command.name}
                    type="button"
                    role="option"
                    aria-selected={index === selectedSlashCommandIndex}
                    disabled={commandDisabled}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => insertSlashCommand(command)}
                    title={commandDisabled ? "This command cannot run while the agent is busy." : undefined}
                    className={`block w-full rounded-md px-2.5 py-1.5 text-left text-sm transition-colors ${
                      index === selectedSlashCommandIndex
                        ? "bg-bg-hover text-text-primary"
                        : "text-text-secondary hover:bg-bg-hover/60"
                    } ${commandDisabled ? "cursor-not-allowed opacity-50" : ""}`}
                  >
                    <span className="flex items-center justify-between gap-3">
                      <span className="font-medium text-text-primary">/{command.name}</span>
                      {command.input?.hint && (
                        <span className="truncate text-xs text-text-faint">{command.input.hint}</span>
                      )}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-text-muted">
                      {command.description}
                    </span>
                  </button>
                );
              })
            ) : exactSlashCommand ? (
              <div className="px-3 py-2 text-sm">
                <div className="font-medium text-text-primary">/{exactSlashCommand.name}</div>
                <div className="mt-0.5 text-xs text-text-muted">{exactSlashCommand.description}</div>
                {exactSlashCommand.input?.hint && (
                  <div className="mt-1 text-xs text-text-faint">
                    {exactSlashCommand.input.required ? "Required: " : "Hint: "}
                    {exactSlashCommand.input.hint}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        )}

        {showAutopilotToggle && autopilotNext && (
          <div className="mb-2 flex min-w-0 items-center gap-1.5 px-1 text-xs text-text-secondary" data-autopilot-hint>
            <AutopilotIcon size={12} className="text-agent" />
            <span className="min-w-0" title={layout === "compact" ? autopilotHint : undefined}>
              {layout === "compact" && !customMode ? "Autopilot" : autopilotHint}
            </span>
            <button type="button" className={cx(DS.focus, DS.button.size.md, "shrink-0 underline @max-[28rem]/chat:px-0")}
              title={persistent ? undefined : PERSISTENT_HINT}
              onClick={() => chooseSendMode(persistent ? "autopilot" : PERSISTENT_MODE)}>
              {persistent ? "Use Autopilot" : "Use Persistent"}
            </button>
          </div>
        )}
        <div
          className={`relative flex flex-col ${DS.surface.composer} ${dragActive ? "ring-1 ring-text-secondary" : ""}`}
          data-draft-in-flight={uploading > 0 || voice.phase !== "idle" || (activeVoiceJob && !activeVoiceJob.safeToLeave)
            || sendAfterTranscriptRef.current === composerKey
            ? "busy" : attachments.some((item) => item.type === "uploaded" && item.previewUrl) ? "image" : undefined}
          onDrop={handleDrop}
          onDragOver={handleDragOver}
          onDragEnter={handleDragEnter}
          onDragLeave={handleDragLeave}
        >
          {dragActive && (
            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center gap-2 rounded-2xl bg-surface-overlay/95 text-sm font-medium text-text-primary">
              <Paperclip size={16} aria-hidden="true" />
              Drop files to attach
            </div>
          )}
          <ComposerAttachmentTray
            attachments={attachments}
            uploadingCount={uploading}
            onRemove={recordingView ? undefined : removeAttachment}
            imageQuality={imageQuality}
          />
          <div
            ref={composerRowRef}
            role={recordingView ? "group" : undefined}
            aria-label={recordingView ? "Voice recording" : undefined}
            tabIndex={recordingView ? -1 : undefined}
            className={cx("flex gap-x-0.5 focus:outline-none", stacked && "flex-wrap", recordingView ? "items-center" : "items-end")}
          >
          {recordingView ? (
            <>
              <button
                ref={finishRecordingRef}
                type="button"
                {...(finishMenuEnabled ? finishBindings : { onClick: finishBindings.onClick })}
                disabled={voice.phase !== "recording"}
                aria-haspopup={finishMenuEnabled ? "menu" : undefined}
                aria-expanded={finishMenuEnabled ? sendModeMenu?.id === "voice-finish" : undefined}
                style={{ WebkitTouchCallout: "none" } as React.CSSProperties}
                className={cx(
                  "ml-1 flex h-10 w-10 flex-shrink-0 select-none touch-manipulation items-center justify-center rounded-full transition-colors md:ml-2 md:h-8 md:w-8",
                  DS.focus,
                  voice.phase === "recording" ? DS.button.variant.primary : "cursor-not-allowed bg-bg-hover text-text-faint",
                  isSendModeMenuTarget("voice-finish") && "scale-[0.97]",
                )}
                title={voiceUi.buttonTitle}
                aria-label={voiceUi.buttonTitle}
              >
                {voice.phase !== "recording" ? (
                  <Loader2 size={16} className="animate-spin motion-reduce:animate-none" />
                ) : autoSend ? (
                  <ArrowUp size={17} strokeWidth={2.25} />
                ) : (
                  <Check size={17} strokeWidth={2.5} />
                )}
              </button>
              {autopilotToggle}
              {autoSendToggle}
            </>
          ) : collapseTools ? (
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setToolsMenu((open) => (open ? null : { x: rect.left, y: rect.top - 4 }));
              }}
              className={cx(
                "ml-1",
                COMPOSER_TOOL_BUTTON_CLASS,
                extraTool?.active ? "text-accent hover:text-accent-hover" : "text-text-muted hover:text-text-primary",
              )}
              title="More tools"
              aria-label="More tools"
              aria-haspopup="menu"
              aria-expanded={Boolean(toolsMenu)}
            >
              <MoreHorizontal size={18} />
            </button>
          ) : (
            <>
              <button
                onClick={() => fileInputRef.current?.click()}
                className={cx("ml-1", COMPOSER_TOOL_BUTTON_CLASS, "text-text-muted hover:text-text-primary")}
                title="Attach file"
                aria-label="Attach file"
                type="button"
              >
                <Paperclip size={18} />
              </button>
              {extraTool && (
                <button
                  type="button"
                  onClick={extraTool.onSelect}
                  disabled={extraTool.disabled}
                  aria-pressed={extraTool.active}
                  title={extraTool.title}
                  aria-label={extraTool.label}
                  className={cx(
                    COMPOSER_TOOL_BUTTON_CLASS,
                    extraTool.active ? "text-accent hover:text-accent-hover" : "text-text-muted hover:text-text-primary disabled:text-text-faint/60",
                  )}
                >
                  {extraTool.icon}
                </button>
              )}
              {showVoiceButton && (
                <button
                  onClick={toggleVoiceRecording}
                  disabled={voiceUi.buttonDisabled}
                  className={cx(
                    COMPOSER_TOOL_BUTTON_CLASS,
                    voice.phase === "recording"
                      ? "text-error hover:text-error-hover"
                      : "text-text-muted hover:text-text-primary disabled:text-text-faint/60",
                  )}
                  title={voiceUi.buttonTitle}
                  aria-label={voiceUi.buttonTitle}
                  type="button"
                >
                  {voiceUi.buttonState === "spinner" ? (
                    <Loader2 size={18} className="animate-spin" />
                  ) : voiceUi.buttonState === "stop" ? (
                    <Square size={16} fill="currentColor" />
                  ) : (
                    <Mic size={18} />
                  )}
                </button>
              )}
            </>
          )}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files) void addFiles(Array.from(e.target.files));
              e.target.value = "";
            }}
          />
          <textarea
            ref={textareaRef}
            value={input}
            onChange={handleInput}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; }}
            onBlur={() => { composingRef.current = false; }}
            onPaste={handlePaste}
            enterKeyHint="enter"
            placeholder={placeholder}
            rows={1}
            className={cx(
              "min-w-0 max-h-[min(200px,30cqh)] resize-none bg-transparent text-base leading-6 text-text-primary placeholder:text-text-faint focus:outline-none md:text-sm",
              stacked ? "order-first min-h-10 basis-full px-3 py-2" : "min-h-12 flex-1 py-3 pl-1 pr-2",
              recordingView && "hidden",
            )}
          />
          {recordingView && (
            <div className={cx("flex h-12 min-w-0 items-center gap-2", stacked ? "order-first basis-full px-3" : "flex-1 pl-1 pr-2", DS.motion.reveal)}>
              <div className="h-8 min-w-0 flex-1">
                <VoiceRecordingWave getLevel={voice.getLevel} live={voice.phase === "recording"} />
              </div>
              {voiceUi.silenceNotice && (
                <span className={cx("min-w-0 truncate text-xs font-medium", DS.tone.warning)} aria-hidden="true">{voiceUi.silenceNotice}</span>
              )}
              {voiceUi.limitNotice && (
                <span className="min-w-0 truncate text-xs font-medium text-accent" aria-hidden="true">{voiceUi.limitNotice}</span>
              )}
              {voiceUi.recordingClock && (
                <span className="shrink-0 text-xs tabular-nums text-text-muted" aria-hidden="true">{voiceUi.recordingClock}</span>
              )}
            </div>
          )}
          {recordingView ? (
            <button
              type="button"
              onClick={cancelVoiceRecording}
              disabled={!canCancelRecording}
              className={cx("ml-auto mr-1 md:w-8", COMPOSER_TOOL_BUTTON_CLASS, DS.focus, "text-text-muted hover:text-text-primary disabled:text-text-faint/60")}
              title="Discard this recording without sending (Esc)"
              aria-label="Cancel voice recording"
            >
              <X size={18} />
            </button>
          ) : (
          <>
          {autopilotToggle}
          <div
            className={cx("mb-1 mr-1 flex-shrink-0 select-none touch-manipulation md:mb-2 md:mr-2", !showAutopilotToggle && "ml-auto", isSendModeMenuTarget("send-mode") && "scale-[0.97]")}
            style={{ WebkitTouchCallout: "none" } as React.CSSProperties}
            onClick={modeMenuBindings.onClick}
            onContextMenu={modeMenuEnabled ? modeMenuBindings.onContextMenu : undefined}
            onTouchStart={modeMenuEnabled ? modeMenuBindings.onTouchStart : undefined}
            onTouchMove={modeMenuEnabled ? modeMenuBindings.onTouchMove : undefined}
            onTouchEnd={modeMenuEnabled ? modeMenuBindings.onTouchEnd : undefined}
            onTouchCancel={modeMenuEnabled ? modeMenuBindings.onTouchCancel : undefined}
          >
            <button
              aria-disabled={!showAbortControl && !canSend}
              aria-haspopup={modeMenuEnabled ? "menu" : undefined}
              aria-expanded={modeMenuEnabled ? sendModeMenu?.id === "send-mode" : undefined}
              tabIndex={!showAbortControl && !canSend ? -1 : undefined}
              className={`flex h-10 w-10 items-center justify-center rounded-full transition-colors md:h-8 md:w-8 ${DS.focus} ${
                showAbortControl || canSend
                  ? DS.button.variant.primary
                  : "cursor-not-allowed bg-bg-hover text-text-faint"
              }`}
              title={submitControlTitle}
              aria-label={submitControlTitle}
              type="button"
            >
              {showAbortControl ? (
                <Square size={11} fill="currentColor" />
              ) : (
                <ArrowUp size={17} strokeWidth={2.25} />
              )}
            </button>
          </div>
          </>
          )}
          </div>
        </div>
        {toolsMenu && collapseTools && !recordingView && (
          <ContextMenu position={toolsMenu} placement="above" onClose={() => setToolsMenu(null)}>
            <CtxItem
              icon={<Paperclip size={16} aria-hidden="true" />}
              label="Attach file"
              onClick={() => {
                setToolsMenu(null);
                fileInputRef.current?.click();
              }}
            />
            {extraTool && (
              <CtxItem
                icon={<span className={cx("flex size-4 items-center justify-center [&>svg]:size-4", extraTool.active && "text-accent")} aria-hidden="true">{extraTool.icon}</span>}
                label={extraTool.label}
                title={extraTool.title}
                disabled={extraTool.disabled}
                onClick={() => {
                  setToolsMenu(null);
                  extraTool.onSelect();
                }}
              />
            )}
            {showVoiceButton && (
              <CtxItem
                icon={<Mic size={16} aria-hidden="true" />}
                label="Voice message"
                title={voiceUi.buttonTitle}
                disabled={voiceUi.buttonDisabled}
                onClick={() => {
                  setToolsMenu(null);
                  toggleVoiceRecording();
                }}
              />
            )}
          </ContextMenu>
        )}
        {sendModeMenu?.id === "send-mode" && !recordingView && (
          <ContextMenu position={sendModeMenu} onClose={closeSendModeMenu}>
            <div className="px-3 py-2 text-xs text-text-muted">
              Send options
            </div>
            <CtxDivider />
            <CtxItem
              icon={<span className="h-[14px] w-[14px]" aria-hidden="true" />}
              label="Send with Autopilot"
              onClick={() => handleMenuSend("autopilot")}
              disabled={!canSend}
              title="Let Copilot continue until task complete, error, stop, or limit."
            />
            {showAutopilotToggle && <CtxItem
              label="Send with Persistent"
              title={PERSISTENT_HINT}
              disabled={!canSend}
              onClick={() => handleMenuSend(PERSISTENT_MODE)}
            />}
          </ContextMenu>
        )}
        {sendModeMenu?.id === "voice-finish" && finishMenuEnabled && (
          <ContextMenu position={sendModeMenu} onClose={closeSendModeMenu}>
            <div className="px-3 py-2 text-xs text-text-muted">
              Send options
            </div>
            <CtxDivider />
            <CtxItem
              icon={<span className="h-[14px] w-[14px]" aria-hidden="true" />}
              label="Send with Autopilot"
              onClick={() => finishWithMode("autopilot")}
              title="Let Copilot continue until task complete, error, stop, or limit."
            />
            <CtxItem label="Send with Persistent" title={PERSISTENT_HINT} onClick={() => finishWithMode(PERSISTENT_MODE)} />
          </ContextMenu>
        )}
      </div>
    </div>
  );
}

/** True when the focused control has been removed, leaving keyboard focus nowhere useful. */
function focusWasDropped(): boolean {
  const active = document.activeElement;
  return !active || active === document.body || !active.isConnected;
}
