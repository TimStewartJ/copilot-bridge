import { describe, expect, it } from "vitest";
import { setupTestDb } from "./helpers.js";
import { createSettingsStore } from "../settings-store.js";
import { MODEL_ROLES } from "../../shared/model-roles.js";
import { describeModelCatalog, resolveModelRole } from "../model-roles.js";
import { buildSubagentPlan, drawReviewers, eligibleReviewers, reviewTaskArgs } from "../../shared/subagent-settings.js";

const PRESETS = {
  preset1: { model: "gpt-6-luna", reasoningEffort: "max", contextTier: "long_context" as const },
  preset2: { model: "gpt-6.1-sol", reasoningEffort: "max", contextTier: "long_context" as const },
  preset3: { model: "claude-opus-5.5", reasoningEffort: "high", contextTier: "long_context" as const },
};

function storeWith(settings: Record<string, unknown>) {
  const db = setupTestDb();
  db.prepare("INSERT INTO settings (key, value) VALUES ('app', ?)").run(JSON.stringify(settings));
  return createSettingsStore(db);
}

const MODELS = [
  { id: "gpt-6-luna", supportedReasoningEfforts: ["none", "low", "high", "max"] },
  { id: "gpt-6.1-sol", supportedReasoningEfforts: ["low", "high", "xhigh", "max"], billing: { tokenPrices: { outputPrice: 400, longContext: { maxPromptTokens: 500_000 } } } },
  { id: "claude-opus-5.5", supportedReasoningEfforts: ["low", "high", "max"], billing: { tokenPrices: { outputPrice: 500, longContext: { maxPromptTokens: 500_000 } } } },
  { id: "old-model", policy: { state: "disabled" } },
];

