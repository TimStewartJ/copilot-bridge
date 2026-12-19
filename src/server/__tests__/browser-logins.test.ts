import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { BrowserLiveLoginMessage } from "../../shared/browser-live.js";
import type { BrowserTarget } from "../agent-browser.js";
import { LoginWatch, parseSignInForm } from "../browser-login-watch.js";
import { BrowserLogins, loginHost, type BrowserLoginVault, type SignInForm } from "../browser-logins.js";
import {
  buildSignInSelectorArgs,
  clearSignInMarkersScript,
  markSignInFormScript,
  parseSignInMarkerMode,
  SIGN_IN_FORM_ATTR,
  SIGN_IN_PASS_ATTR,
  SIGN_IN_SUBMIT_ATTR,
  SIGN_IN_USER_ATTR,
} from "../browser-sign-in-form.js";
import { makeTestDir } from "./helpers.js";

const TARGET: BrowserTarget = { sessionName: "test-browser", profileDir: "profile" };
const FORM: SignInForm = { url: "https://accounts.example.com/login?state=one-time", username: "alex@example.com", password: "correct horse" };

function fakeVault(overrides: Partial<BrowserLoginVault> = {}) {
  const kept = new Map<string, SignInForm>();
  const vault: BrowserLoginVault = {
    save: vi.fn(async (id, form) => {
      kept.set(id, form);
      return { ok: true, output: "" };
    }),
    signIn: vi.fn(async (id) => (kept.has(id) ? { ok: true, output: "" } : { ok: false, output: `Auth profile '${id}' not found` })),
    remove: vi.fn(async (id) => (kept.delete(id) ? { ok: true, output: "" } : { ok: false, output: `Auth profile '${id}' not found` })),
    ...overrides,
  };
  return { vault, kept };
}

function createLogins(overrides: Partial<BrowserLoginVault> = {}, dir = makeTestDir("browser-logins")) {
  const { vault, kept } = fakeVault(overrides);
  const file = join(dir, "browser-logins.json");
  return { logins: new BrowserLogins({ file, scope: dir, vault }), vault, kept, file, dir };
}

describe("BrowserLogins", () => {
  it("keeps a login for the site of the page it was typed on, without the password in its list", async () => {
    const { logins, kept, file } = createLogins();

    const login = await logins.save(FORM, TARGET);

    expect(login).toMatchObject({ origin: "https://accounts.example.com", username: "alex@example.com" });
    expect(loginHost(login!)).toBe("accounts.example.com");
    expect(login!.id).toMatch(/^bridge-[0-9a-f]{8}-[0-9a-f]{16}$/);
    // The vault gets the password and the site, not an address that held one-time values.
    expect(kept.get(login!.id)).toEqual({ ...FORM, url: "https://accounts.example.com/" });
    const written = await readFile(file, "utf-8");
    expect(written).not.toContain(FORM.password);
    expect(JSON.parse(written)).toEqual([login]);
    expect(await logins.forPage("https://accounts.example.com/other/page")).toEqual(login);
    expect(await logins.forPage("https://www.example.com/")).toBeUndefined();
    expect(await logins.forPage("not an address")).toBeUndefined();

    await logins.markFailed(login!.id);
    expect((await logins.list())[0].failedAt).toBeTruthy();

    const second = await logins.save({ ...FORM, username: "other@example.com", password: "new" }, TARGET);

    expect(second!.id).toBe(login!.id);
    expect(await logins.list()).toEqual([second]);
    expect(second!.failedAt).toBeUndefined();
  });

  it("lists what an earlier run kept, and only this Bridge's logins", async () => {
    const first = createLogins();
    const login = await first.logins.save(FORM, TARGET);
    const stored = JSON.parse(await readFile(first.file, "utf-8")) as unknown[];
    await writeFile(first.file, JSON.stringify([...stored, { id: "bridge-other-1", origin: "https://x.example", username: "u", savedAt: "now" }, "junk"]));

    const again = createLogins({}, first.dir);

    expect(await again.logins.list()).toEqual([login]);
  });

  it("keeps nothing when the vault does not take it, or when there is nothing to sign in with", async () => {
    const { logins } = createLogins({ save: async () => ({ ok: false, output: "no" }) });

    expect(await logins.save(FORM, TARGET)).toBeUndefined();
    expect(await logins.save({ ...FORM, url: "file:///etc/passwd" }, TARGET)).toBeUndefined();
    expect(await logins.save({ ...FORM, password: "" }, TARGET)).toBeUndefined();
    expect(await logins.list()).toEqual([]);
  });

  it("treats a list it cannot read as empty, and writes it anew on the next save", async () => {
    const { logins, file } = createLogins();
    await writeFile(file, "{ not json");

    expect(await logins.list()).toEqual([]);
    const login = await logins.save(FORM, TARGET);
    expect(JSON.parse(await readFile(file, "utf-8"))).toEqual([login]);
  });

  it("removes a login, also one the vault no longer has, and nothing it does not list", async () => {
    const { logins, kept, vault } = createLogins();
    const login = await logins.save(FORM, TARGET);
    kept.clear();

    expect(await logins.remove("bridge-someone-elses", { browserTarget: TARGET })).toBe(false);
    expect(vault.remove).not.toHaveBeenCalled();
    expect(await logins.remove(login!.id, { browserTarget: TARGET })).toBe(true);
    expect(await logins.list()).toEqual([]);
  });

  it("keeps a login the vault failed to remove", async () => {
    const { logins } = createLogins({ remove: async () => ({ ok: false, output: "daemon did not answer" }) });
    const login = await logins.save(FORM, TARGET);

    expect(await logins.remove(login!.id, { browserTarget: TARGET })).toBe(false);
    expect(await logins.list()).toEqual([login]);
  });
});

