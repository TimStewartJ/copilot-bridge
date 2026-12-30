import { describe, expect, it } from "vitest";
import {
  applyAdaptiveReplyDirective,
  applyConciseReplyDirective,
  createCodeChangeRulesTransform,
  createCodingModeStatementRemover,
  ensureCodeChangeQualityRules,
  removeCliOutputSurfaceNote,
  removeConciseReplyDirective,
  removeGenericToolGuidance,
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

  it("drops generic coaching blocks whole and keeps everything around them", () => {
    const content = [
      "<preamble_messages>\nStay silent while waiting.\n</preamble_messages>",
      "<user_progress_updates>\nUpdate often.\n</user_progress_updates>",
      "<editing_constraints>\n- Keep edits small.\n</editing_constraints>",
      "<autonomy_and_persistence>\n- Try another way.\n</autonomy_and_persistence>",
      "<subagent_usage>\n- Do it yourself.\n</subagent_usage>",
      "<content_exclusion_policy>\nSome files are restricted.\n</content_exclusion_policy>",
      "<session_context>\nSession folder: /tmp/example\n</session_context>",
    ].join("\n\n");
    const rewritten = rewriteRuntimeWorkGuidance(content);
    expect(rewritten).toMatch(/^<preamble_messages>\n[^]*Strict same-response gate[^]*\n<\/preamble_messages>\n\n<editing_constraints>\n- Keep edits small\.\n<\/editing_constraints>\n\n<session_context>\nSession folder: \/tmp\/example\n<\/session_context>$/);
    expect(rewritten).not.toContain("Stay silent while waiting.");
    expect(rewriteRuntimeWorkGuidance(rewritten)).toBe(rewritten);
    expect(rewriteRuntimeWorkGuidance(content.replace(/\n/g, "\r\n"))).not.toMatch(/Try another way|Do it yourself|Update often/);

    const tools = "<skill>\nA skill that mentions <task> and </task> in a sentence.\n</skill>\n"
      + "<sql>\n```sql\nSELECT 1;\n```\n</sql>\n<grep>\nNotes.\n</grep>\n<task>\n**Delegation**\n</task>\nUse real objects.";
    expect(removeGenericToolGuidance(tools))
      .toBe("<skill>\nA skill that mentions <task> and </task> in a sentence.\n</skill>\n<grep>\nNotes.\n</grep>\nUse real objects.");
    expect(removeGenericToolGuidance("<task>\nNever closed.")).toBe("<task>\nNever closed.");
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

  it("ends the prompt with the user's reply style instead of the CLI's closing coaching", () => {
    const kept = "<subagent_model_preferences>\n- coder: model-a\n</subagent_model_preferences>";
    const content = "<tool_calling>\nKeep going.\n</tool_calling>\nYour goal is to deliver complete, working solutions. Iterate.\n\n"
      + `<task_completion>\n* Verify.\n</task_completion>\n\n${kept}\nRespond concisely to the user, but be thorough in your work.\n`;
    const conciseReminder = "Response style is concise (unless the user asked for detail): lead with the answer in short plain sentences, cut filler, walkthroughs, recaps, unasked sections, and repeats of UI cards or task notes, and stop once the request is met; stay clear and self-contained rather than cryptic.";
    const adaptiveReminder = "Match reply length to the user's question: lead with the answer in short plain sentences, keep narrow questions and follow-ups brief without repeating UI cards or task notes, and expand when depth is requested or needed; stay clear and self-contained rather than cryptic.";

    expect(removeConciseReplyDirective(content).trim()).toBe(kept);
    expect(applyConciseReplyDirective(content).trim()).toBe(`${kept}\n${conciseReminder}`);
    expect(applyAdaptiveReplyDirective(content).trim()).toBe(`${kept}\n${adaptiveReminder}`);
    expect(applyConciseReplyDirective(content.replace(/\n/g, "\r\n")).trim())
      .toBe(`${kept.replace(/\n/g, "\r\n")}\n${conciseReminder}`);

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
