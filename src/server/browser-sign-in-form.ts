// Page scripts that locate a sign-in form and scope agent-browser selectors to it.

import { randomBytes } from "node:crypto";

export const SIGN_IN_USER_ATTR = "data-bridge-signin-user";
export const SIGN_IN_PASS_ATTR = "data-bridge-signin-pass";
export const SIGN_IN_SUBMIT_ATTR = "data-bridge-signin-submit";
export const SIGN_IN_FORM_ATTR = "data-bridge-signin-form";

const SIGN_IN_MARKER_ATTRS = [
  SIGN_IN_USER_ATTR,
  SIGN_IN_PASS_ATTR,
  SIGN_IN_SUBMIT_ATTR,
  SIGN_IN_FORM_ATTR,
] as const;

/** What the page script marked before handing off to agent-browser auth login. */
export type SignInMarkerMode = "submit" | "form" | "fields";

/** Like a password manager: one visible current-password field and the text field before it. */
const FIND_SIGN_IN_FORM = `
  const shown = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
  const inputs = [...document.querySelectorAll("input")].filter(shown);
  const passwords = inputs.filter((e) => (e.type === "password" || e.bridgePassword) && e.getAttribute("autocomplete") !== "new-password");
  const password = passwords.length === 1 ? passwords[0] : null;
  const before = password
    ? inputs.filter((e) => (e.type === "text" || e.type === "email") && e.form === password.form && (password.compareDocumentPosition(e) & 2)).reverse()
    : [];
  const editableBefore = before.filter((e) => !e.disabled && !e.readOnly);
  const candidates = editableBefore.length ? editableBefore : before;
  const username = candidates.find((e) => e.type === "email" || /username|email/.test(e.getAttribute("autocomplete") || "")) || candidates[0] || null;`;

const script = (result: string): string => `(() => {${FIND_SIGN_IN_FORM}\n  ${result}\n})()`;

const CLEAR_ALL_MARKERS = `for (const a of ${JSON.stringify(SIGN_IN_MARKER_ATTRS)}) for (const e of document.querySelectorAll("[" + a + "]")) e.removeAttribute(a);`;

/** An expression that is 1 on a page showing a sign-in form with both fields, else 0. */
export const SIGN_IN_FORM_PRESENT = script("return username && password ? 1 : 0;");
/** The form's address and its two field values, or null. Holds a password: log it nowhere. */
export const SIGN_IN_FORM_VALUES_SCRIPT = script(
  "if (!username || !password) return null; password.bridgePassword = true; return [location.href, username.value, password.value];",
);
/** The page's address, and whether it shows a sign-in form. */
export const SIGN_IN_PAGE_SCRIPT = `[location.href, ${SIGN_IN_FORM_PRESENT}]`;
/** Empties a password field that a refused sign-in left filled. */
export const CLEAR_PASSWORD_SCRIPT = script("if (password) password.value = ''; return 0;");

/** Random CSS identifier token for scoping one sign-in attempt's temporary DOM markers. */
export function createSignInMarkerToken(): string {
  return `b${randomBytes(8).toString("hex")}`;
}

/** Parses the fixed mode string returned by `markSignInFormScript`. */
export function parseSignInMarkerMode(output: string): SignInMarkerMode | undefined {
  const trimmed = output.trim();
  if (trimmed === "submit" || trimmed === "form" || trimmed === "fields") return trimmed;
  return undefined;
}

/** Marks the detected sign-in form's fields and safe submit controls with `token`. */
export function markSignInFormScript(token: string): string {
  const tok = JSON.stringify(token);
  return `(() => {${FIND_SIGN_IN_FORM}
  ${CLEAR_ALL_MARKERS}
  if (!username || !password) return null;
  const token = ${tok};
  const attr = (el, name) => Element.prototype.getAttribute.call(el, name);
  username.setAttribute("${SIGN_IN_USER_ATTR}", token);
  password.setAttribute("${SIGN_IN_PASS_ATTR}", token);
  const form = password.form;
  if (!form) return "fields";
  const submits = [...document.querySelectorAll("button, input")].filter((e) =>
    e.form === form && (
      (e.tagName === "BUTTON" && e.type === "submit")
      || (e.tagName === "INPUT" && (e.type === "submit" || e.type === "image"))
    )
  );
  if (!submits.length) {
    form.setAttribute("${SIGN_IN_FORM_ATTR}", token);
    return "form";
  }
  const resolveUrl = (raw) => {
    if (raw === null || !raw.trim()) return location.href;
    try { return new URL(raw, document.baseURI).href; } catch { return null; }
  };
  const formAction = resolveUrl(attr(form, "action"));
  const formMethod = (attr(form, "method") || "get").trim().toLowerCase();
  const formTarget = (attr(form, "target") || "").trim();
  const isAlternate = (e) => {
    const fa = attr(e, "formaction");
    if (fa !== null) {
      const btnAction = resolveUrl(fa);
      if (!btnAction || !formAction || btnAction !== formAction) return true;
    }
    const fm = attr(e, "formmethod");
    if (fm !== null && fm.trim().toLowerCase() !== formMethod) return true;
    const ft = attr(e, "formtarget");
    if (ft !== null && ft.trim() !== formTarget) return true;
    return false;
  };
  const defaultSubmits = submits.filter((e) => !isAlternate(e));
  const chosen = defaultSubmits.length ? defaultSubmits : submits;
  for (const e of chosen) e.setAttribute("${SIGN_IN_SUBMIT_ATTR}", token);
  return "submit";
})()`;
}

/** Removes temporary sign-in marker attributes for `token`, optionally emptying the password. */
export function clearSignInMarkersScript(token: string, clearPassword = false): string {
  const tok = JSON.stringify(token);
  const clearPass = clearPassword
    ? `for (const e of document.querySelectorAll("[${SIGN_IN_PASS_ATTR}=" + token + "]")) e.value = "";`
    : "";
  return `(() => {
  const token = ${tok};
  ${clearPass}
  for (const a of ${JSON.stringify(SIGN_IN_MARKER_ATTRS)}) {
    for (const e of document.querySelectorAll("[" + a + "=" + token + "]")) e.removeAttribute(a);
  }
  return 0;
})()`;
}

/** CLI flags scoping agent-browser auth login to the elements marked with `token`. */
export function buildSignInSelectorArgs(token: string, mode: SignInMarkerMode): string[] {
  const args = [
    "--username-selector", `[${SIGN_IN_USER_ATTR}=${token}]`,
    "--password-selector", `[${SIGN_IN_PASS_ATTR}=${token}]`,
  ];
  if (mode === "submit") {
    args.push("--submit-selector", `[${SIGN_IN_SUBMIT_ATTR}=${token}]`);
  } else if (mode === "form") {
    const scope = `[${SIGN_IN_FORM_ATTR}=${token}]`;
    args.push(
      "--submit-selector",
      `${scope} button[type=submit i]:not([form]), `
      + `${scope} input[type=submit i]:not([form]), `
      + `${scope} input[type=image i]:not([form]), `
      + `${scope} button:not([type]):not([form])`,
    );
  }
  return args;
}
