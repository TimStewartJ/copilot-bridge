// agent-text-audit-file: code (class names in client source)
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript/ast";
import { parseSourceFile } from "../../test-support/parse-source-file";
import { DESIGN_AUDIT_PENDING } from "./audit-pending";
import { findLongCopy } from "./copy-audit";

/** Gate for the checkable rules in README.md; pending files skip them, never the copy rule. */

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..", "..");
const CLIENT_ROOT = join("src", "client");
/** The system itself spells the recipes out, so the rules do not apply inside it. */
const DESIGN_DIR = join("src", "client", "design");
/** The audit's own sources hold rule messages, not screen text. */
const COPY_EXEMPT_FILES = new Set(["src/client/design/audit.ts", "src/client/design/copy-audit.ts", "src/client/design/audit-pending.ts"]);
/** Shared modules whose strings are shown in the app as they are. */
const COPY_ONLY_FILES = ["src/shared/model-roles.ts"];
const SOURCE_FILE_RE = /\.(ts|tsx)$/;
const TEST_FILE_RE = /\.(test|spec|browser-check)\.(ts|tsx)$/;
const IGNORE_NEXT_LINE_RE = /design-audit-ignore-next-line:\s*\S/;

const TONES = "(?:accent|info|success|warning|error)";

export interface DesignRule {
  id: string;
  /** What the rule protects, and what to use instead. Shown with every violation. */
  message: string;
  matches: (line: string) => boolean;
}