describe("parseSignInForm", () => {
  it("reads what the page script returns and nothing else", () => {
    expect(parseSignInForm(JSON.stringify([FORM.url, FORM.username, FORM.password]))).toEqual(FORM);
    expect(parseSignInForm("null")).toBeUndefined();
    expect(parseSignInForm(JSON.stringify([1280, 720, FORM.url, "title"]))).toBeUndefined();
    expect(parseSignInForm("{ broken")).toBeUndefined();
  });
});

describe("LoginWatch", () => {
  function createWatch(overrides: Partial<BrowserLoginVault> = {}) {
    const { logins, vault } = createLogins(overrides);
    const watch = new LoginWatch(logins, async () => undefined);
    const told: BrowserLiveLoginMessage[] = [];
    watch.watch((message) => told.push(message));
    const reads = (...forms: Array<SignInForm | undefined>) => {
      const read = vi.fn(async () => (forms.length > 1 ? forms.shift() : forms[0]));
      return read;
    };
    return { watch, logins, vault, told, reads, last: () => told[told.length - 1] };
  }

  it("offers what was typed, once two reads of the form agree", async () => {
    const { watch, reads, logins, told, last } = createWatch();
    // The first read overtook the last characters on their way to the page.
    const read = reads({ ...FORM, password: "correct ho" }, FORM, FORM);
    watch.keyPressed();

    await watch.submitting(read);

    expect(read).toHaveBeenCalledTimes(3);
    expect(last()).toEqual({ type: "login", state: "save", host: "accounts.example.com", username: "alex@example.com" });
    expect(JSON.stringify(last())).not.toContain("correct");

    await watch.save(TARGET);

    expect(last()).toEqual({ type: "login", state: "saved", host: "accounts.example.com", username: "alex@example.com" });
    expect(await logins.list()).toHaveLength(1);
    watch.dismiss();
    expect(last()).toEqual({ type: "login", state: "none" });
    const before = told.length;
    watch.keyPressed();
    await watch.submitting(reads(FORM));
    expect(told).toHaveLength(before);
  });

  it("offers nothing for a form with an empty field or no form at all", async () => {
    const { watch, reads, told } = createWatch();
    for (const form of [undefined, { ...FORM, password: "" }, { ...FORM, username: "" }]) {
      watch.keyPressed();
      await watch.submitting(reads(form));
    }
    expect(told).toEqual([]);
  });

  it("offers a kept sign-in again once it was removed or the site refused it", async () => {
    const { watch, reads, logins, last } = createWatch();
    watch.keyPressed();
    await watch.submitting(reads(FORM));
    await watch.save(TARGET);
    watch.dismiss();
    const login = (await logins.list())[0];

    await logins.markFailed(login.id);
    watch.keyPressed();
    await watch.submitting(reads(FORM));
    expect(last()).toMatchObject({ state: "save", replaces: true });
    await watch.save(TARGET);
    watch.dismiss();

    await logins.remove(login.id, { browserTarget: TARGET });
    watch.keyPressed();
    await watch.submitting(reads(FORM));
    expect(last()).toEqual({ type: "login", state: "save", host: "accounts.example.com", username: "alex@example.com" });
  });

  it("offers to update when another password is typed for a saved site", async () => {
    const { watch, reads, last } = createWatch();
    watch.keyPressed();
    await watch.submitting(reads(FORM));
    await watch.save(TARGET);

    watch.keyPressed();
    await watch.submitting(reads({ ...FORM, password: "changed" }));

    expect(last()).toMatchObject({ state: "save", replaces: true });
  });

  it("keeps the offer and says that saving failed, each time it is tried", async () => {
    const { watch, reads, told, last } = createWatch({ save: async () => ({ ok: false, output: "no" }) });
    watch.keyPressed();
    await watch.submitting(reads(FORM));

    await watch.save(TARGET);
    expect(last()).toMatchObject({ state: "save", failed: true });
    // The view waits for an answer to every request, also one that changes nothing.
    const before = told.length;
    await watch.save(TARGET);
    expect(told).toHaveLength(before + 1);
    expect(last()).toMatchObject({ state: "save", failed: true });
  });

  it("forgets a declined offer and one the person walked away from", async () => {
    const { watch, reads, last, told } = createWatch();
    watch.keyPressed();
    await watch.submitting(reads(FORM));
    const later: BrowserLiveLoginMessage[] = [];
    const stop = watch.watch((message) => later.push(message));
    expect(later).toEqual([{ type: "login", state: "save", host: "accounts.example.com", username: "alex@example.com" }]);
    stop();
    watch.dismiss();
    expect(last()).toEqual({ type: "login", state: "none" });
    expect(later).toHaveLength(1);
    const before = told.length;
    watch.keyPressed();
    await watch.submitting(reads(FORM));
    expect(told).toHaveLength(before);
    // "Not now" covers this visit only: after the page moves on, the sign-in is offered again.
    await watch.pageRead("https://accounts.example.com/home", false);
    watch.keyPressed();
    await watch.submitting(reads(FORM));
    expect(last()).toMatchObject({ state: "save" });
    watch.dismiss();

    watch.keyPressed();
    await watch.submitting(reads({ ...FORM, password: "second try" }));
    expect(last()).toMatchObject({ state: "save" });
    watch.left();
    expect(last()).toEqual({ type: "login", state: "none" });
    await watch.save(TARGET);
    expect(last()).toEqual({ type: "login", state: "none" });
  });

  it("does not offer to sign in with a login the site refused", async () => {
    const { watch, logins, told } = createWatch();
    const login = await logins.save(FORM, TARGET);
    await logins.markFailed(login!.id);

    await watch.pageRead("https://accounts.example.com/login", true);

    expect(told).toEqual([]);
  });

  it("offers to sign in on a page that shows the form of a saved login, and reports a fill that failed", async () => {
    const { watch, logins, vault, told, last } = createWatch();
    const login = await logins.save(FORM, TARGET);

    await watch.pageRead("https://accounts.example.com/login", true);
    expect(last()).toEqual({ type: "login", state: "fill", host: "accounts.example.com", username: "alex@example.com" });

    const before = told.length;
    await watch.fill({ browserTarget: TARGET });
    expect(vault.signIn).toHaveBeenCalledWith(login!.id, { browserTarget: TARGET });
    // The view hears that its request was carried out, though what it offers is unchanged.
    expect(told).toHaveLength(before + 1);

    vi.mocked(vault.signIn).mockResolvedValueOnce({ ok: false, output: "Timed out waiting for username field" });
    await watch.fill({ browserTarget: TARGET });
    expect(last()).toMatchObject({ state: "fill", failed: true });

    await watch.pageRead("https://accounts.example.com/home", false);
    expect(last()).toEqual({ type: "login", state: "none" });
    await watch.pageRead("https://other.example.com/login", true);
    expect(last()).toEqual({ type: "login", state: "none" });
  });

});

