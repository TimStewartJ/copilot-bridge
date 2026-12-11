import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { TriggerView } from "../api";
import { createReactDomHarness, findAllByTag, getReactProps, waitUntilAct } from "../test-react-harness";
import { clickDialogButton, createDialogTestHarness, installDialogDom } from "../test-dialog-harness";
import McpStatusBar from "./McpStatusBar";

const apiMocks = vi.hoisted(() => ({
  fetchSessionTriggers: vi.fn(),
  fetchTriggerDelivery: vi.fn(),
  runTrigger: vi.fn(async (..._args: unknown[]) => ({})),
  updateTrigger: vi.fn(async (..._args: unknown[]) => ({})),
  cancelTrigger: vi.fn(async (..._args: unknown[]) => ({})),
  reactivateTrigger: vi.fn(async (..._args: unknown[]) => ({})),
  deleteTrigger: vi.fn(async (..._args: unknown[]) => undefined),
}));

vi.mock("../api", async (importOriginal) => ({ ...(await importOriginal<typeof import("../api")>()), ...apiMocks }));

const { default: TriggerSheet, TriggerHistoryButton } = await import("./TriggerSheet");

function trigger(overrides: Partial<TriggerView>): TriggerView {
  return {
    id: "trigger-1",
    prompt: "Watch build 123",
    then: "worker",
    sessionId: "session-1",
    when: { kind: "every", seconds: 300 },
    whenLabel: "every 5 min",
    status: "active",
    runNow: false,
    runCount: 3,
    fireCount: 1,
    attempts: 0,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-02T00:00:00.000Z",
    canRun: false,
    canPause: false,
    canResume: false,
    canCancel: false,
    canReactivate: false,
    ...overrides,
  };
}

