import type {
  PromptCapture,
  PromptCaptureErrorCode,
  PromptCaptureRequest,
  PromptChatType,
  PromptCustomizablePart,
  PromptOrigin,
  PromptOverride,
  PromptOverrideKey,
  PromptOverrides,
  PromptPart,
  PromptTool,
  PromptWireFormat,
} from "../../../shared/prompt-inspector.js";

/** What the user picked on the page; none of it is saved. */
export interface PromptChoices {
  chatType: PromptChatType;
  taskId: string | null;
  /** Empty for the model a new chat would use. */
  model: string;
  /** MCP servers switched away from their default, by id. */
  serverSwitches: Readonly<Record<string, boolean>>;
  disabledTools: readonly string[];
}

export type KnownTool = Pick<PromptTool, "name" | "server"> & { origin?: PromptOrigin };

export const ORIGIN_LABEL: Record<PromptOrigin, string> = {
  cli: "Copilot CLI",
  bridge: "Bridge",
  helm: "Helm",
  settings: "Settings",
  task: "Task",
  tag: "Tag",
  skill: "Skill",
  mcp: "MCP",
  unknown: "Unknown",
};

export const FORMAT_LABEL: Record<PromptWireFormat, string> = {
  "chat-completions": "Chat Completions",
  responses: "Responses",
  "anthropic-messages": "Anthropic Messages",
};

/** `showDetail` adds the server's own words, where they say what to change. */
export const ERROR_COPY: Record<PromptCaptureErrorCode, { title: string; fix: string; showDetail?: boolean }> = {
  busy: { title: "Another capture is running", fix: "Retry when it finishes." },
  invalid_request: { title: "These choices can't be used", fix: "Change them, then retry.", showDetail: true },
  not_signed_in: { title: "Copilot isn't signed in", fix: "Sign in under Connections, then retry." },
  unsupported: { title: "This setup can't be shown", fix: "Choose another model, then retry.", showDetail: true },
  timed_out: { title: "The capture took too long", fix: "Retry, or switch off slow MCP servers." },
  failed: { title: "The capture failed", fix: "Retry in a moment.", showDetail: true },
};

export function isServerOn(id: string, choices: PromptChoices, defaultIds: readonly string[]): boolean {
  return choices.serverSwitches[id] ?? defaultIds.includes(id);
}

/** Leaves out whatever matches the default, so the server applies its own. */
export function buildCaptureRequest(
  choices: PromptChoices,
  servers: ReadonlyArray<{ id: string }>,
  defaultIds: readonly string[],
): PromptCaptureRequest {
  const changed = servers.some(({ id }) => isServerOn(id, choices, defaultIds) !== defaultIds.includes(id));
  return {
    chatType: choices.chatType,
    ...(choices.chatType === "task" && choices.taskId ? { taskId: choices.taskId } : {}),
    ...(choices.model ? { model: choices.model } : {}),
    ...(choices.disabledTools.length > 0 ? { disabledTools: [...choices.disabledTools].sort() } : {}),
    ...(changed
      ? { mcpServerIds: servers.filter(({ id }) => isServerOn(id, choices, defaultIds)).map(({ id }) => id).sort() }
      : {}),
  };
}

/** The tools to offer after a capture; ones switched off are missing from it but stay listed. */
export function mergeKnownTools(
  known: readonly KnownTool[],
  capture: Pick<PromptCapture, "tools" | "deferredTools">,
  disabledTools: readonly string[],
): KnownTool[] {
  const byName = new Map<string, KnownTool>();
  for (const tool of known) if (disabledTools.includes(tool.name)) byName.set(tool.name, tool);
  for (const name of capture.deferredTools) byName.set(name, { name });
  for (const { name, server, origin } of capture.tools) byName.set(name, { name, server, origin });
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function matchesText(query: string, ...texts: ReadonlyArray<string | undefined>): boolean {
  const needle = query.trim().toLowerCase();
  return !needle || texts.some((text) => text?.toLowerCase().includes(needle));
}

export function partText(systemPrompt: string, part: Pick<PromptPart, "start" | "end">): string {
  return systemPrompt.slice(part.start, part.end);
}

export function formatChars(length: number): string {
  return `${length.toLocaleString()} ${length === 1 ? "char" : "chars"}`;
}

/** The settings a prompt depends on; usePromptOverrides tracks edits to the prompt itself. */
export function promptSettings(settings: object | undefined): Array<[string, unknown]> {
  const unrelated = new Set(["theme", "motion", "favicon", "promptOverrides"]);
  return Object.entries(settings ?? {}).filter(([key]) => !unrelated.has(key)).sort(([a], [b]) => a.localeCompare(b));
}

/** `saved` is what the server answered since the capture, or null when nothing was saved. */
export function currentOverride(part: PromptCustomizablePart, saved: PromptOverrides | null): PromptOverride | undefined {
  return saved ? saved[part.key] : part.override;
}

export function overriddenKeys(
  capture: Pick<PromptCapture, "customizable" | "absentOverrides">,
  saved: PromptOverrides | null,
): PromptOverrideKey[] {
  if (saved) return Object.keys(saved) as PromptOverrideKey[];
  return [...capture.customizable.filter((part) => part.override).map((part) => part.key), ...capture.absentOverrides];
}

export function overrideText(part: PromptCustomizablePart, override: PromptOverride | undefined): string {
  switch (override?.mode) {
    case "off": return "";
    case "custom": return override.text;
    case "cli": return part.cliText ?? part.defaultText;
    default: return part.defaultText;
  }
}

/** Pieces go under the CLI section they are in; the rest are the Bridge's own block. */
export function groupCustomizable(parts: readonly PromptCustomizablePart[]) {
  const keys = new Set(parts.map((part) => part.key));
  return {
    sections: parts
      // A piece whose section is not listed still gets a row of its own.
      .filter((part) => part.key.startsWith("section:") || (part.section && !keys.has(part.section)))
      .map((part) => ({ part, pieces: parts.filter((piece) => piece.section === part.key) })),
    bridge: parts.filter((part) => !part.key.startsWith("section:") && !part.section),
  };
}
