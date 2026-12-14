import { describe, expect, it } from "vitest";
import { chooseBriefModel } from "../helm-model.js";

const priced = (outputPrice: number) => ({ tokenPrices: { inputPrice: 1, outputPrice, cachePrice: 0, batchSize: 1_000_000 } });
const MODELS = [
  { id: "auto", supportedReasoningEfforts: [] },
  { id: "gpt-6-luna", billing: priced(50), supportedReasoningEfforts: ["none", "low", "high", "max"] },
  { id: "gpt-6.1-sol", billing: priced(1000), supportedReasoningEfforts: ["low", "high", "xhigh"] },
  { id: "claude-opus-5.5", billing: priced(1800), supportedReasoningEfforts: ["low", "high", "max"] },
  { id: "gpt-6-astra", billing: priced(5000), supportedReasoningEfforts: ["low", "high"] },
  { id: "old-model", billing: priced(100), supportedReasoningEfforts: ["low"], policy: { state: "disabled" } },
] as any;
const PRESETS = {
  preset1: { model: "gpt-6-luna", reasoningEffort: "max" },
  preset3: { model: "claude-opus-5.5", reasoningEffort: "high", contextTier: "long_context" as const },
};

describe("chooseBriefModel", () => {
  it("keeps brief options separate even when New chats uses the same model", () => {
    const model = "gpt-6.1-sol";
    const chat = { model, reasoningEffort: "low", contextTier: "long_context" as const };
    expect(chooseBriefModel({ ...chat, modelRoles: { helm: { model } } }, MODELS))
      .toEqual({ model, reasoningEffort: "high", contextTier: "default" });
    expect(chooseBriefModel({ ...chat, modelRoles: { helm: { model, reasoningEffort: "max" } } }, MODELS))
      .toEqual({ model, reasoningEffort: "xhigh", contextTier: "default" });
  });

  it("is Automatic when the role's model can't be used: the default model at its effort, unless that is a router", () => {
    const gone = { model: "gpt-6-luna", reasoningEffort: "max", modelPresets: { preset3: { model: "old-model" } }, modelRoles: { helm: { tier: "preset3" as const } } };
    expect(chooseBriefModel(gone, MODELS)).toEqual({ model: "gpt-6-luna", reasoningEffort: "max" });
    // Automatic takes the most capable ordinary model, never a premium one.
    expect(chooseBriefModel({ model: "auto" }, MODELS)).toEqual({ model: "claude-opus-5.5", reasoningEffort: "high" });
  });

  it("keeps the brief tier's model, effort and context even while the catalog is loading", () => {
    const settings = { model: "gpt-6-luna", modelPresets: PRESETS, modelRoles: { helm: { tier: "preset3" as const } } };
    expect(chooseBriefModel(settings, [])).toEqual(PRESETS.preset3);
    expect(chooseBriefModel({ reasoningEffort: "low", modelRoles: { helm: { model: "gpt-6.1-sol" } } }, []))
      .toEqual({ model: "gpt-6.1-sol", reasoningEffort: "high", contextTier: "default" });
    expect(chooseBriefModel({}, [])).toEqual({});
  });
});
