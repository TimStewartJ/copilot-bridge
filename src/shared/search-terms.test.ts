import { describe, expect, it } from "vitest";
import { findTermRanges, meaningfulSearchTerms } from "./search-terms.js";

describe("meaningfulSearchTerms", () => {
  it.each([
    ["what was the garden plan", ["garden", "plan"]],
    ['"the garden" plan - &', ["the garden", "plan"]],
    ["who is it", ["who", "is", "it"]],
    ["plan Plan", ["plan"]],
    ["?!", []],
  ])("reads %j as %j", (query, expected) => {
    expect(meaningfulSearchTerms(query).map((term) => term.text)).toEqual(expected);
  });
});

describe("findTermRanges", () => {
  it.each([
    ["Plan the replanting", "plan", ["Plan", "plan"]],
    ["It was Deployed twice", "deploying", ["Deployed"]],
    ["Two studies", "study", ["studies"]],
    ["The lantern", "lanterns", ["lantern"]],
    ["A statue", "station", []],
    ["art and artist", "arts", []],
    ["v1.2.4", "v1.2.3", []],
  ])("in %j, %j is %j", (text, term, expected) => {
    expect(findTermRanges(text, term).map(({ start, end }) => text.slice(start, end))).toEqual(expected);
  });
});
