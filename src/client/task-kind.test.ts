import { describe, expect, it } from "vitest";
import { getTaskKindUpdate } from "./task-kind";

describe("getTaskKindUpdate", () => {
  it("clears doneWhen when switching to ongoing", () => {
    expect(getTaskKindUpdate({ kind: "task" }, "ongoing")).toEqual({
      kind: "ongoing",
      doneWhen: null,
    });
  });

  it("returns null when nothing changes", () => {
    expect(getTaskKindUpdate({ kind: "ongoing" }, "ongoing")).toBeNull();
  });

  it("switches ongoing items back to task without changing status", () => {
    expect(getTaskKindUpdate({ kind: "ongoing" }, "task")).toEqual({
      kind: "task",
    });
  });
});
