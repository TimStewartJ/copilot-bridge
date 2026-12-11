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
    const options = { focusedId: "b", pins: new Set(["d"]), isUnread: (entry: HelmConversation) => entry.sessionId === "c" };
    expect(splitHelmGrid(open.slice(0, 6), options).grid).toEqual(open.slice(0, 6));
    const { grid, overflow, automaticTarget } = splitHelmGrid(open, options);
    expect(grid.map(({ sessionId }) => sessionId)).toEqual(["a", "b", "c", "d", "h"]);
    expect(overflow.map(({ sessionId }) => sessionId)).toEqual(["e", "f", "g"]);
    expect(automaticTarget?.sessionId).toBe("h");
    const pins = new Set(["d", "e", "f", "g", "h"]);
    open[7]!.replying = true;
    const crowded = splitHelmGrid(open, { ...options, pins });
    expect(crowded.grid.map(({ sessionId }) => sessionId)).toEqual(["b", "d", "e", "f", "g"]);
    expect(crowded.automaticTarget?.sessionId).toBe("b");
    const order = ["h", "g", "f", "e", "d", "c", "b", "a"];
    const manual = splitHelmGrid(open, { ...options, order });
    expect(manual.grid.map(pane => pane.sessionId)).toEqual(order.slice(0, 5));
    expect(manual.overflow.map(pane => pane.sessionId)).toEqual(["c", "b", "a"]);
    const larger = splitHelmGrid([...open, helm("new")], { ...options, order });
    expect(larger.grid).toEqual(manual.grid);
    const smaller = splitHelmGrid([...open.slice(0, 3), helm("new")], { ...options, order });
    expect(smaller.grid.map(pane => pane.sessionId)).toEqual(["c", "b", "a", "new"]);
  });

  it("gives open Helms different colours, and opening another does not recolour the rest", () => {
    const open = Array.from({ length: 8 }, (_, index) => helm(`session-${index}`));
    const before = helmColors(open);
    expect(new Set(before.values()).size).toBe(8);
    const after = helmColors([...open, helm("session-new")]);
    for (const conversation of open) expect(after.get(conversation.sessionId)).toBe(before.get(conversation.sessionId));
  });
});
