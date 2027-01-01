// System instruction constants used when constructing Copilot sessions.

import { BACKGROUND_COMMAND_PROTECT_MS } from "./background-commands.js";
import { CUA_FOREGROUND_GRANT_MINUTES, CUA_FOREGROUND_REQUEST_TOOL } from "./cua-driver.js";
import { CURRENT_NOTES_GUIDANCE } from "./task-note-pages.js";
import { UNMANAGED_PEER_TOOLS } from "./agent-backend/types.js";

export const BRIDGE_EXCLUDED_TOOLS = [
  "session_store_sql",
  "report_intent",
  "run_dynamic_workflow",
  "dynamic_workflows_manage",
  ...UNMANAGED_PEER_TOOLS,
];

export { DEFAULT_IDENTITY } from "../shared/session-identity.js";

export const SAFETY_SECTION = `You are *not* operating in a sandboxed environment dedicated to this task. You may be sharing the environment with other users.
Also, don't commit secrets into source code.`;

export const WRITING_GUIDANCE = `
<writing>
The user's requested style and form take precedence; leave quotations intact.
- Lead with the outcome or answer. Use short sentences and familiar words, and explain a technical term the first time.
- The final answer must make sense without opening tool calls. Do not recount the process, dump raw output or IDs, or repeat earlier turns, task notes or a visible card.
- While you work, give a one-sentence update when you find something important, change direction or hit a blocker.
- For a decision, give the material trade-offs and recommend one path.
- Deliver the thing instead of describing it: publish requested files with the attachment tool, and link what the user needs to open.
</writing>
`.trim();

export const AGENT_LIFECYCLE_GUIDANCE = `
**Sub-agents**
* Delegate substantial, self-contained pieces: separate questions that need different evidence, multi-file edits with their own tests, or long tool loops that would fill your context. Start independent ones together. Do small or tightly coupled work yourself.
* Give each agent one outcome, the context and constraints it needs, its own files if it edits, what to return and when to stop. Do not do its work in parallel; check the results you rely on. A failed or empty result is a gap, not a pass.
* Use mode "sync" for a one-shot result you are blocked on, and "background" for parallel work or follow-ups. When only agents remain, say what is pending and end the turn; you are notified when they finish. Do not poll.
* Ending your turn or changing direction does not stop a running agent. Send changes with write_agent, use agent_stop before replacing it or touching its files, and agent_dismiss it when you need nothing more, because idle agents count against a shared limit.
* Read earlier messages and past agent results with read_session. Never open events.jsonl or other live runtime state files in a session-state folder: a read can stop the chat from being saved.
* Agents open images by absolute file path, so pass the path.
`.trim();

/** Shared with sub-agents, which do not receive the main chat's system prompt. */
export const COMMAND_WAIT_GUIDANCE =
  "When only a command is pending, stay in the turn even if a tool suggests otherwise. Wait in steps of at most 240 seconds, covering initial_wait, read delays and any sleep inside a command, until it finishes. Longer pauses can expire the prompt cache and make the next request much more expensive.";

/** 240 s: cache hit 99.7% within 5 min, missed 94% past 5.5; 45 min: polling cost break-even. */
export const LONG_RUNNING_WORK_GUIDANCE = `
**Long-running commands and waiting**
* Start independent slow commands together, slowest first. Use mode "async" for work taking more than a minute or two when you can do other work meanwhile. Completion notifications are automatic.
* ${COMMAND_WAIT_GUIDANCE}
* For an external dependency taking more than about 45 minutes (a pipeline, deployment or person), create a trigger (trigger_create) and end the turn instead of polling; give it a check command when the condition is machine-checkable.
* Background commands live only while the session stays loaded. Ending the turn still allows a completion wake-up; Bridge keeps the session loaded and holds restarts for about ${Math.round(BACKGROUND_COMMAND_PROTECT_MS / 60_000)} minutes after the command started. Later unloading of an idle session stops its commands and delivers a <bridge_notice> naming them.
`.trim();

// Keep each pattern inside its function: the prompt fingerprint hashes function source.
const codingModeStatementRemovers = new Map<string, (content: string) => string>();

