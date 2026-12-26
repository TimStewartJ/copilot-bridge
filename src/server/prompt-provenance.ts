import type { PromptCustomizablePart, PromptPart } from "../shared/prompt-inspector.js";
import { pieceText, type PromptPiece } from "./prompt-pieces.js";
import { sectionTitle, type SectionDefault } from "./prompt-sections.js";

type SectionTransform = (content: string) => string;

/** What the config builder added to one session's system prompt, noted while building it. */
export class PromptProvenance {
  /** Each entry is one unbroken run of text in the prompt. */
  readonly runs: PromptPiece[][] = [];
  /** What each section transform was given and returned, by section id. */
  readonly rewrites = new Map<string, Array<{ before: string; after: string }>>();

  /** The user's section texts, in the stretches they were placed in, by section id. */
  readonly userTexts = new Map<string, string[]>();
  readonly sectionDefaults: SectionDefault[] = [];
  readonly candidates: PromptCustomizablePart[] = [];

  addRun(pieces: readonly PromptPiece[]): void {
    if (pieces.length) this.runs.push([...pieces]);
  }

  /** Notes what a section transform was given and returned; the result is passed on untouched. */
  recordTransform(section: string, transform: SectionTransform): SectionTransform {
    return (before) => {
      const after = transform(before);
      this.rewrites.set(section, [...this.rewrites.get(section) ?? [], { before, after }]);
      return after;
    };
  }
}

/** An instruction file the CLI loaded by itself. */
export interface InstructionSource {
  path: string;
  content: string;
}

type Claim = PromptPart;

interface Block {
  name: string;
  start: number;
  end: number;
}

/** A tagged block this long is split again by the tags inside it. */
const LARGE_BLOCK_LENGTH = 6_000;
const UNTITLED = "CLI instructions";
const SKILL_LIST_TAG = "available_skills";
const INSTRUCTION_TAG = "custom_instruction";

function occurrences(prompt: string, text: string): number[] {
  const found: number[] = [];
  for (let at = prompt.indexOf(text); at >= 0; at = prompt.indexOf(text, at + text.length)) found.push(at);
  return found;
}

function clip(start: number, end: number, taken: readonly Claim[]): Array<{ start: number; end: number }> {
  const free: Array<{ start: number; end: number }> = [];
  let at = start;
  for (const claim of taken.filter((entry) => entry.end > start && entry.start < end).sort((a, b) => a.start - b.start)) {
    if (claim.start > at) free.push({ start: at, end: claim.start });
    at = Math.max(at, claim.end);
  }
  if (at < end) free.push({ start: at, end });
  return free;
}

function addClaim(claims: Claim[], part: Claim): boolean {
  const free = clip(part.start, part.end, claims);
  const { original, ...labels } = part;
  // The CLI's own text is shown once, on the first stretch that is not claimed already.
  free.forEach((range, index) => claims.push({ ...labels, ...range, ...(index === 0 && original !== undefined ? { original } : {}) }));
  return free.length > 0;
}

function claimRun(prompt: string, pieces: readonly PromptPiece[], claims: Claim[]): string[] {
  const whole = pieceText(pieces);
  const text = whole.trim();
  if (!text) return [];
  const found = occurrences(prompt, text);
  if (found.length === 1) {
    // The CLI may trim the run, so offsets are counted from its first visible character.
    const origin = found[0]! - whole.indexOf(text);
    let offset = origin;
    for (const { text: pieceBody, ...labels } of pieces) {
      const start = Math.max(offset, found[0]!);
      offset += pieceBody.length;
      const end = Math.min(offset, found[0]! + text.length);
      if (end > start) addClaim(claims, { ...labels, start, end });
    }
    return [];
  }
  if (found.length === 0) {
    return pieces.length > 1 ? pieces.flatMap((piece) => claimRun(prompt, [piece], claims)) : [pieces[0]!.title];
  }
  for (const start of found) {
    addClaim(claims, {
      start, end: start + text.length, title: pieces[0]!.title, origin: "unknown",
      reason: "This text appears more than once, so its source is not certain.",
    });
  }
  return [];
}

interface Hunk {
  before: string;
  start: number;
  end: number;
  /** Neighbouring lines, for a removal that leaves nothing of its own to point at. */
  neighbours: Array<{ start: number; end: number; text: string }>;
}

