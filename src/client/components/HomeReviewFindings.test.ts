import { createElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDialogTestHarness, type DialogTestHarness } from "../test-dialog-harness";
import { advanceTimersByTimeAct, findAllByTag, getReactProps, waitTick } from "../test-react-harness";

const api = vi.hoisted(() => ({ fetchReviewFindings: vi.fn(), acknowledgeReviewFinding: vi.fn() }));
vi.mock("../api", () => ({ ...api, API_BASE: "" }));
import HomeReviewFindings from "./HomeReviewFindings";
import { useReviewFindingsQuery } from "../hooks/queries/useReviewFindings";

let harness: DialogTestHarness;
beforeEach(async () => { vi.resetAllMocks(); vi.useFakeTimers(); harness = await createDialogTestHarness(); });
afterEach(async () => { await harness.cleanup(); vi.useRealTimers(); });

it("opens the reviewed chat without clearing its finding and keeps it when acknowledgment fails", async () => {
  const finding = { sessionId: "chat-a", taskId: "task-a", taskTitle: "Release", title: "Audit", reportId: "r", evidenceIndex: 1,
    createdAt: "2026-09-22T09:00:00Z", kind: "reviewed", result: "fail", ref: "history 17", claim: "Check omitted", reviewDecision: "Retry?" };
  api.fetchReviewFindings.mockResolvedValue({ findings: [finding] });
  const selectSession = vi.fn();
  const Findings = () => createElement(HomeReviewFindings, { query: useReviewFindingsQuery(), onSelectSession: selectSession });
  await harness.render(createElement(MemoryRouter, null, createElement(Findings)));
  await advanceTimersByTimeAct(harness.act, 1);
  const text = () => harness.dom.container.textContent ?? "";
  async function click(label: string) {
    const button = findAllByTag(harness.dom.container, "BUTTON").find(node => node.textContent?.trim() === label);
    expect(button, label).toBeDefined();
    await harness.act(async () => { await getReactProps(button!)!.onClick({ preventDefault() {}, stopPropagation() {} }); await waitTick(); });
    await advanceTimersByTimeAct(harness.act, 1);
  }
  expect(text()).toContain("history 17");
  await click("Inspect run");
  expect(selectSession).toHaveBeenCalledWith("chat-a", "task-a");
  expect(api.acknowledgeReviewFinding).not.toHaveBeenCalled();
  api.acknowledgeReviewFinding.mockRejectedValueOnce(new Error("Offline"));
  await click("Mark handled");
  expect(text()).toContain("Offline");
  expect(text()).toContain("Retry?");
  api.fetchReviewFindings.mockResolvedValue({ findings: [] });
  api.acknowledgeReviewFinding.mockResolvedValue(undefined);
  await click("Mark handled");
  expect(api.acknowledgeReviewFinding.mock.calls.at(-1)?.[0]).toEqual(finding);
  expect(text()).not.toContain("Retry?");
});
