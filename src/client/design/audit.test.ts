import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { makeTestDir } from "../../server/__tests__/helpers";
import {
  auditDesignSystem,
  DESIGN_RULES,
  findDesignViolations,
  formatDesignAuditResult,
} from "./audit";
import { DESIGN_AUDIT_PENDING } from "./audit-pending";
import { findLongCopy } from "./copy-audit";

function ruleIds(source: string): string[] {
  return findDesignViolations("screen.tsx", source).map((violation) => violation.ruleId);
}

describe("design rules", () => {
  it("flags each retired pattern", () => {
    const cases: Array<[string, string]> = [
      ["legacy-tokens", 'import { UI } from "./shared/design-system";'],
      ["accent-fill", '<button className="rounded-md bg-accent px-3">Save</button>'],
      ["accent-fill", 'const selected = "bg-accent/10 text-text-primary";'],
      ["white-on-fill", '<span className="bg-success text-white">3</span>'],
      ["accent-outline", 'const selected = "border-accent text-text-primary";'],
      ["accent-outline", '<button className="focus-visible:ring-2 focus-visible:ring-accent/40" />'],
      ["tinted-box", '<div className="rounded-lg border border-warning/30 bg-warning/10 p-3" />'],
      ["state-pill", '<span className="rounded-full px-2 py-0.5 text-[10px]">Open</span>'],
      ["state-dot", '<span className="h-1.5 w-1.5 rounded-full bg-success" />'],
      ["state-dot", 'const busy = "size-2 rounded-full bg-info animate-pulse";'],
      ["state-dot", '<span className="h-2 w-2 rounded-full bg-identity-rose" />'],
      ["raw-palette", '<div className="text-sm text-red-500">Failed</div>'],
      ["raw-palette", 'const tone = "bg-blue-500/15 text-blue-400";'],
      ["dashed-empty", '<div className="rounded-md border border-dashed border-border p-4" />'],
      ["in-page-shadow", '<div className="rounded-xl border border-border shadow-sm" />'],
      ["in-page-shadow", '<div className="shadow" />'],
      ["uppercase-label", '<div className="text-[11px] uppercase tracking-wide">Agents</div>'],
      ["uppercase-label", '<div className="uppercase">Agents</div>'],
    ];
    for (const [ruleId, source] of cases) {
      expect(ruleIds(source), source).toContain(ruleId);
    }
    expect(new Set(cases.map(([ruleId]) => ruleId))).toEqual(new Set(DESIGN_RULES.map((rule) => rule.id)));
  });

  it("leaves what the system itself uses alone", () => {
    const allowed = [
      '<span className="bg-accent-surface text-accent">New</span>',
      '<span className="h-1.5 w-1.5 rounded-full bg-text-muted" />',
      '<div className="h-1.5 overflow-hidden rounded-full bg-bg-hover" />',
      '<span className="size-2 rounded-[2px] bg-identity-rose" />',
      '<div className="bg-success-surface text-success" />',
      '<button className="h-9 w-9 rounded-full border border-border" />',
      '<div className="shadow-black/10" />',
      '<div className="border-b border-border text-error" />',
      "const label = value.toUpperCase();",
      '<div className="border border-error/40 bg-bg-elevated" />',
      'const hint = "The uppercase letter has a shadow.";',
    ];
    for (const source of allowed) {
      expect(ruleIds(source), source).toEqual([]);
    }
  });

  it("reads code, not prose about code", () => {
    expect(ruleIds('// the old button used bg-accent and text-white')).toEqual([]);
    expect(ruleIds('/* a dashed box: border-dashed */\nconst a = 1;')).toEqual([]);
    expect(ruleIds('{/* shadow-sm was here */}')).toEqual([]);
  });

  it("does not take slashes inside strings or template text for comments", () => {
    expect(ruleIds('const href = "https://example.com"; const fill = "bg-accent";')).toEqual(["accent-fill"]);
    expect(ruleIds('const prefix = "words // still a string"; const fill = "bg-accent";')).toEqual(["accent-fill"]);
    expect(ruleIds('const path = `https://example.com/${id}`; const fill = "bg-accent";')).toEqual(["accent-fill"]);
  });

  it("checks multiline recipes as one recipe", () => {
    const content = 'const Box = <div className={`border-warning/30\n bg-warning/10`} />;';
    const found = findDesignViolations("screen.tsx", content);
    expect(found.map((violation) => violation.ruleId)).toEqual(["tinted-box"]);
    expect(found[0]?.lineNumber).toBe(1);
  });

  it("requires shared context actions even in conditional and injected rows", () => {
    for (const jsx of [
      'import Menu from "./ContextMenu"; <Menu>{ready && <><button>Copy</button></>}</Menu>',
      '<ContextMenu><div><Button onClick={save} /></div></ContextMenu>',
      '<TaskContextMenu renderLeadingItems={() => <div><CustomAction /></div>} />',
      '<TaskContextMenu renderLeadingItems={customActions} />',
      'function RemoveTaskPageItem() { return <button /> }',
    ]) expect(ruleIds(jsx)).toContain("context-menu-row");
    expect(ruleIds('<ContextMenu><CtxItem icon={<Copy />} /><div><TagPicker /></div></ContextMenu>')).toEqual([]);
  });

  it("rejects nested panels, including aliases and conditional children", () => {
    expect(ruleIds('const Screen = <Panel><Section>{ready && <Panel>Nested</Panel>}</Section></Panel>;')).toEqual(["nested-panel"]);
    expect(ruleIds('import { Panel as Card } from "../design"; const Screen = <Card><Card /></Card>;')).toEqual(["nested-panel"]);
    expect(ruleIds('import { Panel as Card } from "../design/primitives.js"; const Screen = <Card><Card /></Card>;')).toEqual(["nested-panel"]);
    expect(ruleIds('const Screen = <Design.Panel><Design.Panel /></Design.Panel>;')).toEqual(["nested-panel"]);
    expect(ruleIds('const Screen = <><Panel>First</Panel><Panel>Second</Panel></>;')).toEqual([]);
    expect(ruleIds('const label = "<Panel><Panel>Example</Panel></Panel>";')).toEqual([]);
  });

  it("rejects a press whose work nobody watches, unless the button shows its own progress", () => {
    for (const jsx of [
      '<Button onClick={() => void save()}>Save</Button>',
      '<button onClick={() => { void save(); }}>Save</button>',
      '<Button disabled={saving} onClick={() => void save()}>Save</Button>',
      '<IconButton label="Refresh" onClick={() => void refresh()} />',
    ]) expect(ruleIds(jsx), jsx).toEqual(["silent-press"]);
    for (const jsx of [
      '<Button onClick={() => save()}>Save</Button>',
      '<Button busy={saving} onClick={() => void save()}>Save</Button>',
      '<Button onClick={() => void toggle().catch(report)}>Expand</Button>',
      '<button aria-busy={saving} onClick={() => void save()}>Save</button>',
      '<Button disabled={saving || !draft} onClick={() => void save()}>{saving ? "Saving" : "Save"}</Button>',
      '<Button disabled={saving} icon={saving ? <Loader2 /> : <Check />} onClick={() => void save()}>Save</Button>',
    ]) expect(ruleIds(jsx), jsx).toEqual([]);
  });

  it("rejects a click on something that cannot show a press, but not a click-away layer", () => {
    expect(ruleIds('<div onClick={open}>Notes</div>')).toEqual(["unpressable-click"]);
    for (const jsx of [
      '<tr data-pressable="" onClick={open} />',
      '<div role="option" onClick={pick} />',
      '<div className="absolute inset-0 bg-black/60" onClick={onClose} />',
      '<div className={DS.surface.scrim} onClick={onClose} />',
      '<div onClick={(event) => event.stopPropagation()} />',
    ]) expect(ruleIds(jsx), jsx).toEqual([]);
  });

  it("accepts an exception only when it says why", () => {
    const line = 'return "border-success/50 bg-success/10 text-success";';
    expect(ruleIds(`// design-audit-ignore-next-line: a diff is content\n${line}`)).toEqual([]);
    expect(ruleIds(`// design-audit-ignore-next-line:\n${line}`)).toEqual(["tinted-box"]);
    expect(ruleIds(`// design-audit-ignore-next-line\n${line}`)).toEqual(["tinted-box"]);
  });
});