describe("sign-in form selector scripts", () => {
  interface StubNode {
    id: string;
    tagName: "FORM" | "INPUT" | "BUTTON";
    type?: string;
    form: StubNode | null;
    value: string;
    disabled: boolean;
    readOnly: boolean;
    offsetWidth: number;
    offsetHeight: number;
    attrs: Map<string, string>;
    order: number;
    getClientRects: () => unknown[];
    getAttribute: (name: string) => string | null;
    setAttribute: (name: string, val: string) => void;
    removeAttribute: (name: string) => void;
    compareDocumentPosition: (other: StubNode) => number;
  }

  function createDom(options: { href?: string; baseURI?: string } = {}) {
    const nodes: StubNode[] = [];
    const href = options.href ?? "https://accounts.example.com/login";
    const baseURI = options.baseURI ?? href;

    const add = (
      tagName: StubNode["tagName"],
      id: string,
      props: {
        type?: string;
        form?: StubNode | null;
        value?: string;
        disabled?: boolean;
        readOnly?: boolean;
        hidden?: boolean;
        attrs?: Record<string, string>;
      } = {},
    ): StubNode => {
      const attrs = new Map(Object.entries(props.attrs ?? {}));
      const node: StubNode = {
        id,
        tagName,
        type: props.type ?? (tagName === "BUTTON" ? "submit" : undefined),
        form: props.form ?? null,
        value: props.value ?? "",
        disabled: props.disabled ?? false,
        readOnly: props.readOnly ?? false,
        offsetWidth: props.hidden ? 0 : 120,
        offsetHeight: props.hidden ? 0 : 32,
        attrs,
        order: nodes.length,
        getClientRects: () => (props.hidden ? [] : [{}]),
        getAttribute: (name) => attrs.get(name) ?? null,
        setAttribute: (name, val) => { attrs.set(name, val); },
        removeAttribute: (name) => { attrs.delete(name); },
        // Node.DOCUMENT_POSITION_PRECEDING === 2 when `other` precedes `node`.
        compareDocumentPosition: (other) => (other.order < node.order ? 2 : 4),
      };
      nodes.push(node);
      return node;
    };

    const documentStub = {
      baseURI,
      querySelectorAll(selector: string): StubNode[] {
        if (selector === "input") return nodes.filter((n) => n.tagName === "INPUT");
        if (selector === "button, input") return nodes.filter((n) => n.tagName === "BUTTON" || n.tagName === "INPUT");
        const attrMatch = /^\[([a-z0-9-]+)(?:=([a-z0-9-]+))?\]$/i.exec(selector);
        if (attrMatch) {
          const [, name, value] = attrMatch;
          return nodes.filter((n) => (value === undefined ? n.attrs.has(name) : n.attrs.get(name) === value));
        }
        throw new Error(`Unexpected selector in stub: ${selector}`);
      },
    };
    const elementStub = {
      prototype: {
        getAttribute(this: StubNode, name: string): string | null {
          return this.attrs.get(name) ?? null;
        },
      },
    };
    const run = (code: string): unknown => new Function("document", "location", "Element", `return ${code}`)(
      documentStub,
      { href },
      elementStub,
    );
    return { add, run, nodes };
  }

  it("scopes combined login and signup pages to the login form and skips alternate formaction submits", () => {
    const dom = createDom();
    const loginForm = dom.add("FORM", "loginform", { attrs: { action: "https://accounts.example.com/login", method: "POST" } });
    const handle = dom.add("INPUT", "inputEmailHandle", { type: "text", form: loginForm });
    const password = dom.add("INPUT", "inputPassword", { type: "password", form: loginForm });
    const onetime = dom.add("BUTTON", "onetime", {
      type: "submit",
      form: loginForm,
      attrs: { formmethod: "post", formaction: "https://accounts.example.com/login/onetime" },
    });
    const loginBtn = dom.add("BUTTON", "login", { type: "submit", form: loginForm });
    const signupForm = dom.add("FORM", "signupform", { attrs: { action: "https://accounts.example.com/signup", method: "POST" } });
    const signupEmail = dom.add("INPUT", "emailAddress", { type: "email", form: signupForm });
    const createBtn = dom.add("BUTTON", "create", { type: "submit", form: signupForm });

    const mode = dom.run(markSignInFormScript("btok1"));

    expect(mode).toBe("submit");
    expect(handle.getAttribute(SIGN_IN_USER_ATTR)).toBe("btok1");
    expect(password.getAttribute(SIGN_IN_PASS_ATTR)).toBe("btok1");
    expect(loginBtn.getAttribute(SIGN_IN_SUBMIT_ATTR)).toBe("btok1");
    expect(onetime.getAttribute(SIGN_IN_SUBMIT_ATTR)).toBeNull();
    expect(signupEmail.getAttribute(SIGN_IN_USER_ATTR)).toBeNull();
    expect(createBtn.getAttribute(SIGN_IN_SUBMIT_ATTR)).toBeNull();
    expect(buildSignInSelectorArgs("btok1", "submit")).toEqual([
      "--username-selector", `[${SIGN_IN_USER_ATTR}=btok1]`,
      "--password-selector", `[${SIGN_IN_PASS_ATTR}=btok1]`,
      "--submit-selector", `[${SIGN_IN_SUBMIT_ATTR}=btok1]`,
    ]);
  });

  it("marks all default submits so disabled state is evaluated dynamically after filling", () => {
    const dom = createDom();
    const form = dom.add("FORM", "loginform", { attrs: { action: "/login", method: "POST" } });
    dom.add("INPUT", "u", { type: "text", form });
    dom.add("INPUT", "p", { type: "password", form });
    const first = dom.add("BUTTON", "first", { type: "submit", form });
    const second = dom.add("BUTTON", "second", { type: "submit", form, disabled: true });

    expect(dom.run(markSignInFormScript("btok2"))).toBe("submit");
    expect(first.getAttribute(SIGN_IN_SUBMIT_ATTR)).toBe("btok2");
    expect(second.getAttribute(SIGN_IN_SUBMIT_ATTR)).toBe("btok2");
  });

  it("prefers hidden default submits over visible alternate formaction buttons, and falls back when none exist", () => {
    const dom = createDom({ href: "https://accounts.example.com/login", baseURI: "https://cdn.example.com/" });
    const form = dom.add("FORM", "loginform", { attrs: { action: "", method: "POST" } });
    // Simulate DOM clobbering where <input name="action"> shadows form.action.
    (form as unknown as Record<string, unknown>).action = { tagName: "INPUT" };
    dom.add("INPUT", "u", { type: "text", form });
    dom.add("INPUT", "p", { type: "password", form });
    const alt = dom.add("BUTTON", "alt", { type: "submit", form, attrs: { formaction: "https://accounts.example.com/magic" } });
    const hiddenDefault = dom.add("BUTTON", "login", { type: "submit", form, hidden: true, attrs: { formaction: "" } });

    expect(dom.run(markSignInFormScript("btok3"))).toBe("submit");
    expect(alt.getAttribute(SIGN_IN_SUBMIT_ATTR)).toBeNull();
    expect(hiddenDefault.getAttribute(SIGN_IN_SUBMIT_ATTR)).toBe("btok3");

    const onlyAltDom = createDom();
    const altForm = onlyAltDom.add("FORM", "f", { attrs: { action: "/login", method: "POST" } });
    onlyAltDom.add("INPUT", "u", { type: "email", form: altForm });
    onlyAltDom.add("INPUT", "p", { type: "password", form: altForm });
    const onlyBtn = onlyAltDom.add("BUTTON", "go", { type: "submit", form: altForm, attrs: { formaction: "/auth" } });

    expect(onlyAltDom.run(markSignInFormScript("btok4"))).toBe("submit");
    expect(onlyBtn.getAttribute(SIGN_IN_SUBMIT_ATTR)).toBe("btok4");
  });

  it("marks the enclosing form when it has no native submit controls yet", () => {
    const dom = createDom();
    const form = dom.add("FORM", "spaForm");
    dom.add("INPUT", "u", { type: "email", form });
    dom.add("INPUT", "p", { type: "password", form });
    dom.add("BUTTON", "jsOnly", { type: "button", form });

    expect(dom.run(markSignInFormScript("btok5"))).toBe("form");
    expect(form.getAttribute(SIGN_IN_FORM_ATTR)).toBe("btok5");
    const args = buildSignInSelectorArgs("btok5", "form");
    expect(args[5]).toContain(`[${SIGN_IN_FORM_ATTR}=btok5] button[type=submit i]:not([form])`);
    expect(args[5]).toContain(`[${SIGN_IN_FORM_ATTR}=btok5] button:not([type]):not([form])`);
  });

  it("handles no-form layouts without matching inputs in other forms or readonly decoys, and omits --submit-selector", () => {
    const dom = createDom();
    const headerForm = dom.add("FORM", "search");
    const searchInput = dom.add("INPUT", "q", { type: "email", form: headerForm });
    const decoy = dom.add("INPUT", "decoy", { type: "email", readOnly: true });
    const username = dom.add("INPUT", "u", { type: "text" });
    const password = dom.add("INPUT", "p", { type: "password" });

    expect(dom.run(markSignInFormScript("btok6"))).toBe("fields");
    expect(searchInput.getAttribute(SIGN_IN_USER_ATTR)).toBeNull();
    expect(decoy.getAttribute(SIGN_IN_USER_ATTR)).toBeNull();
    expect(username.getAttribute(SIGN_IN_USER_ATTR)).toBe("btok6");
    expect(password.getAttribute(SIGN_IN_PASS_ATTR)).toBe("btok6");
    expect(buildSignInSelectorArgs("btok6", "fields")).toEqual([
      "--username-selector", `[${SIGN_IN_USER_ATTR}=btok6]`,
      "--password-selector", `[${SIGN_IN_PASS_ATTR}=btok6]`,
    ]);
  });

  it("cleans attempt-scoped markers and empties only the marked password field on failure", () => {
    const dom = createDom();
    const form = dom.add("FORM", "f");
    const user = dom.add("INPUT", "u", { type: "text", form });
    const pass = dom.add("INPUT", "p", { type: "password", form, value: "filled-secret" });
    const submit = dom.add("BUTTON", "s", { type: "submit", form });
    user.setAttribute(SIGN_IN_USER_ATTR, "bstale");

    expect(dom.run(markSignInFormScript("btok7"))).toBe("submit");
    expect(user.getAttribute(SIGN_IN_USER_ATTR)).toBe("btok7");

    dom.run(clearSignInMarkersScript("bother", true));
    expect(pass.value).toBe("filled-secret");
    expect(user.getAttribute(SIGN_IN_USER_ATTR)).toBe("btok7");

    dom.run(clearSignInMarkersScript("btok7", false));
    expect(pass.value).toBe("filled-secret");
    expect(user.getAttribute(SIGN_IN_USER_ATTR)).toBeNull();
    expect(pass.getAttribute(SIGN_IN_PASS_ATTR)).toBeNull();
    expect(submit.getAttribute(SIGN_IN_SUBMIT_ATTR)).toBeNull();

    dom.run(markSignInFormScript("btok8"));
    dom.run(clearSignInMarkersScript("btok8", true));
    expect(pass.value).toBe("");
    expect(pass.getAttribute(SIGN_IN_PASS_ATTR)).toBeNull();
    expect(parseSignInMarkerMode("submit")).toBe("submit");
    expect(parseSignInMarkerMode("null")).toBeUndefined();
  });
});
