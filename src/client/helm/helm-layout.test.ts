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
    busy: false,
    replying: false,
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

  it("gives chats the same places whatever this device focuses and whichever chats are active", () => {
    const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const open = ids.map((id) => helm(id));
    const busier = ids.map((id, index) => helm(id, { lastActiveAt: `2026-09-18T0${index}:00:00.000Z`, waiting: id === "h" }));
    const split = (panes: HelmConversation[], focusedId: string | null, order?: string[]) => {
      const { grid, overflow } = splitHelmGrid(panes, { focusedId, pins: new Set(["d"]), isUnread: (entry) => entry.sessionId === "g", order });
      return [grid, overflow].map((part) => part.map(({ sessionId }) => sessionId).join(""));
    };
    expect(split(open.slice(0, 6), "b")).toEqual(["abcdef", ""]);
    expect(split(open, null)).toEqual(["abcde", "fgh"]);
    expect(split(busier, "h")).toEqual(["abcde", "fgh"]);
    const order = ["h", "gone", "g", "f", "e", "d", "c", "b", "a"];
    expect(split(open, null, order)).toEqual(["hgfed", "cba"]);
    expect(split([...busier, helm("new")], "a", order)).toEqual(["hgfed", "cba" + "new"]);
    expect(split([...open.slice(0, 3), helm("new")], "a", order)).toEqual(["cbanew", ""]);
  });

  it("keeps an unsent draft's pane in the grid when a new chat or a swap would push it out", () => {
    const open = ["a", "b", "c", "d", "e", "f", "g"].map((id) => helm(id));
    const { grid, overflow } = splitHelmGrid(open, { focusedId: null, pins: new Set(), isUnread: () => false, keep: new Set(["f"]) });
    expect([grid, overflow].map((part) => part.map(({ sessionId }) => sessionId).join(""))).toEqual(["abcdf", "eg"]);
  });

  it("offers to replace the pane the user would miss least", () => {
    const open = ["a", "b", "c", "d", "e", "f", "g"].map((id) => helm(id, { waiting: id === "d" }));
    const target = (focusedId: string, pins: string[]) => splitHelmGrid(open, { focusedId, pins: new Set(pins), isUnread: () => false }).automaticTarget?.sessionId;
    expect(target("e", ["c"])).toBe("b");
    expect(target("b", ["a", "c", "d", "e"])).toBe("b");
  });

  it("gives open Helms different colours, and opening another does not recolour the rest", () => {
    const open = Array.from({ length: 8 }, (_, index) => helm(`session-${index}`));
    const before = helmColors(open);
    expect(new Set(before.values()).size).toBe(8);
    const after = helmColors([...open, helm("session-new")]);
    for (const conversation of open) expect(after.get(conversation.sessionId)).toBe(before.get(conversation.sessionId));
  });
});
