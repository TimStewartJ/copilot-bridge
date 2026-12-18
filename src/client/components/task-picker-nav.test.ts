import { describe, expect, it } from "vitest";
import {
  isPickerCompositionKey,
  matchesTaskSearch,
  parseTaskSearchTerms,
  resolveActiveTaskId,
  scrollRowIntoListView,
  splitHighlightSpans,
  stepActiveTaskId,
} from "./task-picker-nav";

describe("task-picker-nav", () => {
  it.each([
    ["", []],
    ["   ", []],
    ["Bridge", ["bridge"]],
    ["  Bridge   Local\tDeploy ", ["bridge", "local", "deploy"]],
  ])("parseTaskSearchTerms(%j) -> %j", (query, expected) => {
    expect(parseTaskSearchTerms(query)).toEqual(expected);
  });

  it.each([
    [[], ["Alpha"], true],
    [["work"], ["Planning", "Work", ""], true],
    [["bridge", "deploy"], ["Copilot Bridge Local Deployment", "Work", ""], true],
    [["work", "plan"], ["Planning", "Work", ""], true],
    [["set", "aside"], ["Draft", "Work", "set aside"], true],
    [["set", "aside"], ["Draft", "Work", ""], false],
    [["c++", "(v2.0)"], ["Migrate C++ runtime (v2.0)", "Core", ""], true],
  ])("matchesTaskSearch(%j, %j) -> %s", (terms, fields, expected) => {
    expect(matchesTaskSearch(terms, fields)).toBe(expected);
  });

  it.each([
    ["Bridge Local", [], [{ text: "Bridge Local", match: false }]],
    ["Bridge Local", ["bridge"], [{ text: "Bridge", match: true }, { text: " Local", match: false }]],
    ["Copilot Bridge Local", ["bridge", "local"], [
      { text: "Copilot ", match: false },
      { text: "Bridge", match: true },
      { text: " ", match: false },
      { text: "Local", match: true },
    ]],
    ["C++ (v2.0)", ["c++", "(v2.0)"], [
      { text: "C++", match: true },
      { text: " ", match: false },
      { text: "(v2.0)", match: true },
    ]],
    ["foobar", ["foo", "oob"], [{ text: "foob", match: true }, { text: "ar", match: false }]],
  ])("splitHighlightSpans(%j, %j)", (text, terms, expected) => {
    expect(splitHighlightSpans(text, terms)).toEqual(expected);
  });

  it.each([
    [[], null, true, null],
    [["a", "b"], null, false, null],
    [["a", "b"], null, true, "a"],
    [["a", "b"], "b", false, "b"],
    [["a", "b"], "missing", true, "a"],
    [["a", "b"], "missing", false, null],
  ])("resolveActiveTaskId(%j, %j, %s) -> %j", (ids, preferred, autoSelect, expected) => {
    expect(resolveActiveTaskId(ids, preferred, autoSelect)).toBe(expected);
  });

  it.each([
    [[], null, 1 as const, null],
    [["a", "b", "c"], null, 1 as const, "a"],
    [["a", "b", "c"], null, -1 as const, "c"],
    [["a", "b", "c"], "a", 1 as const, "b"],
    [["a", "b", "c"], "c", 1 as const, "a"],
    [["a", "b", "c"], "a", -1 as const, "c"],
    [["a", "b", "c"], "missing", -1 as const, "c"],
  ])("stepActiveTaskId(%j, %j, %d) -> %j", (ids, current, dir, expected) => {
    expect(stepActiveTaskId(ids, current, dir)).toBe(expected);
  });

  it("identifies IME composition keys across browser variants", () => {
    expect(isPickerCompositionKey({ key: "Enter" }, false)).toBe(false);
    expect(isPickerCompositionKey({ key: "Enter" }, true)).toBe(true);
    expect(isPickerCompositionKey({ key: "Enter", nativeEvent: { isComposing: true } }, false)).toBe(true);
    expect(isPickerCompositionKey({ key: "Enter", keyCode: 229 }, false)).toBe(true);
    expect(isPickerCompositionKey({ key: "Process" }, false)).toBe(true);
    expect(isPickerCompositionKey({ key: "Unidentified" }, false)).toBe(true);
  });

  it("adjusts only the list container scrollTop with sticky header clearance", () => {
    const list = {
      scrollTop: 50,
      getBoundingClientRect: () => ({ top: 100, bottom: 300, height: 200 }),
    } as unknown as HTMLElement;
    const below = {
      getBoundingClientRect: () => ({ top: 290, bottom: 330, height: 40 }),
    } as unknown as HTMLElement;
    scrollRowIntoListView(list, below, 28);
    expect(list.scrollTop).toBe(80);

    const hiddenBySticky = {
      getBoundingClientRect: () => ({ top: 110, bottom: 140, height: 30 }),
    } as unknown as HTMLElement;
    scrollRowIntoListView(list, hiddenBySticky, 28);
    expect(list.scrollTop).toBe(62);
  });
});
