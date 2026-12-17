// Step vocabulary and validation only; nothing here touches a browser (browser-automation.ts).

import { err, ok, type Result } from "./tool-results.js";

/** A step of a browser tool: one agent-browser command, or one the Bridge handles itself. */
export interface BrowserAutomationCommandInput {
  command: string;
  args?: string[];
  timeoutMs?: number;
}

export interface BrowserAutomationCaptureInput {
  url?: boolean;
  title?: boolean;
  snapshot?: boolean;
  selector?: string;
}

export interface BrowserAutomationCommand {
  command: string;
  args: string[];
  timeoutMs?: number;
}

/** The options of a `screenshot` step; any other argument is its element or its file. */
export const SCREENSHOT_OPTIONS: readonly string[] = ["--full", "--annotate"];

/** Omits commands that take the browser from the Bridge (close, session...) and their aliases. */
const STEP_COMMANDS = new Set([
  "open", "read", "snapshot", "screenshot", "pdf", "eval", "wait", "get", "is", "find",
  "click", "dblclick", "hover", "focus", "fill", "type", "select", "check", "uncheck", "press",
  "keyboard", "mouse", "drag", "scroll", "scrollintoview", "upload", "download",
  "back", "forward", "reload", "pushstate", "tab", "frame", "dialog",
  "set", "cookies", "storage", "network", "console", "errors", "clipboard", "highlight",
  "diff", "vitals", "a11y", "record", "trace", "profiler",
]);

/** agent-browser parses its flags (--session, --cdp...) anywhere, so others are refused. */
const STEP_OPTIONS: Record<string, readonly string[]> = {
  snapshot: ["-i", "-s"],
  wait: ["--url", "--text", "--load", "--fn"],
  screenshot: SCREENSHOT_OPTIONS,
  drag: ["--human"],
  mouse: ["--duration", "--steps", "--human", "--seed"],
  find: ["--name", "--exact"],
  console: ["--clear"],
  errors: ["--clear"],
  network: ["--abort", "--body", "--resource-type", "--clear", "--filter"],
  cookies: ["--url", "--domain", "--path", "--httpOnly", "--secure", "--sameSite", "--expires"],
};
const OPTION_SHAPED = /^--?[A-Za-z][\w-]*(=[\s\S]*)?$/;

/** Each screenshot is a picture in the conversation for as long as the chat lasts. */
const MAX_SCREENSHOTS_PER_CALL = 6;

function isRef(value: string): boolean {
  return /^@[\w:-]+$/.test(value);
}

/** Fixes common ref mistakes ("e42", "[ref=e42]" to "@e42"); otherwise returns the value as is. */
function autoCorrectRef(value: string): string {
  // Already valid
  if (isRef(value)) return value;
  // Missing @: "e42" → "@e42"; a leading letter tells it from a duration like "5000".
  if (/^[a-zA-Z][\w:-]*$/.test(value) && /\d/.test(value)) return `@${value}`;
  // Snapshot display format: "[ref=e42]" → "@e42"
  const bracketMatch = value.match(/^\[ref=([\w:-]+)\]$/);
  if (bracketMatch) return `@${bracketMatch[1]}`;
  return value;
}

function isPositiveTimeout(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function validateCommand(command: BrowserAutomationCommandInput, index: number): string | null {
  const args = command.args ?? [];
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
    return `commands[${index}].args must be an array of strings`;
  }

  if (command.timeoutMs !== undefined && !isPositiveTimeout(command.timeoutMs)) {
    return `commands[${index}].timeoutMs must be a positive number`;
  }

  if (!STEP_COMMANDS.has(command.command)) {
    return `commands[${index}] "${command.command}" is not a browser step. The Bridge chooses, connects and closes the browser itself; `
      + `the steps are: ${[...STEP_COMMANDS].join(", ")}`;
  }
  const options = STEP_OPTIONS[command.command] ?? [];
  const refused = args.find((arg) => OPTION_SHAPED.test(arg) && !options.includes(arg));
  if (refused !== undefined) {
    return `commands[${index}] ${command.command} cannot take "${refused}": agent-browser would read it as one of its own options`
      + `${options.length ? `, and ${command.command} takes only ${options.join(", ")}` : ""}. `
      + "A text shaped like an option can be typed in pieces (\"-\" first, then the rest with keyboard type).";
  }
  const positional = args.filter((arg) => !OPTION_SHAPED.test(arg));

  switch (command.command) {
    case "open":
      return args.length === 1 ? null : `commands[${index}] open requires exactly 1 URL argument`;
    case "wait":
      if (args.length === 1 && positional.length === 1) return null;
      if (args.length === 2 && (args[0] === "--url" || args[0] === "--text" || args[0] === "--fn")) return null;
      if (args.length === 2 && args[0] === "--load" && args[1] === "networkidle") return null;
      return `commands[${index}] wait supports one selector/duration argument, --load networkidle, --url <pattern>, --text <text> or --fn <js>`;
    case "snapshot":
      if (args.length === 0) return null;
      if (args.length === 1 && args[0] === "-i") return null;
      if (args.length === 3 && args[0] === "-i" && args[1] === "-s") return null;
      return `commands[${index}] snapshot supports [], ['-i'], or ['-i', '-s', selector]`;
    case "click":
    case "check":
      return args.length === 1 && isRef(args[0])
        ? null
        : `commands[${index}] ${command.command} requires exactly 1 element ref like @e42 (matching [ref=e42] from snapshot output). CSS selectors are not supported.`;
    case "fill":
    case "type":
    case "select":
      return args.length === 2 && isRef(args[0])
        ? null
        : `commands[${index}] ${command.command} requires an element ref (e.g. @e42) and a value`;
    case "press":
      return args.length === 1 ? null : `commands[${index}] press requires exactly 1 key argument`;
    case "scroll":
      return args.length === 2 ? null : `commands[${index}] scroll requires direction and amount`;
    case "upload":
      return args.length >= 2 && isRef(args[0]) && args.slice(1).every((file) => file.trim())
        ? null
        : `commands[${index}] upload requires an element ref (e.g. @e42) and at least one file`;
    case "download":
      return args.length === 2 && isRef(args[0]) && args[1].trim()
        ? null
        : `commands[${index}] download requires an element ref (e.g. @e42) and the file to save to`;
    case "screenshot":
      return positional.length <= 2 && (positional.length < 2 || isRef(positional[0]))
        ? null
        : `commands[${index}] screenshot supports an element ref, a file to keep the picture in, --full and --annotate`;
    default:
      return null;
  }
}

