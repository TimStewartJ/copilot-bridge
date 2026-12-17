import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppSettings } from "../../api";
import { createReactDomHarness, findAllByTag, getReactProps } from "../../test-react-harness";
import { installSelectAwareDomShim } from "../../test-dom-shim";

const mocks = vi.hoisted(() => ({
  useModelsQuery: vi.fn(),
  invalidateQueries: vi.fn(),
  abTestReport: undefined as unknown,
}));

vi.mock("../../hooks/queries/useModels", () => ({ useModelsQuery: () => mocks.useModelsQuery() }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: (options: { queryKey: readonly unknown[] }) => ({
    data: options.queryKey[0] === "model-ab-test" ? mocks.abTestReport : undefined,
    error: null,
  }),
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries, setQueryData: vi.fn() }),
  useMutation: () => ({ mutate: vi.fn(), isPending: false, error: null }),
}));
vi.mock("../../hooks/queries/useSettings", () => ({ settingsWriter: { whenIdle: async () => {} } }));
vi.mock("../../hooks/queries/useModelClientInfo", () => ({ useModelClientInfoQuery: () => ({ data: undefined }) }));
vi.mock("../../queryClient", () => ({
  queryKeys: {
    models: ["models"],
    modelClientInfo: ["models", "client"],
    modelAbTest: (startedAt: string | null, judges: string) => ["model-ab-test", startedAt, judges],
  },
}));

const { ModelsSection } = await import("./ModelsSection");

