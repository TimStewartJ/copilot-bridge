import { describe, expect, it } from "vitest";
import {
  applyAdaptiveReplyDirective,
  applyConciseReplyDirective,
  createCodeChangeRulesTransform,
  createCodingModeStatementRemover,
  ensureCodeChangeQualityRules,
  removeCliOutputSurfaceNote,
  removeConciseReplyDirective,
  rewriteRuntimeWorkGuidance,
  STAGING_INSTRUCTIONS,
} from "../session-instructions.js";
import { fingerprintPromptConfig } from "../session-prompt-fingerprint.js";

const MODE = "You are an interactive tool that helps users with software engineering tasks.";

describe("system prompt section transforms", () => {
  it("removes the CLI output-surface note and keeps the rest of tool_efficiency", () => {
    const content = "# Tool usage efficiency\n* Batch calls.\n\nYour output appears in a command-line interface.";
    expect(removeCliOutputSurfaceNote(content)).toBe("# Tool usage efficiency\n* Batch calls.");
    expect(removeCliOutputSurfaceNote(content.replace(/\n/g, "\r\n"))).toBe("# Tool usage efficiency\r\n* Batch calls.");
  });

  it("rewrites existing work-style blocks and upserts missing progress or autonomy blocks", () => {
    const content = [
      "<preamble_messages>\nStay silent while waiting.\n</preamble_messages>",
      "<editing_constraints>\n- Keep edits small.\n</editing_constraints>",
      "<autonomy_and_persistence>\n- Stop with a concise summary.\n</autonomy_and_persistence>",
      "<subagent_usage>\n- Do it yourself.\n</subagent_usage>",
      "<session_context>\nSession folder: /tmp/example\n</session_context>",
    ].join("\n\n");
    const rewritten = rewriteRuntimeWorkGuidance(content);
    expect(rewritten).not.toContain("Stay silent while waiting.");
    expect(rewritten).toContain("Strict same-response gate");
    expect(rewritten).not.toContain("<user_progress_updates>");
    expect(rewritten).not.toContain("Stop with a concise summary.");
    expect(rewritten).toContain("actual goal rather than an intermediate step");
    expect(rewritten).toContain("save turns or tokens");
    expect(rewritten).toContain("If the user asks a side question");
    expect(rewritten).not.toContain("subagent_usage");
    expect(rewritten).toContain("<editing_constraints>\n- Keep edits small.\n</editing_constraints>\n\n<autonomy_and_persistence>");
    expect(rewritten).toMatch(/<\/autonomy_and_persistence>\n\n<session_context>\nSession folder: \/tmp\/example\n<\/session_context>$/);
    expect(rewriteRuntimeWorkGuidance(rewritten)).toBe(rewritten);
    expect(rewriteRuntimeWorkGuidance(content.replace(/\n/g, "\r\n"))).not.toContain("subagent_usage");

    const session = "<session_context>\nx\n</session_context>\n\n";
    const policy = "<content_exclusion_policy>\nSome files are restricted.\n</content_exclusion_policy>\n";
    const references = "<github_reference_formatting>\ny\n</github_reference_formatting>";
    expect(rewriteRuntimeWorkGuidance(session + policy + references)).toBe(rewriteRuntimeWorkGuidance(session + references));

    const nativeProgress = "<user_progress_updates>\nUpdate often.\n</user_progress_updates>\n<session_context>\nx\n</session_context>";
    const upsertedAutonomy = rewriteRuntimeWorkGuidance(nativeProgress);
    expect(upsertedAutonomy).toContain("<user_progress_updates>\nUpdate often.\n</user_progress_updates>");
    expect(upsertedAutonomy).not.toContain("<preamble_messages>");
    expect(upsertedAutonomy.split("<user_progress_updates>")).toHaveLength(2);
    expect(upsertedAutonomy).toMatch(/<\/user_progress_updates>\n\n<autonomy_and_persistence>[\s\S]*<\/autonomy_and_persistence>\n\n<session_context>\nx\n<\/session_context>$/);
    expect(rewriteRuntimeWorkGuidance(upsertedAutonomy)).toBe(upsertedAutonomy);

    const fallback = "<session_context>\nx\n</session_context>";
    const upsertedBoth = rewriteRuntimeWorkGuidance(fallback);
    expect(upsertedBoth).not.toContain("<preamble_messages>");
    expect(upsertedBoth).toMatch(/^<user_progress_updates>[\s\S]*<\/user_progress_updates>\n\n<autonomy_and_persistence>[\s\S]*<\/autonomy_and_persistence>\n\n<session_context>\nx\n<\/session_context>$/);
    expect(rewriteRuntimeWorkGuidance(upsertedBoth)).toBe(upsertedBoth);

    expect(rewriteRuntimeWorkGuidance("<editing_constraints>\n- Keep edits small.\n</editing_constraints>"))
      .toMatch(/^<editing_constraints>\n- Keep edits small\.\n<\/editing_constraints>\n\n<user_progress_updates>[\s\S]*<\/autonomy_and_persistence>$/);
  });

  it("backfills code-change quality rules, appends staging when requested, and fingerprints distinctly", () => {
    const generic = "<rules_for_code_changes>\n* Keep changes surgical.\n</rules_for_code_changes>";
    const backfilled = ensureCodeChangeQualityRules(generic);
    expect(backfilled).toContain("* Keep changes surgical.");
    expect(backfilled).toContain("Fix the root cause and core ask");
    expect(backfilled).toContain("Verify the exact requirement, not a proxy");
    expect(backfilled).toContain("unrequested safeguards, or extra gates");
    expect(backfilled).toContain("Keep helper checks proportionate");
    expect(backfilled.endsWith("</rules_for_code_changes>")).toBe(true);
    expect(ensureCodeChangeQualityRules(backfilled)).toBe(backfilled);

    const expanded = "<rules_for_code_changes>\n* Fix the root cause.\n</rules_for_code_changes>";
    const withHelper = ensureCodeChangeQualityRules(expanded);
    expect(withHelper).toContain("* Fix the root cause.");
    expect(withHelper).not.toContain("Verify the exact requirement, not a proxy");
    expect(withHelper).toContain("unrequested safeguards or extra gates");
    expect(withHelper).toContain("keep helper checks proportionate");
    expect(withHelper.endsWith("</rules_for_code_changes>")).toBe(true);
    expect(ensureCodeChangeQualityRules(withHelper)).toBe(withHelper);

    expect(ensureCodeChangeQualityRules("* Keep changes surgical.")).toContain("Fix the root cause and core ask");

    const plain = createCodeChangeRulesTransform();
    const staged = createCodeChangeRulesTransform(STAGING_INSTRUCTIONS);
    expect(createCodeChangeRulesTransform()).toBe(plain);
    expect(createCodeChangeRulesTransform(STAGING_INSTRUCTIONS)).toBe(staged);
    expect(staged(generic)).toBe(`${backfilled}\n\n${STAGING_INSTRUCTIONS}`);
    const hashes = [plain, staged].map((action) =>
      fingerprintPromptConfig({ systemMessage: { sections: { code_change_rules: { action } } } }).sections,
    );
    expect(new Set(hashes).size).toBe(2);
  });

  it("removes only the concise-reply directive from last_instructions", () => {
    const content = "<task_completion>\n* Verify.\n</task_completion>\nRespond concisely to the user, but be thorough in your work.\n";
    expect(removeConciseReplyDirective(content)).toBe("<task_completion>\n* Verify.\n</task_completion>");
  });

  it("replaces the CLI concise-reply directive with style-specific Bridge tail reminders and fingerprints each distinctly", () => {
    const content = "<task_completion>\n* Verify.\n</task_completion>\nRespond concisely to the user, but be thorough in your work.\n";
    const conciseReminder = "Response style is concise (unless the user asked for detail): lead with the answer in short plain sentences, cut filler, walkthroughs, recaps, unasked sections, and repeats of UI cards or task notes, and stop once the request is met; stay clear and self-contained rather than cryptic.";
    const adaptiveReminder = "Match reply length to the user's question: lead with the answer in short plain sentences, keep narrow questions and follow-ups brief without repeating UI cards or task notes, and expand when depth is requested or needed; stay clear and self-contained rather than cryptic.";

    expect(applyConciseReplyDirective(content)).toBe(`<task_completion>\n* Verify.\n</task_completion>\n${conciseReminder}`);
    expect(applyConciseReplyDirective(content.replace(/\n/g, "\r\n"))).toBe(
      `<task_completion>\r\n* Verify.\r\n</task_completion>\n${conciseReminder}`,
    );
    expect(applyConciseReplyDirective("<task_completion>\n* Verify.\n</task_completion>"))
      .toBe(`<task_completion>\n* Verify.\n</task_completion>\n${conciseReminder}`);

    expect(applyAdaptiveReplyDirective(content)).toBe(`<task_completion>\n* Verify.\n</task_completion>\n${adaptiveReminder}`);

    const hashes = [applyConciseReplyDirective, applyAdaptiveReplyDirective, removeConciseReplyDirective]
      .map((action) => fingerprintPromptConfig({ systemMessage: { sections: { last_instructions: { action } } } }).sections);
    expect(new Set(hashes).size).toBe(3);
  });

  it("removes the software-engineering mode statement whether it is its own paragraph or joined to the identity", () => {
    const remove = createCodingModeStatementRemover("Bridge identity.");
    expect(remove(`Bridge identity.\n\n${MODE}\n\n<response_style>`)).toBe("Bridge identity.\n\n<response_style>");
    expect(remove(`Bridge identity. ${MODE}\n\n<response_style>`)).toBe("Bridge identity.\n\n<response_style>");
    expect(remove(`Bridge identity.\r\n\r\n${MODE}\r\n\r\n<response_style>`)).toBe("Bridge identity.\r\n\r\n<response_style>");
  });

  it("never edits a custom identity that contains the mode statement", () => {
    const identity = `Custom identity. ${MODE}`;
    const remove = createCodingModeStatementRemover(identity);
    expect(remove(`${identity}\n\n${MODE}\n\n<response_style>`)).toBe(`${identity}\n\n<response_style>`);
    expect(remove(`${identity}\n\n<response_style>`)).toBe(`${identity}\n\n<response_style>`);
    expect(remove(`Something else\n\n${MODE}`)).toBe(`Something else\n\n${MODE}`);
  });

  it("never edits user style guidance in the tone section", () => {
    const remove = createCodingModeStatementRemover("Bridge identity.");
    const withoutRuntimeStatement = `Bridge identity.\n\n<response_style>\nGuidance: ${MODE}\n</response_style>`;
    expect(remove(withoutRuntimeStatement)).toBe(withoutRuntimeStatement);
    expect(remove(`Bridge identity.\n\n${MODE}\n\n<response_style>\nGuidance: ${MODE}\n</response_style>`))
      .toBe(`Bridge identity.\n\n<response_style>\nGuidance: ${MODE}\n</response_style>`);
  });
});