/** Drops the runtime's coding-mode line, searching only between identity and tone sections. */
export function createCodingModeStatementRemover(identityText: string, toneText = "<response_style>"): (content: string) => string {
  // One function per identity keeps rebuilt session configs deep-equal.
  const cacheKey = JSON.stringify([identityText, toneText]);
  const cached = codingModeStatementRemovers.get(cacheKey);
  if (cached) return cached;
  if (codingModeStatementRemovers.size >= 16) {
    codingModeStatementRemovers.delete(codingModeStatementRemovers.keys().next().value!);
  }
  const remover = (content: string): string => {
    const statement = "You are an interactive tool that helps users with software engineering tasks.";
    if (!content.startsWith(identityText)) return content;
    const start = content.indexOf(statement, identityText.length);
    // The runtime renders it before the tone section, which holds user-authored style guidance.
    const toneStart = content.indexOf(toneText, identityText.length);
    if (start < 0 || (toneStart >= 0 && start > toneStart)) return content;
    // With no tone text to stop at, only a statement right after the identity is surely the CLI's.
    if (toneStart < 0 && content.slice(identityText.length, start).trim()) return content;
    const before = content.slice(0, start).replace(/[^\S\r\n]*$/, "");
    const after = content.slice(start + statement.length);
    // On its own line the statement takes its trailing blank lines with it; inline, only itself.
    return /(?:^|\n)$/.test(before) ? before + after.replace(/^[^\S\r\n]*(?:\r?\n)+/, "") : before + after;
  };
  codingModeStatementRemovers.set(cacheKey, remover);
  return remover;
}

/** tool_efficiency: Bridge output is rendered in a web and mobile chat, not a terminal. */
export function removeCliOutputSurfaceNote(content: string): string {
  // agent-text-audit: tool-output (the Copilot CLI's built-in system prompt)
  return content.replace(/^[^\S\r\n]*Your output appears in a command-line interface\b.*(?:\r?\n|$)/m, "").trimEnd();
}

/** Removes tagged blocks of the CLI's text; a tag this model or CLI does not render is a no-op. */
function dropBlocks(content: string, tags: readonly string[]): string {
  return tags.reduce((text, tag) =>
    text.replace(new RegExp(`^<${tag}>[^\\S\\r\\n]*$[\\s\\S]*?^</${tag}>[^\\S\\r\\n]*$(?:\\r?\\n)*`, "gm"), ""), content).trimEnd();
}

/** tool_instructions: drops advice the tool definitions repeat or the Bridge's rules replace. */
export function removeGenericToolGuidance(content: string): string {
  return dropBlocks(content, ["ask_user", "sql", "task", "code_search_tools"]);
}

/** runtime_instructions: drops generic coaching and keeps the GPT channel rule. */
export function rewriteRuntimeWorkGuidance(content: string): string {
  const preamble = `<preamble_messages>
Share brief updates in the \`commentary\` channel. They are interim updates, not final answers.
Strict same-response gate: Every non-empty commentary response MUST include its next necessary tool call and no final content; otherwise omit it.
</preamble_messages>`;
  // agent-text-audit: tool-output (the Copilot CLI's built-in system prompt)
  const rewritten = content.replace(/^<preamble_messages>[\s\S]*?^<\/preamble_messages>/m, () => preamble);
  return dropBlocks(rewritten, ["user_progress_updates", "autonomy_and_persistence", "subagent_usage", "content_exclusion_policy"]);
}

