export const PROMPT_CAPTURE_PATH = "/api/prompt-inspector/capture";

/** The id that stands for the built-in GitHub server in `mcpServerIds` and in a capture. */
export const GITHUB_MCP_SERVER_ID = "github-mcp-server";

export type PromptChatType = "task" | "helm";

export interface PromptCaptureRequest {
  chatType: PromptChatType;
  /** Task chats only; omitted for a chat without a task. */
  taskId?: string;
  /** Omitted: the model a new chat would use. */
  model?: string;
  /** Extra tool names to leave out, on top of those the Bridge always leaves out. */
  disabledTools?: string[];
  /** MCP servers to attach, by id. Omitted: the ones this kind of chat gets. */
  mcpServerIds?: string[];
}

export type PromptOrigin = "cli" | "bridge" | "helm" | "settings" | "task" | "tag" | "skill" | "mcp" | "unknown";

/** A span of `systemPrompt`; parts are ordered, do not overlap and cover the whole prompt. */
export interface PromptPart {
  start: number;
  end: number;
  title: string;
  origin: PromptOrigin;
  /** The setting, task, tag or repository file the text comes from. */
  source?: string;
  /** Why this part is included, when it depends on the chosen context. */
  reason?: string;
  /** The CLI's own text, when the Bridge rewrote it. */
  original?: string;
  /** The override that changes this part; matches an entry in `customizable`. */
  overrideKey?: PromptOverrideKey;
  /** Set when the user changed this part. */
  customized?: boolean;
}

export interface PromptMessage {
  role: string;
  text: string;
}

export interface PromptTool {
  name: string;
  description: string;
  origin: PromptOrigin;
  /** The MCP server that provides it. */
  server?: string;
  /** The tool's definition exactly as sent, as JSON. */
  definition: string;
  /** Set when the request carries the definition but the agent must search for the tool first. */
  deferred?: true;
}

export interface PromptMcpServer {
  id?: string;
  name: string;
  status: "connected" | "failed" | "off" | "unknown";
}

export type PromptWireFormat = "chat-completions" | "responses" | "anthropic-messages";

export interface PromptCapture {
  capturedAt: string;
  model: string;
  wireFormat: PromptWireFormat;
  systemPrompt: string;
  parts: PromptPart[];
  messages: PromptMessage[];
  tools: PromptTool[];
  /** Tools the agent must search for first; `tools` also has those whose definitions were sent. */
  deferredTools: string[];
  mcpServers: PromptMcpServer[];
  /** The request body exactly as captured. */
  rawBody: string;
  /** Known differences from a real chat, in plain words. */
  limitations: string[];
  /** Everything that can be changed in this context, found at runtime, in prompt order. */
  customizable: PromptCustomizablePart[];
  /** Saved overrides for parts that are not present in this context. */
  absentOverrides: PromptOverrideKey[];
}

export type PromptCaptureErrorCode =
  | "busy"
  | "invalid_request"
  | "not_signed_in"
  | "unsupported"
  | "timed_out"
  | "failed";

export interface PromptCaptureError {
  code: PromptCaptureErrorCode;
  error: string;
}

/** A CLI section, by its SDK id, or a piece the Bridge adds, by the id beside its text. */
export type PromptOverrideKey = `section:${string}` | `piece:${string}`;

/** `cli` (sections only) keeps the CLI's own text without the Bridge's change. */
export type PromptOverride = { mode: "off" } | { mode: "cli" } | { mode: "custom"; text: string };

/** The `promptOverrides` setting; a missing key means the Bridge default. */
export type PromptOverrides = Partial<Record<PromptOverrideKey, PromptOverride>>;

export const MAX_PROMPT_OVERRIDE_LENGTH = 100_000;

export interface PromptCustomizablePart {
  key: PromptOverrideKey;
  title: string;
  /** The SDK's own description of a CLI section. */
  description?: string;
  /** Set when other sections sit inside. Its texts and override cover only its own text. */
  group?: true;
  /** For a piece: the CLI section it is in; absent for the Bridge's block at the end. */
  section?: PromptOverrideKey;
  /** What is sent without an override. */
  defaultText: string;
  /** For a section the Bridge changes: the CLI's own text. */
  cliText?: string;
  /** True when the text is built for each chat, so custom text stops following it. */
  generated?: boolean;
  /** The setting, task or tag where this text is edited; it has no override of its own. */
  editedIn?: string;
  override?: PromptOverride;
}

/** PUT with a PromptOverride to change one part, DELETE to go back to the default. */
export const PROMPT_OVERRIDES_PATH = "/api/prompt-inspector/overrides";