function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** Line-by-line differences, with offsets into `after`. */
export function diffLines(beforeText: string, afterText: string): Hunk[] {
  const before = splitLines(beforeText);
  const after = splitLines(afterText);
  const same = (i: number, j: number) => before[i]!.trimEnd() === after[j]!.trimEnd();
  const width = after.length + 1;
  const common = new Uint32Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      common[i * width + j] = same(i, j)
        ? common[(i + 1) * width + j + 1]! + 1
        : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }
  const offsets = [0];
  for (const line of after) offsets.push(offsets.at(-1)! + line.length);
  const line = (j: number) => j >= 0 && j < after.length ? [{ start: offsets[j]!, end: offsets[j + 1]!, text: after[j]! }] : [];
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && same(i, j)) { i++; j++; continue; }
    const fromBefore = i;
    const fromAfter = j;
    while ((i < before.length || j < after.length) && !(i < before.length && j < after.length && same(i, j))) {
      if (j >= after.length || (i < before.length && common[(i + 1) * width + j]! >= common[i * width + j + 1]!)) i++;
      else j++;
    }
    hunks.push({
      before: before.slice(fromBefore, i).join(""), start: offsets[fromAfter]!, end: offsets[j]!,
      neighbours: [...line(fromAfter - 1), ...line(j)],
    });
  }
  return hunks;
}

function claimRewrites(prompt: string, provenance: PromptProvenance, claims: Claim[]): string[] {
  const missing: string[] = [];
  for (const [section, records] of provenance.rewrites) {
    const title = sectionTitle(section);
    // The CLI renders a section again when tools change; the last one found is the one sent.
    const record = [...records].reverse().find(({ after }) => after.trim() && occurrences(prompt, after.trim()).length === 1);
    if (!record) {
      if (records.some(({ before, after }) => before !== after && after.trim())) missing.push(title);
      continue;
    }
    const base = prompt.indexOf(record.after.trim()) - record.after.indexOf(record.after.trim());
    const limit = base + record.after.trimEnd().length;
    for (const hunk of diffLines(record.before, record.after)) {
      const labels = { title, origin: "bridge" as const, overrideKey: `section:${section}` as const, reason: "The Bridge changes this part of the CLI's own prompt." };
      const end = Math.min(base + hunk.end, limit);
      if (end > base + hunk.start) {
        addClaim(claims, { ...labels, start: base + hunk.start, end, ...(hunk.before ? { original: hunk.before } : {}) });
        continue;
      }
      if (!hunk.before.trim()) continue;
      // Text was only removed: hang the original on a line beside the gap.
      const place = hunk.neighbours.find(({ start, end: lineEnd }) =>
        base + lineEnd <= limit && clip(base + start, base + lineEnd, claims).length > 0);
      if (place) {
        const original = place.start < hunk.start ? place.text + hunk.before : hunk.before + place.text;
        addClaim(claims, { ...labels, start: base + place.start, end: base + place.end, original });
      } else {
        const owner = claims.find((claim) => claim.start <= base + hunk.start && claim.end >= base + hunk.start);
        if (owner && owner.original === undefined) owner.original = hunk.before;
      }
    }
  }
  return missing;
}

/** Outermost tagged blocks in a range; tags inside claimed text are not the CLI's structure. */
function topLevelBlocks(prompt: string, from: number, to: number, claims: readonly Claim[]): Block[] {
  const tokens = [...prompt.slice(from, to).matchAll(/<(\/?)([A-Za-z][\w.-]*)(?:\s[^<>]*)?>/g)].flatMap((match) => {
    const start = from + match.index;
    if (claims.some((claim) => start >= claim.start && start < claim.end)) return [];
    const lineStart = prompt.lastIndexOf("\n", start - 1) + 1;
    const opens = !match[1] && !match[0].endsWith("/>") && !prompt.slice(lineStart, start).trim();
    return opens || match[1] ? [{ name: match[2]!, opens, start, end: start + match[0].length }] : [];
  });
  const blocks: Block[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const open = tokens[index]!;
    if (!open.opens) continue;
    let depth = 0;
    const close = tokens.findIndex((token, at) => {
      if (at < index || token.name !== open.name) return false;
      depth += token.opens ? 1 : -1;
      return depth === 0;
    });
    if (close < 0) continue;
    blocks.push({ name: open.name, start: open.start, end: tokens[close]!.end });
    index = close;
  }
  return blocks;
}

function claimInstructionFiles(prompt: string, sources: readonly InstructionSource[], claims: Claim[]): void {
  const blocks = topLevelBlocks(prompt, 0, prompt.length, claims).filter((block) => block.name === INSTRUCTION_TAG);
  const seen = new Set<string>();
  for (const { path, content } of sources) {
    const text = content.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    const labels = { title: path, origin: "cli" as const, source: path, reason: "The CLI loads this instruction file by itself." };
    const block = blocks.find(({ start, end }) =>
      prompt.slice(prompt.indexOf(">", start) + 1, prompt.lastIndexOf("</", end)).trim() === text);
    const found = block ? [block.start] : occurrences(prompt, text);
    if (found.length === 1) addClaim(claims, { ...labels, start: found[0]!, end: block?.end ?? found[0]! + text.length });
  }
}

