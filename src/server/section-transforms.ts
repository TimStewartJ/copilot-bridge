import { isRecord } from "../shared/is-record.js";
import {
  applyAdaptiveReplyDirective,
  applyConciseReplyDirective,
  createCodeChangeRulesTransform,
  createCodingModeStatementRemover,
  removeCliOutputSurfaceNote,
  removeConciseReplyDirective,
  removeGenericToolGuidance,
  rewriteRuntimeWorkGuidance,
} from "./session-instructions.js";

/** A section transform as data: it can be sent to a worker and fingerprinted. */
export type SectionTransformSpec = { section: string } & (
  | { kind: "coding-mode"; preamble: string; tone?: string }
  | { kind: "output-surface" }
  | { kind: "tool-guidance" }
  | { kind: "work-guidance" }
  | { kind: "reply-length"; detail: "adaptive" | "concise" | "full" }
  | { kind: "code-rules"; staging?: string }
  /** The user's text; empty leaves the section out. In a group it covers only its own text. */
  | { kind: "user"; text: string }
  /** Not a transform: the text a static replacement gives, so a group around it can find it. */
  | { kind: "known"; text: string }
  /** The CLI's own text, noted for a group around it. */
  | { kind: "keep" }
);

type Transform = (content: string) => string;

/** A stretch of a group's text: its own, or a section inside it. */
export interface GroupStretch {
  text: string;
  inner: boolean;
}

const JOIN = "\n\n";

function joinTexts(texts: readonly string[]): string {
  return texts.filter(Boolean).join(JOIN);
}

/** Finds the sections inside a group by their rendered text, which must fill whole lines. */
export function splitGroup(content: string, innerTexts: readonly string[]): GroupStretch[] {
  const found: Array<{ start: number; end: number }> = [];
  for (const text of [...innerTexts].map((inner) => inner.trim()).filter(Boolean).sort((a, b) => b.length - a.length)) {
    for (let start = content.indexOf(text); start >= 0; start = content.indexOf(text, start + 1)) {
      const end = start + text.length;
      const wholeLines = /(?:^|\n)[^\S\n]*$/.test(content.slice(0, start)) && /^\s*?(?:\n|$)/.test(content.slice(end));
      if (!wholeLines || found.some((other) => start < other.end && end > other.start)) continue;
      found.push({ start, end });
      break;
    }
  }
  const stretches: GroupStretch[] = [];
  const add = (start: number, end: number, inner: boolean) => {
    const text = content.slice(start, end).trim();
    if (text) stretches.push({ text, inner });
  };
  let at = 0;
  for (const { start, end } of found.sort((a, b) => a.start - b.start)) {
    add(at, start, false);
    add(start, end, true);
    at = end;
  }
  add(at, content.length, false);
  return stretches;
}

export function ownText(stretches: readonly GroupStretch[]): string {
  return joinTexts(stretches.filter((stretch) => !stretch.inner).map((stretch) => stretch.text));
}

/** Where the user's text continues with `own`: the paragraph holding its first line still there. */
function continuesAt(text: string, own: string): number {
  for (const line of own.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const at = `\n${text}\n`.indexOf(`\n${line}\n`);
    if (at < 0) continue;
    const gap = at === 0 ? -1 : text.lastIndexOf(JOIN, at - 1);
    return gap < 0 ? 0 : gap + JOIN.length;
  }
  return -1;
}

/** Puts the user's text where the group's own stretches were, leaving its sections in place. */
export function replaceOwnText(stretches: readonly GroupStretch[], text: string): GroupStretch[] {
  if (!stretches.some((stretch) => stretch.inner)) return text ? [{ text, inner: false }] : [];
  const own = stretches.filter((stretch) => !stretch.inner);
  const chunks = own.map(() => "");
  let rest = text.trim();
  for (let index = 0; index < own.length;) {
    let next = index + 1;
    let cut = -1;
    while (next < own.length && (cut = continuesAt(rest, own[next]!.text)) < 0) next++;
    chunks[index] = (cut < 0 ? rest : rest.slice(0, cut)).trim();
    if (cut < 0) break;
    rest = rest.slice(cut);
    index = next;
  }
  const placed = stretches.map((stretch) => stretch.inner ? stretch : { ...stretch, text: chunks[own.indexOf(stretch)]! });
  if (own.length === 0 && rest) placed.unshift({ text: rest, inner: false });
  return placed.filter((stretch) => stretch.text);
}

function toTransform(spec: SectionTransformSpec, kept: ReadonlyMap<string, string>, onUserText?: UserTextListener): Transform | undefined {
  switch (spec.kind) {
    case "coding-mode": return createCodingModeStatementRemover(spec.preamble, spec.tone);
    case "output-surface": return removeCliOutputSurfaceNote;
    case "tool-guidance": return removeGenericToolGuidance;
    case "work-guidance": return rewriteRuntimeWorkGuidance;
    case "reply-length": return spec.detail === "concise" ? applyConciseReplyDirective
      : spec.detail === "adaptive" ? applyAdaptiveReplyDirective : removeConciseReplyDirective;
    case "code-rules": return createCodeChangeRulesTransform(spec.staging);
    case "keep": return (content) => content;
    case "user": return (content) => {
      // The CLI renders a group after the sections in it, so their results are in its text.
      const others = [...kept].flatMap(([section, text]) => section === spec.section ? [] : [text]);
      const result = replaceOwnText(splitGroup(content, others), spec.text);
      onUserText?.(spec.section, result.filter((stretch) => !stretch.inner).map((stretch) => stretch.text));
      return joinTexts(result.map((stretch) => stretch.text));
    };
    case "known": return undefined;
    // A newer Bridge may name a transform this worker does not have.
    default: return undefined;
  }
}

type UserTextListener = (section: string, texts: string[]) => void;

export function buildSectionTransforms(
  specs: readonly SectionTransformSpec[], onUserText?: UserTextListener,
): Record<string, { action: Transform }> {
  const kept = new Map(specs.flatMap((spec) => spec.kind === "known" ? [[spec.section, spec.text] as const] : []));
  const replaces = specs.some((spec) => spec.kind === "user");
  return Object.fromEntries(specs.flatMap((spec) => {
    const transform = toTransform(spec, kept, onUserText);
    if (!transform) return [];
    // Default configs keep the plain functions, so rebuilt configs stay deep-equal.
    const action: Transform = replaces ? (content) => {
      const result = transform(content);
      kept.set(spec.section, result);
      return result;
    } : transform;
    return [[spec.section, { action }]];
  }));
}

/** Reads specs that crossed a wire. */
export function parseSectionTransforms(value: unknown): SectionTransformSpec[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((spec: unknown): spec is SectionTransformSpec =>
    isRecord(spec) && typeof spec.section === "string" && typeof spec.kind === "string"
    && (!["user", "known"].includes(spec.kind) || typeof spec.text === "string")
    && (spec.kind !== "coding-mode" || typeof spec.preamble === "string"));
}
