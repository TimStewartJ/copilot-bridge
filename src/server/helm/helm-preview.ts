import type { AppContext } from "../app-context.js";
import type { HelmPanePreview } from "../../shared/helm-preview.js";
import { getPersistedRunNotice } from "../session-view.js";

export const UI_PREVIEW_MAX_LENGTH = 200;

const HEADING_ONLY_MAX_LENGTH = 60;
const TABLE_SEPARATOR_LINE = /^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/;

/** Collapses whitespace and caps plain preview text on a clean word boundary. */
export function capPreviewText(text: string, maxLength = UI_PREVIEW_MAX_LENGTH): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const chars = Array.from(normalized);
  if (chars.length <= maxLength) return normalized;
  const slice = chars.slice(0, Math.max(1, maxLength - 1)).join("");
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxLength * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}…`;
}

function replaceWikilinks(text: string): string {
  return text.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_match, rawPath: string, label?: string) => {
    const trimmedLabel = label?.trim();
    if (trimmedLabel) return trimmedLabel;
    const segments = rawPath.trim().split("/").filter(Boolean);
    return segments.at(-1) ?? rawPath.trim();
  });
}

function isTableParagraph(paragraph: string): boolean {
  const lines = paragraph.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.length >= 2 && lines.every((line) => line.includes("|"))
    && lines.some((line) => TABLE_SEPARATOR_LINE.test(line));
}

function isShortHeadingParagraph(paragraph: string): boolean {
  const lines = paragraph.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.length === 1 && /^#{1,6}\s+\S/.test(lines[0]!) && lines[0]!.length <= HEADING_ONLY_MAX_LENGTH;
}

function stripInlineMarkdown(paragraph: string): string {
  return paragraph
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s*[-*+]\s+(?:\[[ xX]\]\s+)?/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/[*_~]{1,3}/g, "");
}

/** Converts a completed assistant reply into a safe, plain UI preview snippet. */
export function formatReplyPreview(content: string): string {
  if (!content.trim()) return "";
  const hasCodeFence = /(?:```|~~~)[\s\S]*?(?:```|~~~)/.test(content);
  const withoutFences = replaceWikilinks(
    content.replace(/```[\s\S]*?```/g, " ").replace(/~~~[\s\S]*?~~~/g, " "),
  );
  const paragraphs = withoutFences.split(/\r?\n\s*\r?\n/);
  let sawTable = false;
  const candidates: Array<{ text: string; shortHeading: boolean }> = [];
  for (const raw of paragraphs) {
    if (!raw.trim()) continue;
    if (isTableParagraph(raw)) {
      sawTable = true;
      continue;
    }
    const text = capPreviewText(stripInlineMarkdown(raw));
    if (text) candidates.push({ text, shortHeading: isShortHeadingParagraph(raw) });
  }
  const chosen = candidates.length > 1 && candidates[0]!.shortHeading ? candidates[1]!.text : candidates[0]?.text;
  if (chosen) return chosen;
  if (hasCodeFence) return "[Code snippet]";
  if (sawTable) return "[Table]";
  return "";
}

function oldestWaitingPreview(ctx: AppContext, sessionId: string): HelmPanePreview {
  const pending = ctx.eventBusRegistry.getBus(sessionId)?.getPendingInteractionIndex();
  const candidates: Array<{ at: string; order: number; text: string }> = [];
  let order = 0;
  for (const req of pending?.pendingUserInputs ?? []) {
    const text = formatReplyPreview(req.question) || capPreviewText(req.question);
    if (text) candidates.push({ at: req.requestedAt ?? "", order: order++, text });
  }
  for (const req of pending?.pendingElicitations ?? []) {
    const text = formatReplyPreview(req.message) || capPreviewText(req.message);
    if (text) candidates.push({ at: req.requestedAt ?? "", order: order++, text });
  }
  for (const req of pending?.pendingShellAuths ?? []) {
    const prompt = req.inputKind === "secret" ? "" : capPreviewText(req.prompt, 120);
    const text = prompt ? `Waiting for ${req.program}: ${prompt}` : `Waiting for ${req.program}`;
    candidates.push({ at: req.requestedAt ?? "", order: order++, text });
  }
  candidates.sort((a, b) => {
    if (a.at && b.at) return a.at.localeCompare(b.at) || a.order - b.order;
    if (a.at) return -1;
    if (b.at) return 1;
    return a.order - b.order;
  });
  return { text: candidates[0]?.text ?? "Needs your answer", tone: "attention" };
}

export interface HelmPanePreviewOptions {
  isHelm: boolean;
  turnCount?: number;
  cardSection?: string;
  title?: string | null;
}

/** Single priority rule for compact Multi-view previews across Helm and pinned chats. */
export function buildHelmPanePreview(
  ctx: AppContext,
  sessionId: string,
  options: HelmPanePreviewOptions,
): HelmPanePreview | undefined {
  if (ctx.sessionManager.getPendingUserInputCount(sessionId) > 0) {
    return oldestWaitingPreview(ctx, sessionId);
  }

  const runState = ctx.sessionManager.getSessionRunState(sessionId);
  const storedReply = ctx.sessionMetaStore.getMeta(sessionId)?.lastReplyPreview;

  if (runState === "idle") {
    const notice = getPersistedRunNotice(ctx, sessionId);
    if (notice) {
      if ((notice.kind === "error" || notice.kind === "interrupted") && notice.message?.trim()) {
        return { text: capPreviewText(notice.message), tone: "error" };
      }
      if ((notice.kind === "stopped" || notice.kind === "interrupted") && notice.content?.trim()) {
        const snippet = formatReplyPreview(notice.content) || capPreviewText(notice.content);
        if (snippet) return { text: capPreviewText(`Stopped · ${snippet}`), tone: "muted" };
      }
      if (notice.kind === "stopped" && !storedReply) {
        return { text: "Stopped", tone: "muted" };
      }
    }
  }

  if (storedReply) return { text: storedReply, tone: "normal" };

  if (runState === "busy" || runState === "stalled") {
    const intent = ctx.eventBusRegistry.getBus(sessionId)?.getIntentText().trim();
    if (intent && intent !== options.title?.trim()) {
      return { text: capPreviewText(intent), tone: "muted" };
    }
    return { text: runState === "stalled" ? "Stalled" : "Working…", tone: "muted" };
  }

  if (options.isHelm && (options.turnCount ?? 0) === 0) {
    return { text: options.cardSection ?? "Ask Helm anything.", tone: "muted" };
  }

  if (storedReply === "") return { text: "No reply yet", tone: "muted" };
  return undefined;
}
