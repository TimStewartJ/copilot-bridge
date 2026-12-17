import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import type { SessionResetJobSummary } from "../api";
import { createReactDomHarness, findAllByTag, getReactProps, waitTick } from "../test-react-harness";
import { HandoffSummaryCard, SessionResetBanner } from "./SessionResetBanner";

function makeJob(overrides: Partial<SessionResetJobSummary> = {}): SessionResetJobSummary {
  return {
    id: "reset-1",
    sourceSessionId: "sess-1",
    mode: "compact",
    carryForward: false,
    status: "running",
    createdAt: "2026-10-15T12:00:00.000Z",
    updatedAt: "2026-10-15T12:00:05.000Z",
    startedAt: "2026-10-15T12:00:00.000Z",
    ...overrides,
  };
}

describe("SessionResetBanner and HandoffSummaryCard", () => {
  it("renders active, moved-to-new-chat, and failed states with working actions", async () => {
    const harness = await createReactDomHarness();
    const onOpenNewChat = vi.fn();
    const onRetry = vi.fn();
    const onDismiss = vi.fn();

    try {
      await harness.render(createElement(SessionResetBanner, {
        job: makeJob({ mode: "fresh", carryForward: true, status: "running" }),
        onOpenNewChat,
        onRetry,
        onDismiss,
      }));
      expect(harness.dom.container.textContent).toContain("Summarizing for new chat");
      expect(harness.dom.container.textContent).toContain("switch chats anytime");

      await harness.render(createElement(SessionResetBanner, {
        job: makeJob({
          mode: "fresh",
          status: "succeeded",
          sessionId: "sess-2",
          taskId: "task-1",
          triggersRemainOnPrevious: true,
        }),
        onOpenNewChat,
        onRetry,
        onDismiss,
      }));
      expect(harness.dom.container.textContent).toContain("Moved to a new chat");
      expect(harness.dom.container.textContent).toContain("Triggers stayed on this chat.");
      const openBtn = findAllByTag(harness.dom.container, "BUTTON").find((b) => b.textContent?.includes("Open new chat"));
      expect(openBtn).toBeDefined();
      await harness.act(async () => {
        getReactProps(openBtn)!.onClick();
        await waitTick();
      });
      expect(onOpenNewChat).toHaveBeenCalledWith("sess-2", "task-1");

      const failedJob = makeJob({ mode: "compact", status: "failed", error: "RPC timed out" });
      await harness.render(createElement(SessionResetBanner, {
        job: failedJob,
        onOpenNewChat,
        onRetry,
        onDismiss,
      }));
      expect(harness.dom.container.textContent).toContain("Compaction failed");
      expect(harness.dom.container.textContent).toContain("RPC timed out");
      const retryBtn = findAllByTag(harness.dom.container, "BUTTON").find((b) => b.textContent?.includes("Retry"));
      await harness.act(async () => {
        getReactProps(retryBtn)!.onClick();
        await waitTick();
      });
      expect(onRetry).toHaveBeenCalledWith(failedJob);
    } finally {
      await harness.cleanup();
    }
  });

  it("renders a collapsible handoff summary card for fresh successor chats", async () => {
    const harness = await createReactDomHarness();
    try {
      await harness.render(createElement(HandoffSummaryCard, {
        summary: "- Kept API contract\n- Next: deploy preview",
      }));
      expect(harness.dom.container.textContent).toContain("Summary from previous chat");
      expect(harness.dom.container.textContent).toContain("View summary");
      expect(harness.dom.container.textContent).toContain("Kept API contract");
    } finally {
      await harness.cleanup();
    }
  });
});
