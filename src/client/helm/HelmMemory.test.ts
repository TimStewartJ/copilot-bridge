import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import type { HelmMemoryEntry } from "../../shared/helm-thinker";
import { createReactDomHarness, findAllByTag, getReactProps } from "../test-react-harness";
import { ToastProvider } from "../useToast";

const entry: HelmMemoryEntry = {
  id: "m1", kind: "priority", key: null, text: "Finish the garden plan", source: null, author: "user", status: "active",
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", confirmedAt: "2026-01-01T00:00:00.000Z",
  uses: 0, fromSources: [],
};
const updateHelmMemory = vi.hoisted(() => vi.fn<() => Promise<void>>());

vi.mock("./thinker-api", async (importOriginal) => ({
  ...await importOriginal<typeof import("./thinker-api")>(),
  updateHelmMemory,
  useHelmBrief: () => ({}),
  useHelmRuns: () => ({ data: { runs: [] } }),
  useHelmMemory: () => ({ data: { entries: [entry], sourceNames: {} } }),
  useInvalidateHelm: () => async () => {},
}));

it("keeps the editor open with the corrected text when the save fails", async () => {
  const harness = await createReactDomHarness();
  const { default: HelmMemory } = await import("./HelmMemory");
  await harness.render(createElement(MemoryRouter, null, createElement(ToastProvider, null, createElement(HelmMemory))));
  const press = (label: string) => harness.act(async () => {
    const button = findAllByTag(harness.dom.container, "BUTTON").find((candidate) => candidate.textContent === label);
    getReactProps(button)!.onClick({ preventDefault() {}, stopPropagation() {} });
  });
  const editor = () => findAllByTag(harness.dom.container, "TEXTAREA")[0];

  await press("Correct");
  await harness.act(async () => { getReactProps(editor())!.onChange({ target: { value: "Finish the garden plan by May" } }); });
  updateHelmMemory.mockRejectedValueOnce(new Error("Server unreachable"));
  await press("Save");
  expect(getReactProps(editor())?.value).toBe("Finish the garden plan by May");
  expect(harness.dom.container.textContent).toContain("Server unreachable");

  updateHelmMemory.mockResolvedValueOnce();
  await press("Save");
  expect(editor()).toBeUndefined();
});