/** Commands whose first arg is an element ref that should be auto-corrected. */
const REF_FIRST_ARG_COMMANDS = new Set(["click", "check", "fill", "type", "select", "upload", "download"]);

/** Commands where a later arg is an element ref (get text <ref>). */
const REF_SECOND_ARG_COMMANDS = new Set(["get"]);

/** wait takes a selector, duration or ref, so only a ref-shaped first arg is corrected. */
const REF_FIRST_ARG_OPTIONAL_COMMANDS = new Set(["wait"]);

export function normalizeBrowserAutomationCommands(rawCommands: unknown): Result<BrowserAutomationCommand[]> {
  if (!Array.isArray(rawCommands) || rawCommands.length === 0) {
    return err("commands must be a non-empty array");
  }

  const commands: BrowserAutomationCommand[] = [];
  for (const [index, rawCommand] of rawCommands.entries()) {
    if (!rawCommand || typeof rawCommand !== "object") {
      return err(`commands[${index}] must be an object`);
    }
    const command = rawCommand as BrowserAutomationCommandInput;
    if (typeof command.command !== "string") {
      return err(`commands[${index}].command must be a string`);
    }

    // Auto-correct ref arguments before validation (only for string args)
    const args = [...(command.args ?? [])];
    if (REF_FIRST_ARG_COMMANDS.has(command.command) && args.length >= 1 && typeof args[0] === "string") {
      args[0] = autoCorrectRef(args[0]);
    }
    if (REF_FIRST_ARG_OPTIONAL_COMMANDS.has(command.command) && args.length === 1 && typeof args[0] === "string") {
      const corrected = autoCorrectRef(args[0]);
      if (isRef(corrected)) args[0] = corrected;
    }
    if (REF_SECOND_ARG_COMMANDS.has(command.command) && args.length >= 2 && args[0] === "text" && typeof args[1] === "string") {
      args[1] = autoCorrectRef(args[1]);
    }

    const corrected = { ...command, args };
    const validationError = validateCommand(corrected, index);
    if (validationError) return err(validationError);
    commands.push({
      command: corrected.command,
      args: corrected.args,
      timeoutMs: corrected.timeoutMs,
    });
  }
  if (commands.filter((command) => command.command === "screenshot").length > MAX_SCREENSHOTS_PER_CALL) {
    return err(`commands may take at most ${MAX_SCREENSHOTS_PER_CALL} screenshots in one call`);
  }
  return ok(commands);
}

export function normalizeBrowserAutomationCapture(rawCapture: unknown): Result<BrowserAutomationCaptureInput | undefined> {
  if (rawCapture === undefined) return ok(undefined);
  if (!rawCapture || typeof rawCapture !== "object") {
    return err("capture must be an object");
  }
  const capture = rawCapture as BrowserAutomationCaptureInput;
  for (const key of ["url", "title", "snapshot"] as const) {
    if (capture[key] !== undefined && typeof capture[key] !== "boolean") {
      return err(`capture.${key} must be a boolean`);
    }
  }
  if (capture.selector !== undefined && typeof capture.selector !== "string") {
    return err("capture.selector must be a string");
  }
  if (capture.selector && capture.snapshot !== true) {
    return err("capture.selector requires capture.snapshot to be true");
  }
  return ok(capture);
}

/** The `commands` parameter of the tools that run steps. */
export const BROWSER_COMMANDS_PARAMETER = {
  type: "array",
  description: "Ordered agent-browser steps; stop at first failure.",
  items: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description: "Step, e.g. open, snapshot, wait, eval. No session/connect/close: the Bridge manages the browser.",
      },
      args: {
        type: "array",
        items: { type: "string" },
        description:
          "Use snapshot [ref=e42] as @e42, not CSS, for click/fill/type/select/check/upload/download. " +
          "get: ['url'], ['title'], ['text', ref], ['value', ref], ['attr', ref, name]. drag: [fromRef, toRef]. " +
          "screenshot returns an image: [] viewport, [ref] element, --full whole page; optional last file path saves it. " +
          "upload (not click): [file input or chooser button ref, file, ...]. download: [ref, file] clicks and saves. " +
          "Use absolute paths or bare chat filenames (e.g. attachments). Only approved flags (e.g. snapshot -i, wait --text, drag --human); other option-like args are refused.",
      },
      timeoutMs: { type: "number", description: "Step time limit (ms)." },
    },
    required: ["command"],
  },
} as const;

/** The `capture` parameter of the tools that run steps. */
export const BROWSER_CAPTURE_PARAMETER = {
  type: "object",
  description: "Final page state; selector needs snapshot: true.",
  properties: {
    url: { type: "boolean" },
    title: { type: "boolean" },
    snapshot: { type: "boolean" },
    selector: { type: "string" },
  },
} as const;
