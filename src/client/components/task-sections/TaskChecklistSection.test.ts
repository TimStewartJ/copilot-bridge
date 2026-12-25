import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import type { ChecklistItem } from "../../api";
import {
  createReactDomHarness,
  findAllByTag,
  getReactProps,
} from "../../test-react-harness";
import type { TaskChecklistSectionProps } from "./TaskChecklistSection";

type ChecklistHarness = Awaited<ReturnType<typeof createReactDomHarness>>;

function findButtonByText(root: any, text: string): any {
  const button = findAllByTag(root, "BUTTON").find((candidate) => (
    candidate.textContent?.includes(text)
  ));
  if (!button) throw new Error(`Button not found: ${text}`);
  return button;
}

function findInputByPlaceholder(root: any, placeholder: string): any {
  const input = findAllByTag(root, "INPUT").find((candidate) => (
    getReactProps(candidate)?.placeholder === placeholder
  ));
  if (!input) throw new Error(`Input not found: ${placeholder}`);
  return input;
}

function createChecklistItem(overrides: Partial<ChecklistItem> = {}): ChecklistItem {
  return {
    id: "item-1",
    taskId: "task-1",
    text: "Open item",
    done: false,
    order: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function createBaseProps(overrides: Partial<TaskChecklistSectionProps> = {}): TaskChecklistSectionProps {
  return {
    taskId: "task-1",
    checklistItems: [],
    newChecklistItemText: "",
    onNewChecklistItemTextChange: vi.fn(),
    onCreateChecklistItem: vi.fn(async () => {}),
    onChecklistItemUpdate: vi.fn(),
    onChecklistItemDelete: vi.fn(),
    ...overrides,
  };
}

async function withChecklistSection(
  props: TaskChecklistSectionProps,
  run: (harness: ChecklistHarness) => Promise<void> | void,
) {
  const harness = await createReactDomHarness();
  try {
    const { default: TaskChecklistSection } = await import("./TaskChecklistSection");
    await harness.render(createElement(TaskChecklistSection, props));
    await run(harness);
  } finally {
    await harness.cleanup();
  }
}

async function clickButton(harness: ChecklistHarness, text: string) {
  const button = findButtonByText(harness.dom.container, text);
  await harness.act(async () => {
    getReactProps(button)?.onClick?.({ currentTarget: button });
  });
}

describe("TaskChecklistSection panel expansion", () => {
  it("expands hidden open items first and reveals completed items only through their own control", async () => {
    const checklistItems = [
      createChecklistItem({ id: "open-1", text: "Open one", order: 0 }),
      createChecklistItem({ id: "open-2", text: "Open two", order: 1 }),
      createChecklistItem({ id: "open-3", text: "Open three", order: 2 }),
      createChecklistItem({ id: "open-4", text: "Open four", order: 3 }),
      createChecklistItem({ id: "done-1", text: "Done one", done: true, order: 4 }),
      createChecklistItem({ id: "done-2", text: "Done two", done: true, order: 5 }),
    ];

    await withChecklistSection(createBaseProps({
      checklistItems,
      variant: "panel",
    }), async (harness) => {
      expect(harness.dom.container.textContent).toContain("Open one");
      expect(harness.dom.container.textContent).toContain("Open two");
      expect(harness.dom.container.textContent).toContain("Open three");
      expect(harness.dom.container.textContent).not.toContain("Open four");
      expect(harness.dom.container.textContent).not.toContain("Done one");
      expect(harness.dom.container.textContent).toContain("View full checklist");
      expect(harness.dom.container.textContent).toContain("1 more open");
      expect(harness.dom.container.textContent).toContain("2 done");

      await clickButton(harness, "View full checklist");

      expect(harness.dom.container.textContent).toContain("Open four");
      expect(harness.dom.container.textContent).toContain("Show fewer open items");
      expect(harness.dom.container.textContent).not.toContain("Done one");
      expect(harness.dom.container.textContent).not.toContain("Done two");
      await clickButton(harness, "2 done");
      expect(harness.dom.container.textContent).toContain("Done one");
      expect(harness.dom.container.textContent).toContain("Done two");
    });
  });

  it("expands the open checklist after adding an item", async () => {
    const onCreateChecklistItem = vi.fn(async () => {});
    const checklistItems = [
      createChecklistItem({ id: "open-1", text: "Open one", order: 0 }),
      createChecklistItem({ id: "open-2", text: "Open two", order: 1 }),
      createChecklistItem({ id: "open-3", text: "Open three", order: 2 }),
      createChecklistItem({ id: "open-4", text: "Open four", order: 3 }),
    ];

    await withChecklistSection(createBaseProps({
      checklistItems,
      newChecklistItemText: "New item",
      onCreateChecklistItem,
      variant: "panel",
    }), async (harness) => {
      expect(harness.dom.container.textContent).not.toContain("Open four");

      const input = findInputByPlaceholder(harness.dom.container, "+ Add item…");
      await harness.act(async () => {
        await getReactProps(input)?.onKeyDown?.({ key: "Enter" });
      });

      expect(onCreateChecklistItem).toHaveBeenCalledWith("New item");
      expect(harness.dom.container.textContent).toContain("Open four");
      expect(harness.dom.container.textContent).toContain("Show fewer open items");
    });
  });

  it.each([
    ["Renew passport by 2031-05-07", ["Renew passport", "2031-05-07"]],
    // A deadline has no time, so a phrase with one stays in the text.
    ["Call the bank 2031-05-07 3pm", ["Call the bank 2031-05-07 3pm"]],
  ])("reads a deadline from %j", async (text, expected) => {
    const onCreateChecklistItem = vi.fn(async () => {});
    await withChecklistSection(createBaseProps({ newChecklistItemText: text, onCreateChecklistItem, variant: "panel" }), async (harness) => {
      const input = findInputByPlaceholder(harness.dom.container, "+ Add item…");
      await harness.act(async () => {
        await getReactProps(input)?.onKeyDown?.({ key: "Enter" });
      });
      expect(onCreateChecklistItem).toHaveBeenCalledWith(...expected);
    });
  });
});

describe("TaskChecklistSection panel composer", () => {
  it.each([
    ["gives back the typed text when the item could not be added", "", 1],
    ["leaves the next item alone when an earlier one could not be added", "Buy seeds", 0],
  ])("%s", async (_name, draftWhenItFails, restored) => {
    let fail!: (error: Error) => void;
    const onNewChecklistItemTextChange = vi.fn();
    const props = createBaseProps({
      newChecklistItemText: "Buy soil", onNewChecklistItemTextChange,
      onCreateChecklistItem: () => new Promise<void>((_resolve, reject) => { fail = reject; }),
    });
    await withChecklistSection(props, async (harness) => {
      const { default: TaskChecklistSection } = await import("./TaskChecklistSection");
      const input = findInputByPlaceholder(harness.dom.container, "+ Add item…");
      await harness.act(async () => { void getReactProps(input)?.onKeyDown?.({ key: "Enter" }); });
      await harness.render(createElement(TaskChecklistSection, { ...props, newChecklistItemText: draftWhenItFails }));
      await harness.act(async () => { fail(new Error("Server unreachable")); });
      expect(onNewChecklistItemTextChange.mock.calls.filter(([text]) => text === "Buy soil")).toHaveLength(restored);
    });
  });

  it("hides the add field when the panel asks, and reports when an empty field is dismissed", async () => {
    const onComposerDone = vi.fn();
    const done = createChecklistItem({ id: "done-1", done: true, text: "Finished" });
    await withChecklistSection(createBaseProps({ checklistItems: [done], showComposer: false, onComposerDone }), (harness) => {
      expect(findAllByTag(harness.dom.container, "INPUT")).toHaveLength(0);
      expect(harness.dom.container.textContent).toContain("1 done");
    });
    await withChecklistSection(createBaseProps({ checklistItems: [done], showComposer: true, onComposerDone }), async (harness) => {
      const input = findInputByPlaceholder(harness.dom.container, "+ Add item…");
      await harness.act(async () => { getReactProps(input)?.onBlur?.({}); });
      expect(onComposerDone).toHaveBeenCalledOnce();
    });
  });
});