export const DESIGN_RULES: ReadonlyArray<DesignRule> = [
  {
    id: "legacy-tokens",
    message: "Import class recipes from src/client/design, not the legacy shared/design-system tokens.",
    matches: (line) => /from\s+["'](?:[^"']*\/)?design-system(?:\.js)?["']/.test(line),
  },
  {
    id: "accent-fill",
    message: "Accent is never a fill. Use <Button variant=\"primary\"> for the one primary action, a neutral fill for selection, DS.badge for a state.",
    matches: (line) => /(?<![\w-])bg-accent(?!-surface)/.test(line),
  },
  {
    id: "white-on-fill",
    message: "White text belongs to a coloured fill, and the system has none. Use the Button variants or DS.badge.",
    matches: (line) => /(?<![\w-])text-white(?![\w-])/.test(line),
  },
  {
    id: "accent-outline",
    message: "Selection is a neutral fill (DS.row.selected, DS.segmented.selected, DS.choice.selected) and focus is DS.focus, not an accent border or ring.",
    matches: (line) => /(?<![\w-])(?:border|ring)-accent(?![\w])/.test(line) || /(?<![\w-])(?:border|ring)-accent-border/.test(line),
  },
  {
    id: "tinted-box",
    message: "A tinted box turns a whole section the colour of its state. Use <Notice>, which keeps the surface neutral and colours only the icon and title.",
    matches: (line) => new RegExp(`(?<![\\w-])border-${TONES}[-/]`).test(line) && new RegExp(`(?<![\\w-])bg-${TONES}[-/]`).test(line),
  },
  {
    id: "state-pill",
    message: "A state is a <Badge> (DS.badge), not a rounded-full pill. Dots and round icon buttons, which have no horizontal padding, are fine.",
    matches: (line) => /(?<![\w-])rounded-full(?![\w-])/.test(line) && /(?<![\w-])px-\d/.test(line),
  },
  {
    id: "state-dot",
    message: "A bare coloured dot can only be told apart by its colour. Show a state with <StatusIcon> (shape carries it) and a group or tag colour with <IdentitySwatch>.",
    matches: (line) => /(?<![\w-])rounded-full(?![\w-])/.test(line)
      && /(?<![\w-])(?:size|h|w)-(?:1|1\.5|2|2\.5)(?![\w.-])/.test(line)
      && /(?<![\w-])bg-(?:success|warning|error|info|accent|agent|identity-\w+)(?![\w-])/.test(line),
  },
  {
    id: "raw-palette",
    message: "Raw Tailwind palette colours do not follow the theme or its contrast checks. Use a role: text-error, DS.tone, a Badge, or identity-* through design/identity.ts.",
    matches: (line) => /(?<![\w-])(?:bg|text|border|ring|fill|stroke|from|via|to|divide|outline|decoration|shadow)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\d{2,3}(?![\w])/.test(line),
  },
  {
    id: "dashed-empty",
    message: "Say an absent state once and quietly with <EmptyHint>, not with a dashed empty box.",
    matches: (line) => /(?<![\w-])border-dashed(?![\w-])/.test(line),
  },
  {
    id: "in-page-shadow",
    message: "In-page surfaces have no shadow. Something that floats uses DS.surface.floating or DS.surface.dialog.",
    matches: (line) => /(?<![\w-])shadow(?:-(?:xs|sm|md|lg|xl|2xl))?(?![\w-])/.test(line) && /className|["'`]/.test(line),
  },
  {
    id: "uppercase-label",
    message: "Capitals are kept for the label inside a detail panel. Use DS.text.eyebrow there and DS.text.sectionLabel everywhere else.",
    matches: (line) => /(?<![\w-])uppercase(?![\w-])/.test(line) && /className|["'`]/.test(line),
  },
];

const PRESS_TAGS = new Set(["button", "Button", "IconButton", "ChoiceButton", "DocsButton", "DocsIconButton"]);
const SILENT_PRESS_MESSAGE = "`void` throws away the promise, so the press shows no progress and fails silently. Return it from onClick on a <Button>, pass `busy` (aria-busy on a raw button that draws its own), or show the pending state that `disabled` already reads.";
const UNPRESSABLE_TAGS = new Set(["div", "span", "li", "tr", "td", "p", "section", "article", "img"]);
const UNPRESSABLE_CLICK_MESSAGE = "This element shows no press feedback and no keyboard can reach it. Use a <button>, or add data-pressable when a control inside it does the same thing.";

/** `() => void save()`, also in a block, unless its own `.catch` says how it went. */
function discardsPromise(handler: ts.Expression): boolean {
  if (!ts.isArrowFunction(handler)) return false;
  const [only, ...others] = ts.isBlock(handler.body) ? handler.body.statements : [];
  const work = !ts.isBlock(handler.body) ? handler.body
    : others.length === 0 && only && ts.isExpressionStatement(only) ? only.expression : undefined;
  if (!work || !ts.isVoidExpression(work)) return false;
  const { expression } = work;
  const caught = ts.isCallExpression(expression) && ts.isPropertyAccessExpression(expression.expression) && expression.expression.name.text === "catch";
  return !caught;
}

export interface DesignViolation {
  ruleId: string;
  file: string;
  lineNumber: number;
  message: string;
  snippet: string;
}

export interface DesignAuditResult {
  rootDir: string;
  scannedFiles: number;
  /** Violations in files that are held to the system. Any of these fails the audit. */
  violations: DesignViolation[];
  /** Pending files that no longer exist or no longer break a rule, and so must leave the list. */
  stalePending: string[];
  pendingFiles: number;
}

function toPosix(path: string): string {
  return path.replaceAll("\\", "/");
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(fullPath, out);
    } else if (SOURCE_FILE_RE.test(entry.name) && !TEST_FILE_RE.test(entry.name)) {
      out.push(fullPath);
    }
  }
  return out;
}