describe("copy rule", () => {
  const long = "This sentence explains the control at length so that nobody could ever miss it.";
  const lines = (source: string, file = "screen.tsx") => findLongCopy(file, source).map((violation) => violation.lineNumber);

  it("flags long prose as the reader sees it", () => {
    expect(lines(`const a = <p>${long}</p>;`)).toEqual([1]);
    expect(lines(`const a = <p>Open the <code>settings</code> page and then <Link to="/x">choose</Link> the model you want to use here.</p>;`)).toEqual([1]);
    expect(lines(`const a = <FormRow help="${long}" />;`)).toEqual([1]);
    expect(lines(`const a = "This explains the control " + "at length so that nobody could ever miss it.";`)).toEqual([1]);
    expect(lines(`const a = <Notice title="${long}" />;`)).toEqual([1]);
  });

  it("leaves short text, tooltips, labels for assistive tech, recipes, markup and errors alone", () => {
    expect(lines(`const a = <p>Nothing needs you right now.</p>;`)).toEqual([]);
    expect(lines(`const a = <p>{count} of {total} chats indexed in the {source} source for {name} and {other}</p>;`)).toEqual([]);
    expect(lines(`const a = <Button title="${long}" aria-label="${long}" placeholder="${long}" />;`)).toEqual([]);
    expect(lines(`const a = "relative flex max-h-[85vh] w-full flex-col rounded-t-2xl border border-surface-edge bg-surface-overlay shadow-2xl md:mb-16";`)).toEqual([]);
    expect(lines(`const a = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">';`)).toEqual([]);
    expect(lines(`throw new Error("${long}");\nconsole.warn("${long}");`)).toEqual([]);
  });

  it("accepts long copy only with a reason of its own", () => {
    expect(lines(`// copy-ok: confirms a destructive action\nconst a = "${long}";`)).toEqual([]);
    expect(lines(`const a = <p>\n  {/* copy-ok: safety warning */}\n  ${long}\n</p>;`)).toEqual([]);
    expect(lines(`// copy-ok:\nconst a = "${long}";`)).toEqual([2]);
    expect(lines(`// design-audit-ignore-next-line: content\nconst a = "${long}";`)).toEqual([2]);
  });
});

