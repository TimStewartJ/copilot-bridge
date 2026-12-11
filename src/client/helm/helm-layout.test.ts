import { describe, expect, it } from "vitest";
import type { HelmConversation } from "./helm-api";
import { helmColors, isHelmBriefVisible, splitHelmGrid } from "./helm-layout";

function helm(id: string, overrides: Partial<HelmConversation> = {}): HelmConversation {
  return {
    sessionId: id,
    title: id,
    createdAt: "2026-09-18T08:00:00.000Z",
    lastActiveAt: "2026-09-18T08:00:00.000Z",
    turnCount: 1,
    kept: false,
    busy: false,
    replying: false,
    handsFree: false,
    lastReplyAt: null,
    ...overrides,
  };
}

describe("helm layout", () => {
  it.each([
    ["talk", true, 4, "auto", false],
    ["brief", true, 4, "auto", true],
    ["talk", true, 4, "expanded", true],
    ["brief", true, 1, "collapsed", false],
    ["brief", false, 1, "collapsed", true],
    ["talk", false, 1, "expanded", false],
    [null, true, 1, "expanded", false],
  ] as const)("limits the brief override to split views (%s, wide: %s, %i chats, %s)", (pane, wide, openCount, mode, visible) => {
    expect(isHelmBriefVisible({ pane, wide, openCount, mode })).toBe(visible);
  });

  it("keeps the focused Helm and the ones wanting the user in the grid, in opened order", () => {
    const open = ["a", "b", "c", "d", "e", "f", "g", "h"].map((id, index) => helm(id, { lastActiveAt: `2026-09-18T0${index}:00:00.000Z` }));
    open[0] = { ...open[0]!, waiting: true };
    const { grid, overflow } = splitHelmGrid(open, { focusedId: "b", isUnread: (conversation) => conversation.sessionId === "c", max: 4 });
    expect(grid.map((conversation) => conversation.sessionId)).toEqual(["a", "b", "c", "h"]);
    expect(overflow.map((conversation) => conversation.sessionId)).toEqual(["d", "e", "f", "g"]);
    const pins = new Set(["d", "e"]);
    const withPins = (max: number) => splitHelmGrid(open, { focusedId: "b", pins, isUnread: () => false, max });
    expect(withPins(4).grid.map(({ sessionId }) => sessionId)).toEqual(["a", "b", "d", "e"]);
    open[4]!.replying = true;
    expect(withPins(2).grid.map(({ sessionId }) => sessionId)).toEqual(["b", "d"]);
  });

  it("gives open Helms different colours, and opening another does not recolour the rest", () => {
    const open = Array.from({ length: 8 }, (_, index) => helm(`session-${index}`));
    const before = helmColors(open);
    expect(new Set(before.values()).size).toBe(8);
    const after = helmColors([...open, helm("session-new")]);
    for (const conversation of open) expect(after.get(conversation.sessionId)).toBe(before.get(conversation.sessionId));
  });
});