export function findDesignViolations(file: string, content: string): DesignViolation[] {
  const source = parseSourceFile(file, content);
  const rawLines = content.split(/\r?\n/);
  const violations = new Map<string, DesignViolation>();
  const panelNames = new Set(["Panel"]);
  const menuNames = new Set(["ContextMenu", "TaskContextMenu"]);
  const rowHelpers = new Set(["CtxCopyId", "RemoveTaskPageItem"]);
  const menuDetails = new Set(["div", "span", "Fragment", "React.Fragment", "TagPillList", "TagPicker"]);

  const report = (ruleId: string, message: string, start: number, snippet: string) => {
    const line = source.getLineAndCharacterOfPosition(start).line;
    const preceding = rawLines[line - 1]?.trim() ?? "";
    if (/^(?:\/\/|\/\*|\{\/\*)/.test(preceding) && IGNORE_NEXT_LINE_RE.test(preceding)) return;
    violations.set(`${ruleId}:${line}`, {
      ruleId,
      file,
      lineNumber: line + 1,
      message,
      snippet: snippet.replace(/\s+/g, " ").trim().slice(0, 160),
    });
  };
  const isClassContext = (node: ts.Node): boolean => {
    for (let parent = node.parent; parent; parent = parent.parent) {
      if ((ts.isJsxAttribute(parent) || ts.isPropertyAssignment(parent))
        && parent.name.getText(source) === "className") return true;
      if ((ts.isVariableDeclaration(parent) || ts.isFunctionDeclaration(parent))
        && parent.name && /class|style/i.test(parent.name.getText(source))) return true;
    }
    return false;
  };
  const checkText = (text: string, start: number, classContext = false) => {
    const flattened = text.replace(/\r?\n/g, " ");
    const hasRecipeTokens = /\b(?:text|font|tracking|rounded|border|bg|shadow|p[xy]?|m[xy]?|z)-(?:\w|\[)/.test(flattened);
    for (const rule of DESIGN_RULES) {
      // "shadow" and "uppercase" are also English, so these rules need a class context or recipe.
      if ((rule.id === "in-page-shadow" || rule.id === "uppercase-label") && !classContext && !hasRecipeTokens) continue;
      if (rule.matches(flattened)) report(rule.id, rule.message, start, text);
    }
  };

  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (statement.importClause?.name && /\/(?:Task)?ContextMenu(?:\.js)?$/.test(statement.moduleSpecifier.text)) {
      menuNames.add(statement.importClause.name.text);
    }
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const binding of bindings.elements) {
      const imported = (binding.propertyName ?? binding.name).text;
      if (statement.moduleSpecifier.text === "lucide-react") menuDetails.add(binding.name.text);
      if (menuNames.has(imported)) menuNames.add(binding.name.text);
      if (imported === "Panel" && /\/design(?:\/(?:primitives|index))?(?:\.js)?$/.test(statement.moduleSpecifier.text)) {
        panelNames.add(binding.name.text);
      }
    }
  }

  // Follow conditional and injected JSX, including rows wrapped in metadata.
  const checkMenu = (node: ts.Node) => {
    if (ts.isJsxAttribute(node) && node.name.getText(source) === "renderLeadingItems") {
      const value = node.initializer;
      if (!value || !ts.isJsxExpression(value) || !value.expression || !ts.isArrowFunction(value.expression)) {
        report("context-menu-row", "Keep injected CtxItem rows in inline JSX.", node.getStart(source), node.getText(source));
      }
    }
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const element = ts.isJsxElement(node) ? node.openingElement : node;
      const name = element.tagName.getText(source);
      if (name === "CtxItem" || name === "CtxDivider" || rowHelpers.has(name)) return;
      const clickable = element.attributes.properties.some((p) => ts.isJsxAttribute(p) && p.name.getText(source) === "onClick");
      if (clickable || !menuDetails.has(name)) {
        report("context-menu-row", "Use CtxItem for a context action or CtxCopyId for an ID.", node.getStart(source), element.getText(source));
        return;
      }
    }
    node.forEachChild(checkMenu);
  };

  const attribute = (element: ts.JsxOpeningElement | ts.JsxSelfClosingElement, name: string) => element.attributes.properties
    .find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(source) === name);
  const identifiers = (node: ts.Node | undefined, found = new Set<string>()): Set<string> => {
    if (!node) return found;
    if (ts.isIdentifier(node)) found.add(node.text);
    node.forEachChild((child) => { identifiers(child, found); });
    return found;
  };
  /** The names a button's own content switches on, such as `saving ? "Saving…" : "Save"`. */
  const conditions = (node: ts.Node | undefined, found = new Set<string>()): Set<string> => {
    if (!node) return found;
    if (ts.isConditionalExpression(node)) identifiers(node.condition, found);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) identifiers(node.left, found);
    node.forEachChild((child) => { conditions(child, found); });
    return found;
  };
  const checkPress = (element: ts.JsxOpeningElement | ts.JsxSelfClosingElement) => {
    const tag = element.tagName.getText(source);
    const click = attribute(element, "onClick");
    const handler = click?.initializer && ts.isJsxExpression(click.initializer) ? click.initializer.expression : undefined;
    if (!click || !handler) return;
    if (UNPRESSABLE_TAGS.has(tag)) {
      if (attribute(element, "data-pressable") || attribute(element, "role") || isBackdrop(handler, attribute(element, "className"))) return;
      report("unpressable-click", UNPRESSABLE_CLICK_MESSAGE, click.getStart(source), click.getText(source));
      return;
    }
    if (!PRESS_TAGS.has(tag) || attribute(element, "busy") || attribute(element, "aria-busy") || !discardsPromise(handler)) return;
    const shown = conditions(attribute(element, "icon"));
    if (ts.isJsxOpeningElement(element) && ts.isJsxElement(element.parent)) for (const child of element.parent.children) conditions(child, shown);
    if ([...identifiers(attribute(element, "disabled"))].some((name) => shown.has(name))) return;
    report("silent-press", SILENT_PRESS_MESSAGE, click.getStart(source), click.getText(source));
  };
  /** A click-away layer or a handler that only stops the event is not something to press. */
  const isBackdrop = (handler: ts.Node, className: ts.JsxAttribute | undefined): boolean =>
    /\binset-0\b|surface\.scrim/.test(className?.getText(source) ?? "")
    || /^\(?\w+\)?\s*=>\s*\w+\.stopPropagation\(\)$/.test(handler.getText(source));

  const visit = (node: ts.Node, panelDepth = 0) => {
    if (ts.isFunctionDeclaration(node) && node.name && rowHelpers.has(node.name.text) && node.body) checkMenu(node.body);
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier) checkText(`from ${node.moduleSpecifier.getText(source)}`, node.getStart(source));
    }

    // Parse literals, not lines, so a recipe split across lines cannot hide a tinted box.
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      checkText(node.getText(source), node.getStart(source), isClassContext(node));
      return;
    }
    if (ts.isTemplateExpression(node)) {
      checkText(`"${[node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" ")}"`, node.getStart(source), isClassContext(node));
      for (const span of node.templateSpans) visit(span.expression, panelDepth);
      return;
    }

    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = ts.isJsxElement(node) ? node.openingElement.tagName : node.tagName;
      checkPress(ts.isJsxElement(node) ? node.openingElement : node);
      const isPanel = ts.isIdentifier(tag) ? panelNames.has(tag.text)
        : ts.isPropertyAccessExpression(tag) && tag.name.text === "Panel";
      if (isPanel && panelDepth > 0) {
        report("nested-panel", "Never put a Panel inside another Panel. Group its content with Section, FieldList, hairlines or a rail.", node.getStart(source), node.getText(source));
      }
      if (isPanel) panelDepth += 1;
      if (menuNames.has(ts.isPropertyAccessExpression(tag) ? tag.name.text : tag.getText(source))) {
        node.forEachChild(checkMenu);
      }
    }
    node.forEachChild((child) => visit(child, panelDepth));
  };
  visit(source);
  return [...violations.values()].sort((a, b) => a.lineNumber - b.lineNumber || a.ruleId.localeCompare(b.ruleId));
}