const MODELS = [
  { id: "gpt-6-luna", name: "GPT-6 Luna", supportedReasoningEfforts: ["low", "high", "max"] },
  { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", supportedReasoningEfforts: ["low", "high", "xhigh"] },
  { id: "claude-opus-5.5", name: "Claude Opus 5.5", supportedReasoningEfforts: ["low", "high"] },
];

const DRAFT: AppSettings = {
  model: "gpt-6.1-sol",
  lastModelPreset: "preset1",
  modelPresets: {
    preset1: { model: "gpt-6-luna", reasoningEffort: "max" },
    preset2: { model: "gpt-6.1-sol", reasoningEffort: "high" },
    preset3: { model: "claude-opus-5.5", reasoningEffort: "high" },
  },
} as AppSettings;

function button(root: any, label: string): any {
  const found = findAllByTag(root, "button").find((element) => {
    const props = getReactProps(element);
    return props?.["aria-label"] === label || element.textContent === label;
  });
  if (!found) throw new Error(`No button ${label}`);
  return found;
}

function group(root: any, label: string): any {
  const found = findAllByTag(root, "div").find((element) => getReactProps(element)?.["aria-label"] === label);
  if (!found) throw new Error(`No group ${label}`);
  return found;
}

let harness: Awaited<ReturnType<typeof createReactDomHarness>> | undefined;
afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

function select(root: any, id: string): any {
  const found = findAllByTag(root, "select").find((element) => getReactProps(element)?.id === id);
  if (!found) throw new Error(`No select ${id}`);
  return found;
}

describe("ModelsSection", () => {
  it("shows each tier's setup on its tile and edits the picked one with button rows", async () => {
    mocks.useModelsQuery.mockReturnValue({ data: MODELS });
    const setDraft = vi.fn();
    harness = await createReactDomHarness({ installDom: installSelectAwareDomShim });
    await harness.render(createElement(ModelsSection, { draft: DRAFT, setDraft }));

    // The tier picked last in the composer opens for editing; each tile says what it is set to.
    const fast = button(harness.dom.container, "Fast: GPT-6 Luna");
    expect(getReactProps(fast)?.["aria-pressed"]).toBe(true);
    expect(fast.textContent).toContain("Max");
    expect(getReactProps(select(harness.dom.container, "tier-preset1-model"))!.value).toBe("gpt-6-luna");

    await harness.act(() => getReactProps(button(harness!.dom.container, "Deep: Claude Opus 5.5"))!.onClick());
    const effort = group(harness.dom.container, "Deep tier effort");
    expect(findAllByTag(effort, "button").map((element) => element.textContent)).toEqual(["Low", "High"]);
    await harness.act(() => getReactProps(button(effort, "Low"))!.onClick());
    expect(setDraft).toHaveBeenLastCalledWith(expect.objectContaining({
      modelPresets: expect.objectContaining({ preset3: { model: "claude-opus-5.5", reasoningEffort: "low" } }),
    }));

    // A new model keeps the effort only if offered: Luna has Deep's high, Opus lacks Fast's max.
    await harness.act(() => getReactProps(select(harness!.dom.container, "tier-preset3-model"))!.onChange({ target: { value: "gpt-6-luna" } }));
    expect(setDraft.mock.lastCall?.[0].modelPresets.preset3).toEqual({ model: "gpt-6-luna", reasoningEffort: "high" });
  });

  it("edits New chats and the Helm brief independently", async () => {
    mocks.useModelsQuery.mockReturnValue({ data: MODELS });
    const setDraft = vi.fn();
    harness = await createReactDomHarness({ installDom: installSelectAwareDomShim });
    const brief = { model: "gpt-6-luna", reasoningEffort: "high" };
    await harness.render(createElement(ModelsSection, {
      draft: { ...DRAFT, modelRoles: { helm: brief } },
      setDraft,
    }));
    expect(getReactProps(select(harness.dom.container, "role-chat-model"))!.value).toBe("gpt-6.1-sol");
    expect(getReactProps(select(harness.dom.container, "role-helm-model"))!.value).toBe("gpt-6-luna");
    await harness.act(() => getReactProps(select(harness!.dom.container, "role-chat-model"))!.onChange({ target: { value: "claude-opus-5.5" } }));
    const changed = setDraft.mock.lastCall?.[0];
    expect(changed).toMatchObject({ model: "claude-opus-5.5", modelRoles: { helm: brief } });
    await harness.render(createElement(ModelsSection, { draft: changed, setDraft }));
    await harness.act(() => getReactProps(button(group(harness!.dom.container, "Helm brief effort"), "Max"))!.onClick());
    expect(setDraft.mock.lastCall?.[0]).toMatchObject({
      model: "claude-opus-5.5", modelRoles: { helm: { ...brief, reasoningEffort: "max" } },
    });
  });

  it("puts a role on a tier with one tap", async () => {
    mocks.useModelsQuery.mockReturnValue({ data: MODELS });
    const setDraft = vi.fn();
    harness = await createReactDomHarness({ installDom: installSelectAwareDomShim });
    await harness.render(createElement(ModelsSection, { draft: DRAFT, setDraft }));

    const helm = group(harness.dom.container, "Helm brief runs on");
    expect(findAllByTag(helm, "button").map((element) => element.textContent)).toEqual(["Fast", "Standard", "Deep", "Family", "Custom"]);
    const deep = getReactProps(button(helm, "Deep"))!;
    expect(deep["aria-pressed"] ?? deep["aria-checked"]).toBe(true);
    await harness.act(() => getReactProps(button(helm, "Standard"))!.onClick());
    expect(setDraft).toHaveBeenLastCalledWith(expect.objectContaining({ modelRoles: { helm: { tier: "preset2" } } }));

    const reviewers = group(harness.dom.container, "Reviewers runs on");
    expect(findAllByTag(reviewers, "button").map((element) => element.textContent)).toEqual(["Fast", "Standard", "Deep", "Family", "Chat", "Custom"]);

    // Use recommended leaves Chat-default sub-agents unset while putting Helpers on Fast.
    await harness.act(() => getReactProps(button(harness!.dom.container, "Use recommended"))!.onClick());
    const recommended = setDraft.mock.lastCall?.[0].modelRoles;
    expect(recommended).toMatchObject({ chat: { tier: "preset2" }, helm: { tier: "preset3" }, subagents: { tier: "preset1" } });
    for (const role of ["workers", "coder", "visualReview", "writer", "reviewers"]) {
      expect(recommended).not.toHaveProperty(role);
    }
  });

  it("renders all six sub-agent roles under Sub-agents and resolves family choices from bestModels", async () => {
    const priced = (id: string, name: string, outputPrice: number) => ({
      id, name, supportedReasoningEfforts: ["low", "high"], billing: { tokenPrices: { outputPrice } },
    });
    mocks.useModelsQuery.mockReturnValue({
      data: [
        priced("gpt-6-luna", "GPT-6 Luna", 50),
        priced("gpt-6.1-sol", "GPT-6.1 Sol", 1000),
        priced("claude-opus-5.5", "Claude Opus 5.5", 2000),
      ],
    });
    const setDraft = vi.fn();
    harness = await createReactDomHarness({ installDom: installSelectAwareDomShim });
    const draftWithBest: AppSettings = {
      ...DRAFT,
      bestModels: { gpt: { model: "gpt-6-luna", reasoningEffort: "low" } },
    };
    await harness.render(createElement(ModelsSection, { draft: draftWithBest, setDraft }));

    const subagentsSection = findAllByTag(harness.dom.container, "section")
      .find((element) => getReactProps(element)?.["aria-labelledby"] === "role-group-Sub-agents");
    expect(subagentsSection).toBeDefined();
    for (const label of ["Helpers", "General workers", "Coding", "Visual review", "Writing", "Reviewers"]) {
      expect(group(subagentsSection, `${label} runs on`)).toBeDefined();
    }
    expect(getReactProps(button(group(subagentsSection, "Helpers runs on"), "Fast"))?.["aria-pressed"]).toBe(true);
    expect(getReactProps(button(group(subagentsSection, "General workers runs on"), "Chat"))?.["aria-pressed"]).toBe(true);
    expect(getReactProps(button(group(subagentsSection, "Reviewers runs on"), "Chat"))?.["aria-pressed"]).toBe(true);

    // Picking Family on Coding selects the strongest family and shows its resolved best model.
    await harness.act(() => getReactProps(button(group(subagentsSection, "Coding runs on"), "Family"))!.onClick());
    const onClaude = setDraft.mock.lastCall?.[0];
    expect(onClaude.modelRoles).toEqual({ coder: { family: "claude" } });
    await harness.render(createElement(ModelsSection, { draft: onClaude, setDraft }));
    const familyRow = group(harness.dom.container, "Coding family");
    expect(findAllByTag(familyRow, "button").map((element) => element.textContent)).toEqual(["Claude", "GPT"]);
    expect(harness.dom.container.textContent).toContain("Runs on Claude Opus 5.5 · High · Claude family");

    // Switching to GPT follows the user's bestModels override for the GPT family.
    await harness.act(() => getReactProps(button(familyRow, "GPT"))!.onClick());
    const onGpt = setDraft.mock.lastCall?.[0];
    expect(onGpt.modelRoles).toEqual({ coder: { family: "gpt" } });
    await harness.render(createElement(ModelsSection, { draft: onGpt, setDraft }));
    expect(harness.dom.container.textContent).toContain("Runs on GPT-6 Luna · Low · GPT family");
  });

  it("lists each family's priciest model, and edits or resets one family's choice", async () => {
    const priced = (id: string, name: string, outputPrice: number) => ({ id, name, supportedReasoningEfforts: ["low", "high"], billing: { tokenPrices: { outputPrice } } });
    mocks.useModelsQuery.mockReturnValue({ data: [priced("gpt-6-luna", "GPT-6 Luna", 50), priced("gpt-6.1-sol", "GPT-6.1 Sol", 1000), priced("claude-opus-5.5", "Claude Opus 5.5", 2000)] });
    const setDraft = vi.fn();
    harness = await createReactDomHarness({ installDom: installSelectAwareDomShim });
    await harness.render(createElement(ModelsSection, { draft: DRAFT, setDraft }));
    const text = harness.dom.container.textContent;
    expect(text).toContain("Claude Opus 5.5 · High · default");
    expect(text).toContain("GPT-6.1 Sol · High · default");

    await harness.act(() => getReactProps(button(harness!.dom.container, "Edit"))!.onClick());
    await harness.act(() => getReactProps(button(group(harness!.dom.container, "Claude best model effort"), "Low"))!.onClick());
    expect(setDraft.mock.lastCall?.[0].bestModels).toEqual({ claude: { model: "claude-opus-5.5", reasoningEffort: "low" } });

    await harness.render(createElement(ModelsSection, { draft: { ...DRAFT, bestModels: { gpt: { model: "gpt-6-luna" } } } as AppSettings, setDraft }));
    expect(harness.dom.container.textContent).toContain("GPT-6 Luna");
    await harness.act(() => getReactProps(button(harness!.dom.container, "Reset"))!.onClick());
    expect(setDraft.mock.lastCall?.[0].bestModels).toEqual({});
  });

  it("compares a tier with any model, and shows each arm's wins and cost per reply", async () => {
    mocks.useModelsQuery.mockReturnValue({ data: MODELS });
    const setDraft = vi.fn();
    harness = await createReactDomHarness({ installDom: installSelectAwareDomShim });
    await harness.render(createElement(ModelsSection, { draft: DRAFT, setDraft }));

    const toggle = findAllByTag(harness.dom.container, "input").find((element) => getReactProps(element)?.id === "model-ab-test");
    await harness.act(() => getReactProps(toggle)!.onChange({ target: { checked: true } }));
    expect(setDraft).toHaveBeenLastCalledWith(expect.objectContaining({ modelAbTest: { enabled: true, a: { tier: "preset2" }, b: { tier: "preset3" } } }));
    // Custom starts from the tier the arm was on, so trying a new model is one change away.
    await harness.act(() => getReactProps(button(group(harness!.dom.container, "Arm B"), "Custom"))!.onClick());
    expect(setDraft.mock.lastCall?.[0].modelAbTest).toEqual({
      enabled: false, a: { tier: "preset2" }, b: { model: "claude-opus-5.5", reasoningEffort: "high" },
    });

    const startedAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
    mocks.abTestReport = {
      startedAt,
      pairs: 4,
      pending: 0,
      unusable: 1,
      arms: [
        { arm: "a", choice: { tier: "preset2" }, setup: { model: "gpt-6.1-sol", reasoningEffort: "high" }, decided: 3, wins: 2, ties: 0, splits: 0, userWins: 1, medianDurationMs: 42_000, medianAiCredits: 50 },
        { arm: "b", choice: { model: "gpt-6-luna" }, decided: 3, wins: 0, ties: 0, splits: 1, userWins: 0 },
      ],
      recent: [],
      judges: [{ model: "claude-opus-5.5", pinned: false, otherFamily: true }],
      agreement: [{ model: "claude-opus-5.5", votes: 2, agreed: 1 }],
    };
    await harness.render(createElement(ModelsSection, {
      draft: { ...DRAFT, modelAbTest: { enabled: true, a: { tier: "preset2" }, b: { model: "gpt-6-luna" }, startedAt } } as AppSettings,
      setDraft,
    }));
    const text = harness.dom.container.textContent;
    expect(text).toContain("Started 2h ago");
    expect(text).toContain("B · GPT-6 Luna");
    expect(text).toContain("Won 2 of 3");
    expect(text).toContain("1 by your vote");
    expect(text).toContain("1 not compared");
    expect(text).toContain("1 split");
    expect(text).toContain("Claude Opus 5.5 agreed with you 1 of 2");
    // A running test keeps its arms until it is turned off.
    expect(getReactProps(button(group(harness.dom.container, "Arm A"), "Fast"))!.disabled).toBe(true);
    // Judges show who decides now and can be pinned while the test runs.
    expect(text).toContain("Claude Opus 5.5");
    await harness.act(() => getReactProps(button(group(harness!.dom.container, "Judges"), "Custom"))!.onClick());
    const judgeSelect = findAllByTag(harness.dom.container, "select").find((element) => getReactProps(element)?.id === "model-ab-test-judge-0");
    await harness.act(() => getReactProps(judgeSelect)!.onChange({ target: { value: "gpt-6-luna" } }));
    expect(setDraft.mock.lastCall?.[0].modelAbTest).toMatchObject({ enabled: true, judges: ["gpt-6-luna"] });
    mocks.abTestReport = undefined;
  });
});
