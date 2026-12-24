import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { createReactDomHarness, findAllByTag, type ReactDomHarness } from "../../test-react-harness";
import TokenBreakdown from "./TokenBreakdown";

describe("TokenBreakdown", () => {
  let harness: ReactDomHarness | null = null;
  afterEach(async () => { await harness?.cleanup(); harness = null; });

  it("does not invent counters the SDK did not report", async () => {
    harness = await createReactDomHarness();
    await harness.render(createElement(TokenBreakdown, { totals: { outputTokens: 20, reasoningTokens: 0 } }));
    const labels = findAllByTag(harness.dom.container, "DT").map((element) => element.textContent);
    expect(labels).toEqual(["Output", "Reasoning"]);
    expect(harness.dom.container.textContent).toContain("0");
    expect(harness.dom.container.textContent).not.toContain("Input");
  });
});