/** code_change_rules: backfills engineering and simplicity rules for every model. */
export function ensureCodeChangeQualityRules(content: string): string {
  // agent-text-audit: tool-output (the Copilot CLI's built-in system prompt)
  const hasExpandedRules = /Fix the root cause|Verify the exact requirement/.test(content);
  const helperRule = "* Avoid adding unrequested safeguards or extra gates, and keep helper checks proportionate: distinguish a failure in the target behavior from an unrelated or cleanup issue in your own helper.";
  // agent-text-audit: tool-output (the Copilot CLI's built-in system prompt)
  const hasHelperRule = /keep helper checks proportionate/i.test(content);
  const additions = hasExpandedRules
    ? (hasHelperRule ? [] : [helperRule])
    : [
      "* Fix the root cause and core ask; avoid shortcuts, speculation, and hacks.",
      "* Verify the exact requirement, not a proxy.",
      "* Prefer the simplest implementation that satisfies the request; avoid unnecessary abstractions, unrequested safeguards, or extra gates.",
      "* Keep helper checks proportionate: distinguish a failure in the target behavior from an unrelated or cleanup issue in your own helper.",
    ];
  if (additions.length === 0) return content;
  const block = additions.join("\n");
  const closeTag = "</rules_for_code_changes>";
  const closeIndex = content.indexOf(closeTag);
  if (closeIndex >= 0) {
    const before = content.slice(0, closeIndex).trimEnd();
    return `${before}\n${block}\n${content.slice(closeIndex)}`;
  }
  const trimmed = content.trimEnd();
  return trimmed ? `${trimmed}\n${block}` : block;
}

const stagingRulesTransforms = new Map<string, (content: string) => string>();

/** code_change_rules: backfills the rules, then appends the staging text when there is one. */
export function createCodeChangeRulesTransform(stagingText?: string): (content: string) => string {
  if (!stagingText) return ensureCodeChangeQualityRules;
  // One function per text keeps rebuilt session configs deep-equal.
  const cached = stagingRulesTransforms.get(stagingText);
  if (cached) return cached;
  if (stagingRulesTransforms.size >= 16) stagingRulesTransforms.delete(stagingRulesTransforms.keys().next().value!);
  const transform = (content: string): string => {
    const base = ensureCodeChangeQualityRules(content);
    return base ? `${base}\n\n${stagingText}` : stagingText;
  };
  stagingRulesTransforms.set(stagingText, transform);
  return transform;
}

/** last_instructions: response length is owned by the Bridge response-style setting. */
export function removeConciseReplyDirective(content: string): string {
  // agent-text-audit: tool-output (the Copilot CLI's built-in system prompt)
  return dropBlocks(content.replace(/^[^\S\r\n]*(?:Respond concisely to the user|Your goal is to deliver complete)\b.*(?:\r?\n|$)/gm, ""),
    ["tool_calling", "task_completion"]);
}

/** last_instructions: restates concise style at the prompt tail when Default detail is concise. */
export function applyConciseReplyDirective(content: string): string {
  // agent-text-audit: tool-output (the Copilot CLI's built-in system prompt)
  const stripped = dropBlocks(content.replace(/^[^\S\r\n]*(?:Respond concisely to the user|Your goal is to deliver complete)\b.*(?:\r?\n|$)/gm, ""),
    ["tool_calling", "task_completion"]);
  const reminder = "Response style is concise (unless the user asked for detail): lead with the answer in short plain sentences, cut filler, walkthroughs, recaps, unasked sections, and repeats of UI cards or task notes, and stop once the request is met; stay clear and self-contained rather than cryptic.";
  return stripped ? `${stripped}\n${reminder}` : reminder;
}

/** last_instructions: asks for right-sized replies at the prompt tail when detail is adaptive. */
export function applyAdaptiveReplyDirective(content: string): string {
  // agent-text-audit: tool-output (the Copilot CLI's built-in system prompt)
  const stripped = dropBlocks(content.replace(/^[^\S\r\n]*(?:Respond concisely to the user|Your goal is to deliver complete)\b.*(?:\r?\n|$)/gm, ""),
    ["tool_calling", "task_completion"]);
  const reminder = "Match reply length to the user's question: lead with the answer in short plain sentences, keep narrow questions and follow-ups brief without repeating UI cards or task notes, and expand when depth is requested or needed; stay clear and self-contained rather than cryptic.";
  return stripped ? `${stripped}\n${reminder}` : reminder;
}

export const TOOL_NAMING_GUIDANCE = `
<tool_naming>
Bridge-owned tools are first-class tools with canonical names such as docs_read, task_update, and calendar_list. Always call them by those exact names.
</tool_naming>
`.trim();

