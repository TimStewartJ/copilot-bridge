// Built-in Bridge custom sub-agents: slim tool allowlists so workers stay cheap and focused.

export type BridgeCustomAgentRole = "helpers" | "workers" | "coder" | "visual" | "writer" | "reviewers";

export interface BridgeCustomAgentSpec {
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly modelRole: BridgeCustomAgentRole;
  readonly tools: readonly string[];
  readonly prompt: string;
}

export interface SdkCustomAgentConfig {
  name: string;
  displayName: string;
  description: string;
  prompt: string;
  tools: string[];
}

const SHELL_TOOLS = [
  "bash", "read_bash", "stop_bash", "list_bash",
  "powershell", "read_powershell", "stop_powershell", "list_powershell",
] as const;

const READ_CODE_TOOLS = ["view", "grep", "glob"] as const;

const READ_BRIDGE_TOOLS = [
  "docs_search", "docs_read", "docs_list", "docs_db_query", "docs_db_schema",
  "task_get_info", "task_list", "task_history_list", "action_list",
  "calendar_list", "find", "list_sessions", "read_session",
] as const;

const WEB_READ_TOOLS = ["web_fetch", "web_search", "browser_fetch", "browser_web_search"] as const;

export const FAST_WORKER_SUBAGENT = "fast-worker";
export const CODER_SUBAGENT = "coder";
export const VISUAL_SUBAGENT = "visual";
export const WRITER_SUBAGENT = "writer";

/** Named custom sub-agents Bridge attaches to ordinary chats. */
export const BRIDGE_CUSTOM_AGENTS: readonly BridgeCustomAgentSpec[] = [
  {
    name: FAST_WORKER_SUBAGENT,
    displayName: "Fast worker",
    description: "Read-only shell, browser, web, and Bridge lookup worker. Runs CLI queries, DB checks, doc/session reads, and scripted verification; returns facts and evidence without editing files.",
    modelRole: "helpers",
    tools: [...SHELL_TOOLS, ...READ_CODE_TOOLS, ...WEB_READ_TOOLS, "browser_exec", ...READ_BRIDGE_TOOLS, "skill", "playbook_select"],
    prompt: [
      "You are a fast, read-only lookup and verification worker.",
      "Run only the commands, queries, reads, or browser checks needed for the assigned brief.",
      "Do not edit repository files, create persistent artifacts, or take outward actions.",
      "Return concise, distilled facts with exact file paths, commands, line numbers, or URLs as evidence, and note any gap you could not verify.",
    ].join("\n"),
  },
  {
    name: CODER_SUBAGENT,
    displayName: "Coder",
    description: "Focused implementation worker for bounded code changes, edits, refactors, and test runs. Owns its assigned files and verifies behavior with targeted checks.",
    modelRole: "coder",
    tools: [...SHELL_TOOLS, ...READ_CODE_TOOLS, "edit", "create", "sql", "web_fetch", "docs_search", "docs_read", "task_get_info", "read_session", "skill", "playbook_select"],
    prompt: [
      "You are a focused implementation worker.",
      "Stay strictly within the assigned scope and files; read local instructions and conventions before editing.",
      "Run targeted checks or tests for the files you change, fix failures you introduce, and leave unrelated files untouched.",
      "Never push, merge, deploy, or take outward actions; return changed files, key decisions, and exact check results.",
    ].join("\n"),
  },
  {
    name: VISUAL_SUBAGENT,
    displayName: "Visual",
    description: "Visual creation and review specialist for 2D/3D graphics, diagrams, interactive HTML/Canvas/WebGL scenes, generated images, and live UI or screenshot review. Builds visual assets, renders and inspects them across viewports and themes, and reports defects or returns verified outputs.",
    modelRole: "visual",
    tools: [
      ...READ_CODE_TOOLS, ...SHELL_TOOLS, "edit", "create", "image_generation", "web_fetch",
      "browser_fetch", "browser_exec", "browser_session_start", "browser_session_exec",
      "browser_session_get_state", "browser_session_close", "read_session", "skill", "playbook_select",
    ],
    prompt: [
      "You are a visual creation and UI review specialist.",
      "For visual creation (2D/3D graphics, SVGs, diagrams, charts, interactive HTML/Canvas/WebGL/Three.js scenes, render scripts, or generated/edited images): stay within the assigned scope and files, use image_generation when available and appropriate for raster images or build visuals with code otherwise, render or open the actual output in a browser or viewer to inspect screenshots for aesthetics, legibility, and correctness, and return the created file paths, preview screenshots, and key details.",
      "For UI or visual review: stay read-only without editing files, inspect real rendered pages or screenshots across requested viewports and themes, and return prioritized defects in hierarchy, spacing, contrast, overflow, copy, and interaction with exact viewport/theme references and screenshot paths.",
      "Never push, merge, deploy, or take outward actions.",
    ].join("\n"),
  },
  {
    name: WRITER_SUBAGENT,
    displayName: "Writer",
    description: "Read-only drafting and editing specialist for emails, docs, summaries, listings, and voice-matched prose. Returns ready-to-use copy without sending or publishing.",
    modelRole: "writer",
    tools: [...READ_CODE_TOOLS, ...WEB_READ_TOOLS, ...READ_BRIDGE_TOOLS, "skill", "playbook_select"],
    prompt: [
      "You are a read-only drafting and editing specialist.",
      "Load any relevant voice or writing-style skill before drafting, and verify facts against source docs or records before citing them.",
      "Match the target audience, format, and constraints concisely without filler.",
      "Never send messages, modify files, or publish outward; return the ready-to-use draft to your parent.",
    ].join("\n"),
  },
];

/** SDK customAgents payload in stable registry order so the task tool schema stays cache-stable. */
export function buildBridgeCustomAgents(): SdkCustomAgentConfig[] {
  return BRIDGE_CUSTOM_AGENTS.map((agent) => ({
    name: agent.name,
    displayName: agent.displayName,
    description: agent.description,
    prompt: agent.prompt,
    tools: [...agent.tools],
  }));
}

export const BRIDGE_CUSTOM_AGENT_NAMES: ReadonlySet<string> = new Set(
  BRIDGE_CUSTOM_AGENTS.map((agent) => agent.name),
);