function plainTitle(text: string): string {
  return /^#{1,6}[ \t]+(.+?)[ \t]*$/m.exec(text)?.[1] ?? UNTITLED;
}

/** Gives a block's own opening and closing tags to its first and last inner parts. */
function withOuterTags(prompt: string, block: Block, inner: PromptPart[]): PromptPart[] {
  const parts = [...inner];
  const text = (part: PromptPart) => prompt.slice(part.start, part.end).trim();
  if (parts.length > 1 && !text(parts[0]!)) parts.shift();
  if (parts.length > 1 && text(parts.at(-1)!) === `</${block.name}>`) parts.pop();
  parts[0]!.start = block.start;
  parts.at(-1)!.end = block.end;
  return parts;
}

function describeCliText(prompt: string, from: number, to: number, path: readonly string[], claims: readonly Claim[]): PromptPart[] {
  const parts: PromptPart[] = [];
  const plain = (start: number, end: number) => {
    if (end > start) {
      parts.push({ start, end, title: path.join(" › ") || plainTitle(prompt.slice(start, end)), origin: "cli" });
    }
  };
  let at = from;
  for (const block of topLevelBlocks(prompt, from, to, claims)) {
    plain(at, block.start);
    at = block.end;
    const body = prompt.slice(block.start, block.end);
    const nested = [...path, block.name];
    if (block.name === SKILL_LIST_TAG) {
      parts.push({ ...block, title: nested.join(" › "), origin: "skill", reason: "Skills this chat can load." });
    } else if (body.length > LARGE_BLOCK_LENGTH || body.includes(`<${SKILL_LIST_TAG}>`)) {
      parts.push(...withOuterTags(prompt, block, describeCliText(prompt, prompt.indexOf(">", block.start) + 1, block.end, nested, claims)));
    } else {
      parts.push({ start: block.start, end: block.end, title: nested.join(" › "), origin: "cli" });
    }
  }
  plain(at, to);
  return parts.map(({ start, end, title, origin, reason }) => ({ start, end, title, origin, ...(reason ? { reason } : {}) }));
}

/** Splits the captured prompt into labelled parts that cover all of it, in order. */
export function describePrompt(
  prompt: string,
  provenance: PromptProvenance,
  instructionSources: readonly InstructionSource[] = [],
  /** The CLI's own text of each section, by section id. */
  sectionTexts: ReadonlyMap<string, string> = new Map(),
): { parts: PromptPart[]; unmatched: string[] } {
  const claims: Claim[] = [];
  const userRuns = [...provenance.userTexts].flatMap(([section, texts]) => texts.map((text): PromptPiece[] =>
    [{ text, title: sectionTitle(section), origin: "settings", overrideKey: `section:${section}`, customized: true }]));
  const unmatched = [...provenance.runs, ...userRuns].flatMap((pieces) => claimRun(prompt, pieces, claims));
  unmatched.push(...claimRewrites(prompt, provenance, claims));
  claimInstructionFiles(prompt, instructionSources, claims);
  const outline = describeCliText(prompt, 0, prompt.length, [], claims);
  const owned = [...sectionTexts].map(([section, text]) => ({ section, text: text.trim() })).filter(({ text }) => text)
    .sort((a, b) => a.text.length - b.text.length);
  const edges = owned.flatMap(({ text }) => {
    const at = occurrences(prompt, text);
    return at.length === 1 ? [at[0]!, at[0]! + text.length] : [];
  }).sort((a, b) => a - b);
  const rest = outline.flatMap((part) => clip(part.start, part.end, claims)).flatMap(({ start, end }) => {
    const cuts = [start, ...new Set(edges.filter((edge) => edge > start && edge < end)), end];
    return cuts.slice(1).map((cut, index) => ({ start: cuts[index]!, end: cut }));
  }).map((range): PromptPart => {
    const part = outline.find((entry) => range.start >= entry.start && range.end <= entry.end)!;
    // Sorted by length, so this is the innermost section when sections are nested.
    const own = owned.find(({ text }) => text.includes(prompt.slice(range.start, range.end).trim()));
    return {
      ...part, ...range, ...(own ? { overrideKey: `section:${own.section}` as const } : {}),
      ...(own && part.title === UNTITLED ? { title: sectionTitle(own.section) } : {}),
    };
  });
  const parts: PromptPart[] = [];
  for (const part of [...claims, ...rest].sort((a, b) => a.start - b.start)) {
    const previous = parts.at(-1);
    const blank = (entry: PromptPart) => !prompt.slice(entry.start, entry.end).trim();
    // Blank lines are not worth a part of their own.
    if (previous && blank(part)) previous.end = part.end;
    else if (previous && blank(previous)) parts[parts.length - 1] = { ...part, start: previous.start };
    else parts.push(part);
  }
  return { parts, unmatched };
}