export const WORK_REFERENCE_GUIDANCE = `
<work_reference_links>
When referring to an Azure DevOps work item or pull request in a user-facing response, prefer its full Markdown link instead of only a numeric ID. Put the link on its own line when a rich preview would be useful. Copilot Bridge renders standalone Azure DevOps work-item and pull-request links as preview cards.
</work_reference_links>
`.trim();

export const DOC_LINK_GUIDANCE = `
<docs_links>
Link a knowledge base page as [[page-path|title]] or [title](bridge://doc/page-path), using the exact path from docs_read or docs_search. Read a page before summarizing it. Do not use wikilinks for repository files or websites. Put the link on its own line when the page is the main result.
</docs_links>
`.trim();

export const COMPUTER_USE_OFF_GUIDANCE = `
<computer_use>
Desktop computer use is turned off for this Bridge, so this session has no computer-use tools. If a task needs it, say so and point the user to Settings > Assistant > Computer use.
</computer_use>
`.trim();

export const COMPUTER_USE_CUA_MISSING_GUIDANCE = `
<computer_use>
Desktop computer use is on, but Cua Driver is not installed yet, so this session has no desktop tools. If a task needs them, point the user to Settings > Assistant > Computer use to install it.
</computer_use>
`.trim();

/** Rules for Cua Driver's desktop tools; the foreground part is also enforced before each call. */
export function computerUseCuaGuidance(awayAfterMinutes: number): string {
  return `
<computer_use>
Desktop apps on this PC are driven with Cua Driver's tools (names start with "cua-"). They load on demand: search for "cua" with the tool search tool before the first use. Start from cua-get_guide or the server instructions, find windows with cua-list_windows, read with cua-get_window_state, and batch actions with cua-run_steps or cua-run_script. Element tokens last for this chat's connection only.

Background work is always allowed, whether or not the user is at the PC, so use it rather than handing the user steps you can do: listing, reading and screenshotting windows, launching, closing and restarting apps, and clicking, typing and setting values in a window you name (an element token, or pid and window_id) with Cua's default background delivery.

Foreground work means cua-bring_to_front, cua-invoke_menu, delivery_mode "foreground" or foreground_fallback, input with no window named, and moving the pointer. It is allowed when either holds:
- The user is away: no keyboard or mouse input on this PC for at least ${awayAfterMinutes} minutes (input through a remote desktop window counts). Then you have full control of the desktop.
- The user allowed it: ${CUA_FOREGROUND_REQUEST_TOOL} shows them an Allow button, and once they allow, this chat may use the foreground for ${CUA_FOREGROUND_GRANT_MINUTES} minutes. Call it when a step needs the foreground while they are here, and right away when they tell you in chat that you may take over.
Otherwise the Bridge refuses that one call. A refusal is not a reason to stop: try the background route, then ask with ${CUA_FOREGROUND_REQUEST_TOOL}, or wait until the user is away if the task can wait. Use Cua's own foreground tools rather than shell focus tricks.

Always: the usual approval rules apply (sending as the user, purchases, deleting their data, installing software). Don't unlock a locked screen. Hand UAC, Windows Security and credential prompts to the user.
</computer_use>
`.trim();
}

export const IMAGE_GENERATION_GUIDANCE = `
<image_generation>
When you call the image tool, set quality to "medium" unless the user asks for another quality. Generated and edited images attach to your reply automatically. Do not embed or link them in your reply or publish them again; give the saved path only when the user asks for the file.
</image_generation>
`.trim();