describe("design audit", () => {
  let rootDir: string;
  let componentsDir: string;

  beforeEach(() => {
    rootDir = makeTestDir("design-audit");
    componentsDir = join(rootDir, "src", "client", "components");
    mkdirSync(componentsDir, { recursive: true });
    mkdirSync(join(rootDir, "src", "client", "design"), { recursive: true });
  });

  const dirty = 'export const a = <div className="border-dashed" />;\n';
  const clean = 'export const a = <div className="text-text-muted" />;\n';

  it("holds a file to the rules unless it is pending, and never the system or a test", () => {
    writeFileSync(join(componentsDir, "New.tsx"), dirty);
    writeFileSync(join(componentsDir, "Old.tsx"), dirty);
    writeFileSync(join(componentsDir, "Old.test.ts"), dirty);
    writeFileSync(join(rootDir, "src", "client", "design", "tokens.ts"), dirty);

    const result = auditDesignSystem(rootDir, ["src/client/components/Old.tsx"]);

    expect(result.scannedFiles).toBe(2);
    expect(result.violations.map((violation) => `${violation.file}:${violation.lineNumber}`)).toEqual([
      "src/client/components/New.tsx:1",
    ]);
    expect(result.stalePending).toEqual([]);
    const output = formatDesignAuditResult(result);
    expect(output).toContain("[dashed-empty] src/client/components/New.tsx:1");
    expect(output).toContain("Do not add the file to audit-pending.ts");
  });

  it("does not exempt a directory whose name merely starts with design", () => {
    const sibling = join(rootDir, "src", "client", "design-legacy");
    mkdirSync(sibling);
    writeFileSync(join(sibling, "Bad.tsx"), dirty);
    const result = auditDesignSystem(rootDir, []);
    expect(result.violations.map((violation) => violation.file)).toEqual(["src/client/design-legacy/Bad.tsx"]);
  });

  it("holds the system's own primitives and shared UI text to the copy rule", () => {
    const long = "This sentence explains the control at length so that nobody could ever miss it.";
    writeFileSync(join(rootDir, "src", "client", "design", "primitives.tsx"), `export const a = <p>${long}</p>;\n`);
    mkdirSync(join(rootDir, "src", "shared"), { recursive: true });
    writeFileSync(join(rootDir, "src", "shared", "model-roles.ts"), `export const a = { description: "${long}" };\n`);
    const result = auditDesignSystem(rootDir, []);
    expect(result.violations.map((violation) => `${violation.ruleId} ${violation.file}`)).toEqual([
      "long-copy src/client/design/primitives.tsx",
      "long-copy src/shared/model-roles.ts",
    ]);
  });

  it("fails until a file that came clean, or is gone, leaves the pending list", () => {
    writeFileSync(join(componentsDir, "Migrated.tsx"), clean);

    const result = auditDesignSystem(rootDir, [
      "src/client/components/Migrated.tsx",
      "src/client/components/Deleted.tsx",
    ]);

    expect(result.violations).toEqual([]);
    expect(result.stalePending).toEqual([
      "src/client/components/Migrated.tsx",
      "src/client/components/Deleted.tsx",
    ]);
    expect(formatDesignAuditResult(result)).toContain("Remove them from the list");
    expect(result.pendingFiles).toBe(2);

    const migrated = auditDesignSystem(rootDir, []);
    expect(migrated.pendingFiles).toBe(0);
    expect(formatDesignAuditResult(migrated)).toContain("Design system audit passed");
  });

  it("holds every runtime screen to the design system without grandfathered exceptions", () => {
    expect(DESIGN_AUDIT_PENDING).toEqual([]);
  });
});