describe("TriggerSheet", () => {
  it("can read deliveries after the last trigger is gone, on demand even without session metrics", async () => {
    apiMocks.fetchSessionTriggers.mockClear().mockResolvedValue({
      sessionId: "old-chat", triggers: [], recentRuns: [],
      recentDeliveries: [{ id: "delivery-1", triggerId: "gone", status: "cancelled", retirementReason: "archived",
        unconfirmed: false, updatedAt: "2026-09-01T22:00:00.000Z" }],
    });
    apiMocks.fetchTriggerDelivery.mockResolvedValue({ text: "<b>Complete</b>" });
    const harness = await createDialogTestHarness();
    try {
      await harness.render(createElement(McpStatusBar, {
        servers: [], statusState: "ready", detailAction: createElement(TriggerHistoryButton, { sessionId: "old-chat" }),
      }));
      await clickDialogButton(harness, "Session details");
      expect(apiMocks.fetchSessionTriggers).not.toHaveBeenCalled();
      await clickDialogButton(harness, "Trigger history");
      const root = harness.dom.container;
      await waitUntilAct(harness.act, () => !!root.textContent?.includes("No active triggers."));
      expect(apiMocks.fetchSessionTriggers).toHaveBeenCalledWith("old-chat", expect.anything());
      const deliveries = findAllByTag(root, "BUTTON").find((b) => b.textContent.startsWith("Deliveries"));
      await harness.act(() => getReactProps(deliveries)!.onClick());
      expect(root.textContent).toContain("Removed trigger");
      expect(apiMocks.fetchTriggerDelivery).not.toHaveBeenCalled();
      const result = findAllByTag(root, "BUTTON").find((b) => b.textContent.includes("Not delivered: chat archived"));
      await harness.act(() => getReactProps(result)!.onClick());
      await waitUntilAct(harness.act, () => !!root.textContent?.includes("<b>Complete</b>"));
      expect(apiMocks.fetchTriggerDelivery).toHaveBeenCalledWith("old-chat", "delivery-1", expect.anything());
    } finally {
      await harness.cleanup();
    }
  });

  it("opens each trigger in place and sends its actions to their endpoints", async () => {
    apiMocks.fetchSessionTriggers.mockResolvedValue({
      sessionId: "session-1",
      triggers: [
        trigger({
          id: "watch",
          name: "Build monitor",
          canRun: true,
          canPause: true,
          canCancel: true,
          check: { command: ["/usr/local/bin/gh", "run", "view", "123"], timeoutSeconds: 60, fireOn: "change" },
          lastCheck: { outcome: "changed", at: "2026-09-01T23:00:00.000Z", exitCode: 1, actionPending: true },
          checkpoint: { buildId: 123 },
        }),
        trigger({ id: "undelivered", name: "Nightly report", canCancel: true, canReactivate: true, failedDelivery: true }),
        trigger({ id: "done", prompt: "Report the release\nwith details", status: "completed", canReactivate: true }),
        trigger({ id: "foreign", sessionId: "session-2", name: "Other chat", canPause: true }),
        trigger({ id: "schedule", then: "new_chat", taskId: "task-1", name: "Task schedule", canCancel: true }),
      ],
      recentRuns: [],
      recentDeliveries: [{ id: "delivery-1", triggerId: "undelivered", status: "failed", createdAt: "2026-09-01T22:00:00.000Z", updatedAt: "2026-09-01T22:00:00.000Z", error: "Chat is gone" }],
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const harness = await createReactDomHarness({ installDom: installDialogDom });
    try {
      await harness.render(createElement(QueryClientProvider, { client: queryClient },
        createElement(TriggerSheet, { session: { sessionId: "session-1", summary: "Build chat" }, onClose: vi.fn() })));
      const text = () => harness.dom.container.textContent ?? "";
      await waitUntilAct(harness.act, () => text().includes("Build monitor"), { label: "triggers loaded" });
      expect(apiMocks.fetchSessionTriggers).toHaveBeenCalledWith("session-1", expect.anything());

      const buttons = () => findAllByTag(harness.dom.container, "BUTTON");
      const click = async (match: (button: ReturnType<typeof buttons>[number]) => boolean, label: string) => {
        const button = buttons().find(match);
        expect(button, label).toBeDefined();
        await harness.act(async () => { await getReactProps(button)?.onClick?.(); });
      };
      const byText = (label: string) => click((button) => button.textContent === label, label);
      const row = (name: string) => click((button) => (button.textContent ?? "").startsWith(name) && getReactProps(button)?.["aria-expanded"] !== undefined, name);

      // Rows say when it runs and how often its check fired; the stopped one is folded away.
      expect(text()).not.toContain("Other chat");
      expect(text()).not.toContain("Task schedule");
      expect(text()).toContain("Every 5 min");
      expect(text()).toContain("fired 1 of 3");
      expect(text()).not.toContain("Report the release");
      expect(text()).toContain("1 failed");

      await row("Build monitor");
      expect(text()).toContain("Checks for a change");
      expect(text()).toContain("gh run view 123");
      await byText("Run now");
      await byText("Pause");
      await byText("More");
      await byText("Cancel trigger");
      expect(apiMocks.runTrigger).toHaveBeenCalledWith("watch");
      expect(apiMocks.updateTrigger).toHaveBeenCalledWith("watch", { active: false });
      expect(apiMocks.cancelTrigger).toHaveBeenCalledWith("watch");

      // A live trigger whose result failed to arrive offers a resend, not a restart.
      await row("Nightly report");
      expect(text()).toContain("Its last result did not reach the chat");
      expect(buttons().some((button) => button.textContent === "Restart")).toBe(false);
      await byText("Send result again");
      expect(apiMocks.reactivateTrigger).toHaveBeenCalledWith("undelivered");

      // A finished trigger offers a restart, not a resend.
      await click((button) => (button.textContent ?? "").startsWith("Stopped"), "Stopped");
      await row("Report the release");
      expect(buttons().some((button) => button.textContent === "Send result again")).toBe(false);
      await byText("Restart");
      expect(apiMocks.reactivateTrigger).toHaveBeenLastCalledWith("done");
    } finally {
      await harness.cleanup();
      queryClient.clear();
    }
  });
});