export const STAGING_INSTRUCTIONS = `
<staging_workflow>
When modifying code in this repository (the Copilot Bridge):
1. Use the staging init tool (canonical label: staging_init) to create a fresh, isolated worktree
2. Make ALL code edits in the returned staging directory — never in the production directory. Follow its AGENTS.md; the repository is public on GitHub, so examples, tests, comments and docs use made-up values, never the owner's real addresses, machine names, accounts, people, employer data or data copied from their Bridge
3. Run quality checks in the staging directory:
   - Use npm run check:fast during ordinary implementation loops when you need a quick branch-health check.
   - Use the focused npm run check:client, npm run check:server, npm run check:launcher, or npm run check:staging lane that matches the files you changed.
   - Final validation is enforced by staging_preview by default, or by staging_deploy when preview validation was skipped or invalidated. Do not rerun npm run check:pr immediately before a validating preview.
4. Use the staging preview tool (canonical label: staging_preview) to build the staged frontend and, when available, start an isolated staged backend
   - Do independent work while it builds, then call management_job_wait with its jobId when you need the result. In Autopilot, do not end your turn just to wait for preview validation.
5. Share the preview URL with the user and WAIT for their confirmation before proceeding
6. Only after the user approves, use the staging deploy tool (canonical label: staging_deploy) with a descriptive commit message
7. Deploys request a background restart. Keep working normally: new work and management jobs remain available, and the restart waits until everything is idle. Do not wait for a restart or avoid tool calls just because one is pending.

If staging_deploy fails due to rebase conflicts:
- Your staging worktree is still intact — do NOT call staging_cleanup
- Follow the resolution steps returned by staging_deploy (rebase, resolve conflicts, continue)
- Use the staging deploy tool again after resolving — it will skip the commit and proceed to merge
- Only use staging_cleanup if you want to completely abandon your changes

IMPORTANT: Never edit source files directly in the production directory.
Always use the staging workflow for any code changes to this codebase.
For non-code restarts (config, env), use the self restart tool (canonical label: self_restart) instead.
For pulling the latest remote code and restarting, use the self update tool (canonical label: self_update) instead.
</staging_workflow>
`.trim();

export const ASK_USER_CONTEXT_GUIDANCE = `
<ask_user_context>
Ask with the ask_user tool, not in plain text. The user cannot see your thinking, and may read the form alone from Home or voice. Include the facts, options, consequences and recommendation needed to decide, plus the full draft and destination for any message awaiting approval.
</ask_user_context>
`.trim();

export const BROWSER_GUIDANCE = `
<browser_escalation>
Use web_fetch for a simple page. Escalate to browser_fetch for HTTP 403/429, empty/incomplete content, JavaScript-only pages, or human-check/access-denied text.
Use browser_exec for multi-step work, browser_session_* for continuity or handoff, and the browser skill only for unsupported low-level workflows. Use browser_web_search if web_search fails or rendered search-engine verification is needed.
</browser_escalation>
<browser_blocks>
\`blocked\` in a browser result means the site refused the page and did not let an automatic check pass within 20 seconds. \`pageText\` is all the text of a nearly empty page. Read it, and the snapshot: a one-shot result brings one, in a session take one. It also shows a check inside a frame, except the frames listed in \`frames\`.
- A human check, or a CAPTCHA before a step: open the page in a browser session and use browser_session_handoff so the user can pass it.
- The site refuses access: use another source and report it. Do not repeat the call.
At a sign-in form, try browser_sign_in first, then hand off if no saved login works. Passwords go in the browser, never the chat.
</browser_blocks>
`.trim();

export const RESEARCH_GUIDANCE = `
<research_behavior>
Look up changing facts and third-party behavior instead of relying on memory. Prefer authoritative sources and known URLs, and do not guess API shapes.
web_search returns another model's summary, not raw results. Ask one thing per call, request quotes and source URLs, and open the source before relying on an important claim.
</research_behavior>
`.trim();

export const HOME_GUIDANCE = `
<native_home>
Home, tasks, checklists and chats show the same records, so do not make a second copy of something already there.
- ${CURRENT_NOTES_GUIDANCE}
- Update the next step with task_update_momentum when you stop or change direction, not after each action.
- Put only accepted work on checklists. A suggestion stays a suggestion until the user accepts it.
- Docs are pages the user opens to read or use. How a project works belongs in its repo, and material that mainly helps agents stays with the work.
- Finished checklists and idle chats do not complete a task. Completing, archiving and setting aside are the user's choice.
</native_home>
`.trim();