describe("model roles in settings", () => {
  it("infers roles from settings made before roles only where they already equal a tier", () => {
    // Real-world settings: default sol/xhigh (no tier matches), deferred worker = Fast.
    const store = storeWith({
      model: "gpt-6.1-sol", reasoningEffort: "xhigh", contextTier: "long_context",
      modelPresets: PRESETS, deferWorker: { model: "gpt-6-luna", reasoningEffort: "max", contextTier: "long_context" },
    });
    const settings = store.getSettings();
    expect(settings.modelRoles).toEqual({ background: { tier: "preset1" } });
    expect(settings.model).toBe("gpt-6.1-sol");
    expect(settings.reasoningEffort).toBe("xhigh");
  });

  it("writes a tier into the older fields, and follows the tier when it is edited", () => {
    const store = storeWith({ model: "gpt-6.1-sol", reasoningEffort: "xhigh", modelPresets: PRESETS });
    store.updateSettings({ modelRoles: { chat: { tier: "preset2" }, background: { tier: "preset1" } } });
    let settings = store.getSettings();
    expect(settings).toMatchObject({ model: "gpt-6.1-sol", reasoningEffort: "max", contextTier: "long_context" });
    expect(settings.deferWorker).toEqual(PRESETS.preset1);

    store.updateSettings({ modelPresets: { ...PRESETS, preset2: { model: "claude-opus-5.5", reasoningEffort: "high" } } });
    settings = store.getSettings();
    expect(settings).toMatchObject({ model: "claude-opus-5.5", reasoningEffort: "high" });
    expect(settings.contextTier).toBeUndefined();
  });

  it("a direct change of an older field makes that role follow the field, keeping the rest", () => {
    const store = storeWith({ modelPresets: PRESETS, modelRoles: { chat: { tier: "preset2" }, background: { tier: "preset1" } } });
    store.updateSettings({ reasoningEffort: "low" });
    const settings = store.getSettings();
    expect(settings.modelRoles).toEqual({ background: { tier: "preset1" } });
    expect(settings).toMatchObject({ model: "gpt-6.1-sol", reasoningEffort: "low", contextTier: "long_context" });
  });

  it("an unchanged older field sent back, or a role set in the same write, leaves the role on its tier", () => {
    const store = storeWith({ modelPresets: PRESETS, modelRoles: { chat: { tier: "preset2" } } });
    const current = store.getSettings();
    store.updateSettings({ model: current.model, reasoningEffort: current.reasoningEffort });
    expect(store.getSettings().modelRoles?.chat).toEqual({ tier: "preset2" });
    store.updateSettings({ model: "gpt-6-luna", modelRoles: { chat: { tier: "preset3" } } });
    expect(store.getSettings()).toMatchObject({ model: "claude-opus-5.5", modelRoles: { chat: { tier: "preset3" } } });
  });

  it("refuses a model or family for field-backed roles, invalid families, and unknown roles; allows tier, family, and custom on sub-agent roles", () => {
    const store = storeWith({ modelPresets: PRESETS });
    expect(() => store.updateSettings({ modelRoles: { chat: { model: "x" } } } as never)).toThrow(/takes a tier/);
    expect(() => store.updateSettings({ modelRoles: { chat: { family: "claude" } } } as never)).toThrow(/takes a tier/);
    expect(() => store.updateSettings({ modelRoles: { background: { family: "gpt" } } } as never)).toThrow(/takes a tier/);
    expect(() => store.updateSettings({ modelRoles: { nope: { tier: "preset1" } } } as never)).toThrow(/not a known role/);
    // Helm's own look at all Bridges was once a role of its own; it is Helm now.
    expect(() => store.updateSettings({ modelRoles: { thinker: { tier: "preset3" } } } as never)).toThrow(/not a known role/);
    expect(() => store.updateSettings({ modelRoles: { subagents: { tier: "preset9" } } } as never)).toThrow(/preset1/);
    expect(() => store.updateSettings({ modelRoles: { coder: { family: "claude", tier: "preset1" } } } as never)).toThrow(/cannot combine family/);
    expect(() => store.updateSettings({ modelRoles: { coder: { family: "claude", model: "x" } } } as never)).toThrow(/cannot combine family/);
    expect(() => store.updateSettings({ modelRoles: { coder: { family: "bad family!" } } } as never)).toThrow(/valid model family/);
    expect(() => store.updateSettings({ bestModels: { claude: { family: "claude" } } } as never)).toThrow(/not a family/);
    expect(() => store.updateSettings({ modelAbTest: { enabled: false, a: { family: "claude" }, b: { tier: "preset2" } } } as never)).toThrow(/not a family/);
    store.updateSettings({
      modelRoles: {
        subagents: { model: "gpt-6.1-sol", reasoningEffort: "xhigh" },
        workers: { family: " GPT " },
        coder: { tier: "preset2" },
        visual: { family: "gemini" },
        writer: { family: "Claude" },
        reviewers: { model: "claude-opus-5.5", reasoningEffort: "high" },
        helm: { model: "claude-opus-5.5", reasoningEffort: "high" },
      },
    });
    expect(store.getSettings().modelRoles).toEqual({
      subagents: { model: "gpt-6.1-sol", reasoningEffort: "xhigh" },
      workers: { family: "gpt" },
      coder: { tier: "preset2" },
      visual: { family: "gemini" },
      writer: { family: "claude" },
      reviewers: { model: "claude-opus-5.5", reasoningEffort: "high" },
      helm: { model: "claude-opus-5.5", reasoningEffort: "high" },
    });
  });

  it("migrates legacy visualReview settings into the broadened visual role", () => {
    const store = storeWith({
      modelPresets: PRESETS,
      modelRoles: { visualReview: { family: "Gemini" }, coder: { tier: "preset2" } },
    });
    expect(store.getSettings().modelRoles).toEqual({
      visual: { family: "gemini" },
      coder: { tier: "preset2" },
    });

    // Explicit visual takes precedence over legacy visualReview, including clearing it.
    store.updateSettings({
      modelRoles: { visualReview: { family: "gemini" }, visual: { tier: "preset3" } } as never,
    });
    expect(store.getSettings().modelRoles).toEqual({ visual: { tier: "preset3" } });

    store.updateSettings({
      modelRoles: { visualReview: { family: "gemini" }, visual: null } as never,
    });
    expect(store.getSettings().modelRoles).toEqual({});

    expect(() => store.updateSettings({
      modelRoles: { visualReview: { family: "bad family!" } } as never,
    })).toThrow(/valid model family/);
  });
});