export function auditDesignSystem(
  rootDir = REPO_ROOT,
  pending: ReadonlyArray<string> = DESIGN_AUDIT_PENDING,
): DesignAuditResult {
  const resolvedRoot = resolve(rootDir);
  const clientRoot = join(resolvedRoot, CLIENT_ROOT);
  const designDir = join(resolvedRoot, DESIGN_DIR);
  const files = existsSync(clientRoot) ? collectSourceFiles(clientRoot) : [];
  const pendingSet = new Set(pending);
  const violations: DesignViolation[] = [];
  const pendingWithViolations = new Set<string>();
  let scannedFiles = 0;

  for (const filePath of files) {
    const file = toPosix(relative(resolvedRoot, filePath));
    const content = readFileSync(filePath, "utf-8");
    if (!COPY_EXEMPT_FILES.has(file)) violations.push(...findLongCopy(file, content));
    if (filePath.startsWith(`${designDir}${sep}`)) continue;
    scannedFiles += 1;
    const found = findDesignViolations(file, content);
    if (found.length === 0) continue;
    if (pendingSet.has(file)) {
      pendingWithViolations.add(file);
    } else {
      violations.push(...found);
    }
  }

  for (const file of COPY_ONLY_FILES) {
    const filePath = join(resolvedRoot, file);
    if (existsSync(filePath)) violations.push(...findLongCopy(file, readFileSync(filePath, "utf-8")));
  }

  return {
    rootDir: resolvedRoot,
    scannedFiles,
    violations,
    stalePending: pending.filter((file) => !pendingWithViolations.has(file)),
    pendingFiles: pending.length,
  };
}

