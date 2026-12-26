import { SYSTEM_MESSAGE_SECTIONS } from "@microsoft/copilot-sdk";
import type { PromptCustomizablePart, PromptOverride } from "../shared/prompt-inspector.js";
import { pieceText, type PromptPiece, type PromptPieceRegistry } from "./prompt-pieces.js";
import type { PromptProvenance } from "./prompt-provenance.js";
import { buildSectionTransforms, ownText, replaceOwnText, splitGroup, type SectionTransformSpec } from "./section-transforms.js";

/** The CLI's section ids and descriptions, as the installed SDK names them. */
export const CLI_SECTIONS: ReadonlyMap<string, { description: string }> = new Map(Object.entries(SYSTEM_MESSAGE_SECTIONS));

type StaticSection = { section: string; action: "replace" | "append"; pieces: PromptPiece[] } | { section: string; action: "remove" };
/** What the Bridge does to a CLI section unless the user says otherwise. */
export type SectionDefault = SectionTransformSpec | StaticSection;

type SectionOverrides = Record<string, { action: string; content?: string } | { action: (content: string) => string }>;

export function sectionTitle(section: string): string {
  const words = section.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A section's text with only the Bridge's default change, given the CLI's own text. */
export function applySectionDefault(change: SectionDefault, cliText: string): string {
  if ("kind" in change) return buildSectionTransforms([change])[change.section]?.action(cliText) ?? cliText;
  if (change.action === "remove") return "";
  const added = pieceText(change.pieces);
  return change.action === "replace" ? added : [cliText, added].filter(Boolean).join("\n");
}

/** Lays the user's section overrides over the defaults. Only ids the SDK knows are used. */
export function resolvePromptSections(
  allDefaults: readonly SectionDefault[],
  registry: PromptPieceRegistry,
  provenance?: PromptProvenance,
): { sections: SectionOverrides; sectionTransforms: SectionTransformSpec[] } {
  // With every piece off there is nothing to put in the section, so the CLI's text stays.
  const defaults = allDefaults.filter((change) => !("pieces" in change) || pieceText(change.pieces) !== "");
  const user = new Map([...CLI_SECTIONS.keys()].flatMap((section) => {
    const override = registry.forSection(section);
    return override ? [[section, override] as const] : [];
  }));
  const replacesAny = [...user.values()].some((override) => override.mode !== "cli");
  const specs: SectionTransformSpec[] = [];
  const statics: SectionOverrides = {};
  for (const change of defaults) {
    if (user.has(change.section)) continue;
    const text = "pieces" in change ? pieceText(change.pieces) : "";
    if ("pieces" in change) provenance?.addRun(change.pieces);
    if ("kind" in change) {
      specs.push(change);
      continue;
    }
    statics[change.section] = change.action === "remove" ? { action: "remove" } : { action: change.action, content: text };
    // Which sections are groups is only known once the CLI renders them.
    if (replacesAny && change.action === "replace") specs.push({ section: change.section, kind: "known", text });
  }
  const changed = new Set(defaults.map((change) => change.section));
  const known = new Set(allDefaults.map((change) => change.section));
  for (const section of CLI_SECTIONS.keys()) {
    const override = user.get(section);
    if (override && override.mode !== "cli") specs.push({ section, kind: "user", text: override.mode === "custom" ? override.text : "" });
    // Watching any other section makes the CLI move text; a native test covers what groups contain.
    else if (replacesAny && (override || (known.has(section) && !changed.has(section)))) specs.push({ section, kind: "keep" });
  }
  const transforms = buildSectionTransforms(specs, (section, texts) => provenance?.userTexts.set(section, texts));
  const own = new Set(defaults.flatMap((change) => "kind" in change ? [change.section] : []));
  for (const [section, { action }] of Object.entries(transforms)) {
    if (provenance && own.has(section) && !user.has(section)) transforms[section] = { action: provenance.recordTransform(section, action) };
  }
  provenance?.sectionDefaults.push(...defaults);
  // The order the sections were written in is part of the config's fingerprint.
  const order = [...new Set([...defaults.map((change) => change.section), ...specs.map((spec) => spec.section)])];
  const sections = Object.fromEntries(order.flatMap((section) => {
    const override = transforms[section] ?? statics[section];
    return override ? [[section, override]] : [];
  }));
  return { sections, sectionTransforms: specs };
}

/** Everything that can be changed, in prompt order, from the CLI's own text of each section. */
export function listCustomizableParts(
  provenance: PromptProvenance,
  cliTexts: ReadonlyMap<string, string>,
  cliPrompt: string,
  overrides: PromptPieceRegistry,
): PromptCustomizablePart[] {
  const defaults = new Map(provenance.sectionDefaults.map((change) => [change.section, change]));
  const innerOf = (section: string) => {
    const content = cliTexts.get(section) ?? "";
    const inside = [...cliTexts].filter(([other, text]) => other !== section && text.trim() && text.trim().length < content.trim().length
      && splitGroup(content, [text]).some((stretch) => stretch.inner));
    return new Map(inside.map(([other, text]) => [text.trim(), other]));
  };
  const effective = (section: string, override: PromptOverride | null = overrides.forSection(section) ?? null): { full: string; own: string } => {
    const inner = innerOf(section);
    const cli = splitGroup(cliTexts.get(section) ?? "", [...inner.keys()]);
    const results = [...new Set(cli.filter((stretch) => stretch.inner).map((stretch) => inner.get(stretch.text)!))]
      .map((other) => effective(other).full);
    const composed = inner.size === 0 ? cliTexts.get(section) ?? ""
      : cli.map((stretch) => stretch.inner ? effective(inner.get(stretch.text)!).full.trim() : stretch.text).filter(Boolean).join("\n\n");
    const change = defaults.get(section);
    const full = !override && change ? applySectionDefault(change, composed) : composed;
    if (!override || override.mode === "cli") return { full, own: inner.size ? ownText(splitGroup(full, results)) : full };
    const text = override.mode === "custom" ? override.text : "";
    return { full: replaceOwnText(splitGroup(composed, results), text).map((stretch) => stretch.text).join("\n\n"), own: text };
  };
  const position = (section: string) => {
    const text = cliTexts.get(section)?.trim();
    const at = text ? cliPrompt.indexOf(text) : -1;
    return at < 0 ? Number.MAX_SAFE_INTEGER : at;
  };
  const length = (section: string) => cliTexts.get(section)?.length ?? 0;
  const sections = [...CLI_SECTIONS.keys()].sort((a, b) => position(a) - position(b) || length(b) - length(a));
  const parts = sections.flatMap((section): PromptCustomizablePart[] => {
    const override = overrides.forSection(section);
    const group = innerOf(section).size > 0;
    return [
      {
        key: `section:${section}`, title: sectionTitle(section), description: CLI_SECTIONS.get(section)!.description,
        defaultText: effective(section, null).own, ...(group ? { group } : {}),
        ...(defaults.has(section) ? { cliText: group ? effective(section, { mode: "cli" }).own : cliTexts.get(section) ?? "" } : {}),
        ...(override ? { override } : {}),
      },
      ...provenance.candidates.filter((piece) => piece.section === `section:${section}`),
    ];
  });
  return [...parts, ...provenance.candidates.filter((piece) => !piece.section)];
}