describe("Helm's model from before it was a role of its own", () => {
  it("becomes a custom Helm role with the typed effort, and the efforts are kept only for Tether", () => {
    const store = storeWith({ model: "gpt-6-luna", helm: { model: "gpt-6.1-sol", typedReasoningEffort: "max", spokenReasoningEffort: "none", voice: "af_heart" } });
    const settings = store.getSettings();
    expect(settings.modelRoles).toEqual({ helm: { model: "gpt-6.1-sol", reasoningEffort: "max" } });
    expect(settings.helm).toEqual({ voice: "af_heart", legacy: { typedReasoningEffort: "max", spokenReasoningEffort: "none" } });
    // Choosing Automatic later sticks: nothing brings the old model back.
    store.updateSettings({ modelRoles: {}, helm: settings.helm });
    expect(store.getSettings().modelRoles).toEqual({});
  });

  it("leaves a Helm role that is already set alone", () => {
    const store = storeWith({ modelPresets: PRESETS, modelRoles: { helm: { tier: "preset3" } }, helm: { model: "claude-opus-5.5" } });
    expect(store.getSettings().modelRoles).toEqual({ helm: { tier: "preset3" } });
    expect(store.getSettings().helm).toBeUndefined();
  });
});

describe("model roles when a tier or model goes away", () => {
  it("a role on a tier that loses its model keeps what it last ran on", () => {
    const store = storeWith({ model: "gpt-6.1-sol", modelPresets: PRESETS, modelRoles: { chat: { tier: "preset2" }, helm: { tier: "preset3" } } });
    const { preset1 } = PRESETS;
    const updated = store.updateSettings({ modelPresets: { preset1 } });
    expect(updated.modelRoles).toEqual({});
    expect(updated.model).toBe("gpt-6.1-sol");
  });

  it("says honestly that work on an older setting may fail when its tier's model is unavailable", () => {
    const settings = { modelPresets: PRESETS, modelRoles: { chat: { tier: "preset2" as const }, helm: { tier: "preset2" as const } } };
    const models = MODELS.filter((model) => model.id !== "gpt-6.1-sol");
    expect(resolveModelRole(settings, "chat", models)).toMatchObject({ source: "tier", model: "gpt-6.1-sol", warning: expect.stringMatching(/may fail/) });
    // Helm checks its model when it starts, so it falls back to Automatic instead.
    const helm = resolveModelRole(settings, "helm", models);
    expect(helm).toMatchObject({ source: "automatic", warning: expect.stringMatching(/gpt-6\.1-sol.*(?:unavailable|isn.t available|not available)/i) });
    expect(helm.warning).toMatch(/default chat model/i);
    expect(helm.warning).toMatch(/strongest.*router/i);
  });
});

