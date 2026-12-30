import { describe, expect, it } from "vitest";
import type { HelmConversation } from "./helm-api";
import { helmColors, splitHelmGrid } from "./helm-layout";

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
  it("fills the grid from the top of the list and leaves the rest in order", () => {
    const split = (ids: string, options = {}) => {
      const { grid, overflow } = splitHelmGrid([...ids].map((id) => helm(id)), options);
      return [grid, overflow].map((part) => part.map(({ sessionId }) => sessionId).join(""));
    };
    expect(split("abcdef")).toEqual(["abcdef", ""]);
    expect(split("abcdefgh")).toEqual(["abcde", "fgh"]);
    expect(split("abcdefgh", { phone: true })).toEqual(["abcdefgh", ""]);
    expect(split("nabcdefg", { keep: new Set(["e"]) })).toEqual(["nabce", "dfg"]);
  });

  it("gives open Helms different colours, and opening another does not recolour the rest", () => {
    const open = Array.from({ length: 8 }, (_, index) => helm(`session-${index}`));
    const before = helmColors(open);
    expect(new Set(before.values()).size).toBe(8);
    const after = helmColors([...open, helm("session-new")]);
    for (const conversation of open) expect(after.get(conversation.sessionId)).toBe(before.get(conversation.sessionId));
  });
});
