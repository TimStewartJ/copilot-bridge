import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeSection, searchSettings, SETTINGS_SECTIONS } from "./settings-layout";

const settingsDir = join(process.cwd(), "src", "client", "components", "settings");

describe("settings search", () => {
  it("finds a section by a row label inside it, title matches first", () => {
    expect(searchSettings("deploy guards").map((section) => section.id)).toEqual(["developer"]);
    expect(searchSettings("compare models").map((section) => section.id)).toEqual(["models-advanced"]);
    expect(searchSettings("models")[0]?.id).toBe("models");
    for (const query of ["Helm brief", "Home brief", "Helm model"]) {
      expect(searchSettings(query)[0]?.id).toBe("models");
    }
    expect(searchSettings("move chats")[0]?.id).toBe("models-move");
    expect(searchSettings("   ")).toEqual([]);
    expect(searchSettings("no such setting")).toEqual([]);
  });

  it("opens a section only in the category it belongs to", () => {
    expect(normalizeSection("developer", "system")).toBe("developer");
    expect(normalizeSection("developer", "general")).toBeUndefined();
    expect(normalizeSection("nope", "system")).toBeUndefined();
  });

  it("gives every searchable section an anchor some settings component renders", () => {
    const sources = readdirSync(settingsDir)
      .filter((name) => name.endsWith(".tsx") && !name.endsWith(".test.tsx"))
      .map((name) => readFileSync(join(settingsDir, name), "utf8"))
      .join("\n");
    const missing = SETTINGS_SECTIONS
      .filter((section) => !sources.includes(`settingsSectionAnchor("${section.id}")`))
      .map((section) => section.id);
    expect(missing).toEqual([]);
  });
});