describe("resolveModelRole", () => {
  const settings = { modelPresets: PRESETS, modelRoles: { helm: { tier: "preset3" as const }, helper: { tier: "preset1" as const }, handsFree: { tier: "preset1" as const }, subagents: { model: "old-model" } } };

  it("resolves a tier with an effort the model supports, small jobs at the lowest effort and hands-free at low", () => {
    expect(resolveModelRole(settings, "helm", MODELS)).toEqual({ role: "helm", source: "tier", tier: "preset3", model: "claude-opus-5.5", reasoningEffort: "high", contextTier: "long_context" });
    expect(resolveModelRole(settings, "helper", MODELS)).toMatchObject({ model: "gpt-6-luna", reasoningEffort: "none" });
    // The tier says max; hands-free has to answer in about a second.
    expect(resolveModelRole(settings, "handsFree", MODELS)).toMatchObject({ model: "gpt-6-luna", reasoningEffort: "low" });
  });

  it("falls back to Automatic, with a warning, when the model can't be used or the tier is empty", () => {
    const helper = resolveModelRole(settings, "subagents", MODELS);
    expect(helper).toMatchObject({ source: "automatic", warning: expect.stringMatching(/old-model.*(?:unavailable|isn.t available|not available)/i) });
    expect(helper.warning).toMatch(/built.in default/i);
    const helm = resolveModelRole({ modelRoles: { helm: { tier: "preset2" } } }, "helm", MODELS);
    expect(helm).toMatchObject({ source: "automatic", warning: expect.stringMatching(/Standard tier.*(?:no model|empty|unassigned)/i) });
    expect(helm.warning).toMatch(/default chat model/i);
    expect(resolveModelRole(settings, "background", MODELS)).toEqual({ role: "background", source: "automatic" });
  });

  it("runs a role nobody set on its default tier, and says what it uses while that tier is empty", () => {
    expect(resolveModelRole({ modelPresets: PRESETS }, "helm", MODELS)).toMatchObject({ source: "tier", tier: "preset3", isDefault: true, model: "claude-opus-5.5" });
    expect(resolveModelRole({ modelPresets: PRESETS }, "subagents", MODELS)).toMatchObject({ tier: "preset1", isDefault: true, model: "gpt-6-luna" });
    expect(resolveModelRole({}, "handsFree", MODELS)).toMatchObject({ source: "automatic", isDefault: true, warning: expect.stringMatching(/Fast tier.*(?:no model|empty|unassigned).*Small jobs/i) });
    // Reviewers and dedicated sub-agent roles stay on the chat's own model by default.
    expect(resolveModelRole({ modelPresets: PRESETS }, "reviewers", MODELS)).toEqual({ role: "reviewers", source: "automatic" });
    expect(resolveModelRole({ modelPresets: PRESETS }, "workers", MODELS)).toEqual({ role: "workers", source: "automatic" });
    expect(resolveModelRole({ modelPresets: PRESETS }, "coder", MODELS)).toEqual({ role: "coder", source: "automatic" });
    expect(resolveModelRole({ modelPresets: PRESETS }, "chat", MODELS)).toEqual({ role: "chat", source: "automatic" });
  });

  it("resolves family choices via bestModels, falls back when unavailable, and handles an unloaded catalog", () => {
    const familySettings = {
      modelPresets: PRESETS,
      bestModels: { claude: { model: "claude-opus-5.5", reasoningEffort: "max", contextTier: "long_context" as const } },
      modelRoles: {
        writer: { family: "Claude" },
        coder: { family: "gpt" },
        visual: { family: "gemini" },
        handsFree: { family: "gpt" },
        helper: { family: "gpt" },
      },
    };
    expect(resolveModelRole(familySettings, "writer", MODELS)).toEqual({
      role: "writer", source: "family", family: "claude", model: "claude-opus-5.5", reasoningEffort: "max", contextTier: "long_context",
    });
    expect(resolveModelRole(familySettings, "coder", MODELS)).toEqual({
      role: "coder", source: "family", family: "gpt", model: "gpt-6.1-sol", reasoningEffort: "high", contextTier: "default",
    });
    expect(resolveModelRole(familySettings, "handsFree", MODELS)).toMatchObject({
      source: "family", family: "gpt", model: "gpt-6.1-sol", reasoningEffort: "low",
    });
    expect(resolveModelRole(familySettings, "helper", MODELS)).toMatchObject({
      source: "family", family: "gpt", model: "gpt-6.1-sol", reasoningEffort: "low",
    });
    expect(resolveModelRole(familySettings, "visual", MODELS)).toEqual({
      role: "visual",
      source: "automatic",
      family: "gemini",
      warning: "No Gemini models are available right now, so this uses the chat's own model.",
    });
    // Without the catalog, a saved best model is returned unchecked; unsaved stays family-only.
    expect(resolveModelRole(familySettings, "writer")).toEqual({
      role: "writer", source: "family", family: "claude", model: "claude-opus-5.5", reasoningEffort: "max", contextTier: "long_context",
    });
    expect(resolveModelRole(familySettings, "coder")).toEqual({
      role: "coder", source: "family", family: "gpt",
    });
  });
});

