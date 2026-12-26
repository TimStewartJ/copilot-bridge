import type { PromptCustomizablePart, PromptOrigin, PromptOverride, PromptOverrideKey, PromptOverrides } from "../shared/prompt-inspector.js";

/** Text the Bridge adds to the system prompt, and where it comes from. */
export interface PromptPiece {
  text: string;
  title: string;
  origin: PromptOrigin;
  source?: string;
  reason?: string;
  overrideKey?: PromptOverrideKey;
  customized?: boolean;
}

/** Joins pieces the way the prompt does, keeping each separator with the piece before it. */
export function withSeparators(pieces: readonly PromptPiece[], separator: string): PromptPiece[] {
  return pieces.map((piece, index) => index < pieces.length - 1 ? { ...piece, text: piece.text + separator } : piece);
}

export function pieceText(pieces: readonly PromptPiece[]): string {
  return pieces.map((piece) => piece.text).join("");
}

export interface PieceDefinition {
  /** Saved overrides use it, so it never changes once released. */
  id: string;
  title: string;
  /** Empty when this chat does not get the piece. */
  text: string | undefined;
  /** The CLI section it goes in; absent for the Bridge's own block. */
  section?: string;
  origin?: PromptOrigin;
  source?: string;
  reason?: string;
  /** Built for each chat, so a saved text stops following it. */
  generated?: boolean;
  /** Where the user edits this text; it then has no override. */
  editedIn?: string;
  /** Finer labels for stretches of `text`, which they add up to. */
  spans?: readonly PromptPiece[];
}

function savedOverride(overrides: PromptOverrides | undefined, key: PromptOverrideKey): PromptOverride | undefined {
  return overrides && Object.hasOwn(overrides, key) ? overrides[key] : undefined;
}

/** The only way Bridge text gets into the prompt, so every piece can be listed and changed. */
export class PromptPieceRegistry {
  /** Every piece this chat has by default, including those the user turned off. */
  readonly candidates: PromptCustomizablePart[] = [];

  constructor(private readonly overrides: PromptOverrides | undefined) {}

  /** The override of a CLI section. The caller passes only ids the SDK knows. */
  forSection(section: string): PromptOverride | undefined {
    return savedOverride(this.overrides, `section:${section}`);
  }

  add(definition: PieceDefinition): PromptPiece[] {
    const { id, title, text, section, editedIn, generated, spans, origin = "bridge", source, reason } = definition;
    if (!text) return [];
    const key: PromptOverrideKey = `piece:${id}`;
    const override = editedIn ? undefined : savedOverride(this.overrides, key);
    this.candidates.push({
      key, title, defaultText: text,
      ...(section ? { section: `section:${section}` as const } : {}), ...(generated ? { generated } : {}),
      ...(editedIn ? { editedIn } : {}), ...(override ? { override } : {}),
    });
    if (override?.mode === "off") return [];
    if (!override && spans) return [...spans];
    const custom = override?.mode === "custom" ? override.text : undefined;
    if (custom === "") return [];
    return [{
      text: custom ?? text, title, origin, ...(source ? { source } : {}), ...(reason ? { reason } : {}),
      ...(editedIn ? {} : { overrideKey: key }), ...(custom !== undefined ? { customized: true } : {}),
    }];
  }
}