export function formatDesignAuditResult(result: DesignAuditResult): string {
  const lines: string[] = [];
  if (result.violations.length === 0 && result.stalePending.length === 0) {
    lines.push(
      `Design system audit passed (${result.scannedFiles} file(s) scanned, ${result.pendingFiles} not yet migrated).`,
    );
    return lines.join("\n");
  }

  if (result.violations.length > 0) {
    lines.push(`Design system audit failed with ${result.violations.length} violation(s):`, "");
    for (const violation of result.violations) {
      lines.push(`- [${violation.ruleId}] ${violation.file}:${violation.lineNumber} — ${violation.message}`);
      lines.push(`  ${violation.snippet}`);
    }
    lines.push(
      "",
      "Build the screen from src/client/design (read its README.md first). Do not add the file to audit-pending.ts:",
      "that list names screens written before the system existed, and it only shrinks.",
    );
  }

  if (result.stalePending.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(
      `${result.stalePending.length} file(s) in src/client/design/audit-pending.ts no longer break a rule. Remove them from the list so they stay clean:`,
      "",
      ...result.stalePending.map((file) => `- ${file}`),
    );
  }
  return lines.join("\n");
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  return Boolean(entry) && resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectExecution()) {
  const explainIndex = process.argv.indexOf("--explain");
  if (explainIndex >= 0) {
    // What one file still breaks, whether or not it is pending: the to-do list for migrating it.
    const targetArg = process.argv[explainIndex + 1];
    if (!targetArg || targetArg.startsWith("--")) throw new Error("Expected a source file after --explain.");
    const target = toPosix(relative(REPO_ROOT, resolve(REPO_ROOT, targetArg)));
    const content = readFileSync(join(REPO_ROOT, target), "utf-8");
    const found = [...findDesignViolations(target, content), ...findLongCopy(target, content)];
    process.stdout.write(found.length === 0
      ? `${target} follows the design system.\n`
      : `${found.map((violation) => `${target}:${violation.lineNumber} [${violation.ruleId}] ${violation.message}\n  ${violation.snippet}`).join("\n")}\n`);
  } else if (process.argv.includes("--list")) {
    // Every file that breaks a rule, pending or not.
    const result = auditDesignSystem(REPO_ROOT, []);
    const files = [...new Set(result.violations.map((violation) => violation.file))].sort();
    process.stdout.write(`${files.join("\n")}\n`);
  } else {
    const result = auditDesignSystem();
    const failed = result.violations.length > 0 || result.stalePending.length > 0;
    (failed ? process.stderr : process.stdout).write(`${formatDesignAuditResult(result)}\n`);
    if (failed) process.exitCode = 1;
  }
}