describe("sub-agent plan", () => {
  const plan = (modelRoles: Record<string, unknown>, bestModels?: Record<string, unknown>) => {
    const settings = { modelPresets: PRESETS, modelRoles, ...(bestModels ? { bestModels } : {}) } as never;
    return buildSubagentPlan({
      helpers: resolveModelRole(settings, "subagents", MODELS),
      workers: resolveModelRole(settings, "workers", MODELS),
      coder: resolveModelRole(settings, "coder", MODELS),
      visual: resolveModelRole(settings, "visual", MODELS),
      writer: resolveModelRole(settings, "writer", MODELS),
      reviewers: resolveModelRole(settings, "reviewers", MODELS),
    }, MODELS);
  };

  it("maps all 6 sub-agent roles with preferred policy and contextTier, splitting workers from reviewers", () => {
    const automatic = plan({}).agents;
    expect(automatic.task).toEqual({ model: "gpt-6-luna", modelPolicy: "preferred", effortLevel: "max", contextTier: "default" });
    expect(automatic.research).toEqual(automatic.task);
    expect(automatic["fast-worker"]).toEqual(automatic.task);
    expect(automatic["general-purpose"]).toEqual({ model: "inherit", modelPolicy: "preferred" });
    expect(automatic.coder).toEqual({ model: "inherit", modelPolicy: "preferred" });
    expect(automatic.visual).toEqual({ model: "inherit", modelPolicy: "preferred" });
    expect(automatic.writer).toEqual({ model: "inherit", modelPolicy: "preferred" });
    expect(automatic["code-review"]).toEqual({ model: "inherit", modelPolicy: "preferred" });
    expect(automatic["security-review"]).toEqual({ model: "inherit", modelPolicy: "preferred" });
    const configured = plan({
      subagents: { tier: "preset2" },
      workers: { model: "gpt-6.1-sol", reasoningEffort: "xhigh", contextTier: "long_context" },
      coder: { family: "gpt" },
      visual: { model: "gpt-6-luna", reasoningEffort: "high", contextTier: "long_context" },
      writer: { family: "claude" },
      reviewers: { tier: "preset3" },
    }, { claude: { model: "claude-opus-5.5", reasoningEffort: "high", contextTier: "long_context" } }).agents;
    expect(configured.explore).toEqual({ model: "gpt-6.1-sol", modelPolicy: "preferred", effortLevel: "max", contextTier: "long_context" });
    expect(configured["fast-worker"]).toEqual(configured.explore);
    expect(configured["general-purpose"]).toEqual({ model: "gpt-6.1-sol", modelPolicy: "preferred", effortLevel: "xhigh", contextTier: "long_context" });
    expect(configured.coder).toEqual({ model: "gpt-6.1-sol", modelPolicy: "preferred", effortLevel: "high", contextTier: "default" });
    expect(configured.visual).toEqual({ model: "gpt-6-luna", modelPolicy: "preferred", effortLevel: "high", contextTier: "default" });
    expect(configured.writer).toEqual({ model: "claude-opus-5.5", modelPolicy: "preferred", effortLevel: "high", contextTier: "long_context" });
    expect(configured["security-review"]).toEqual({ model: "claude-opus-5.5", modelPolicy: "preferred", effortLevel: "high", contextTier: "long_context" });
    expect(configured["code-review"]).toEqual(configured["security-review"]);

    // Unavailable helper omits both built-in and custom helper entries instead of writing inherit.
    const unavailableHelpers = buildSubagentPlan(
      { helpers: { model: "old-model", reasoningEffort: "high" } },
      MODELS,
    ).agents;
    expect(unavailableHelpers).not.toHaveProperty("task");
    expect(unavailableHelpers).not.toHaveProperty("explore");
    expect(unavailableHelpers).not.toHaveProperty("fast-worker");
    expect(unavailableHelpers.coder).toEqual({ model: "inherit", modelPolicy: "preferred" });
  });

  it("uses saved family picks and checks the author's vendor even outside the shortlist", () => {
    const catalog = [
      { id: "opaque", vendor: "Experimental", billing: { tokenPrices: { outputPrice: 900 } } },
      { id: "gemini-3", vendor: "Google", billing: { tokenPrices: { outputPrice: 500 } } },
      { id: "gemini-2", vendor: "Google", supportedReasoningEfforts: ["low"],
        billing: { tokenPrices: { outputPrice: 300, longContext: { maxPromptTokens: 500000 } } } },
      { id: "alias-2", vendor: "GOOGLE" },
      { id: "alias-1", vendor: "GOOGLE" },
      { id: "grok-1", vendor: "xAI" },
      { id: "router", selectionMode: "dynamic" as const },
    ];
    const plan = buildSubagentPlan({ bestModels: {
      gemini: { model: "gemini-2", reasoningEffort: "low", contextTier: "long_context" },
    } }, catalog);
    const picks = [0, 1, 2].map((index) => drawReviewers(plan.reviews, ["opaque"], 1, (size) => {
      expect(size).toBe(3);
      return index;
    })[0]!);
    expect(picks.map((pick) => pick.model).sort()).toEqual(["alias-2", "gemini-2", "grok-1"]);
    expect(reviewTaskArgs(picks.find((pick) => pick.maker === "gemini")!)).toEqual({
      model: "gemini-2", reasoning_effort: "low", context_tier: "long_context",
    });
    const panel = (authors: string[]) => drawReviewers(plan.reviews, authors, 4, () => 0).map((pick) => pick.model);
    expect(panel(["opaque"])).toEqual(["gemini-2", "grok-1"]);
    expect(panel(["provider/alias-1"])).toEqual(["grok-1", "opaque"]);
    expect(panel(["gemini-3", "grok-1"])).toEqual(["opaque"]);
    for (const authors of [["auto"], ["router"], []]) expect(panel(authors)).toEqual([]);
  });

  it("never fills a review seat with the same maker, even without vendor data", () => {
    const { reviews } = buildSubagentPlan({}, MODELS.slice(0, 2));
    expect(eligibleReviewers(reviews, ["gpt-6-luna"])).toEqual([]);
    expect(eligibleReviewers(reviews, ["claude-opus-5.5"])).toMatchObject([{ model: "gpt-6.1-sol" }]);
  });

  it("runs Copilot Fusion sub-agents at its default level, because sub-agent settings carry no Auto tier", () => {
    const fusion = { id: "auto", selectionMode: "dynamic" as const, supportedReasoningEfforts: ["balance", "hydrafusion"] };
    const agents = buildSubagentPlan({ helpers: { model: "auto", reasoningEffort: "hydrafusion" } }, [...MODELS, fusion]).agents;
    expect(agents.task).toEqual({ model: "auto", modelPolicy: "preferred" });
  });
});


describe("describeModelCatalog", () => {
  it("lists every role once, so clients need no copy of the list", () => {
    const { roles } = describeModelCatalog(undefined);
    expect(roles.map((role) => role.id).sort()).toEqual([...MODEL_ROLES].sort());
  });

  it("says where New chats and Trigger workers keep their own model, and that they take no family", () => {
    const roles = new Map(describeModelCatalog(undefined).roles.map((role) => [role.id, role]));
    expect(roles.get("chat")).toMatchObject({ ownModelPath: [], accepts: ["tier", "model"] });
    expect(roles.get("background")).toMatchObject({ ownModelPath: ["deferWorker"], accepts: ["tier", "model"] });
    expect(roles.get("visual")).toMatchObject({ accepts: ["tier", "family", "model"], defaultLabel: "Same as chat" });
  });

  it("groups models by family without routers or disabled models", () => {
    const { families } = describeModelCatalog([
      { id: "gpt-6" }, { id: "o3" }, { id: "auto", selectionMode: "dynamic" }, { id: "claude-1", policy: { state: "disabled" } },
    ]);
    expect(families).toEqual([{ id: "gpt", label: "GPT", models: ["gpt-6", "o3"] }]);
  });
});
