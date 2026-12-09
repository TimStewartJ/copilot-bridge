import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createReactDomHarness,
  findAllByTag,
  getReactProps,
  waitUntilAct,
  type ReactDomHarness,
} from "../../test-react-harness";
import { ApiError, type BrowserSavedLogin } from "../../api";
import { BrowserSignInSection } from "./BrowserSignInSection";

const apiMocks = vi.hoisted(() => ({
  fetchBrowserLogins: vi.fn(),
  removeBrowserLogin: vi.fn(),
  requestSignedInBrowserLiveTicket: vi.fn(),
}));

vi.mock("../../api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../api")>(),
  ...apiMocks,
}));

const store: BrowserSavedLogin = { id: "store", host: "store.example.com", username: "user@example.com", savedAt: "2026-09-08T16:00:00.000Z" };
const mail: BrowserSavedLogin = { id: "mail", host: "mail.example.com", username: "alex", savedAt: "2026-09-08T16:00:00.000Z" };

function findButton(root: any, text: string): any {
  const button = findAllByTag(root, "BUTTON")
    .find((candidate) => candidate.textContent?.trim() === text);
  if (!button) throw new Error(`Button not found: ${text}`);
  return button;
}

let harness: ReactDomHarness | undefined;

async function clickButton(text: string): Promise<void> {
  const button = findButton(harness!.dom.container, text);
  await harness!.act(async () => {
    await getReactProps(button)?.onClick?.();
  });
}

const text = () => harness!.dom.container.textContent ?? "";
const waitForText = (needle: string) => waitUntilAct(harness!.act, () => text().includes(needle));

async function renderSection(): Promise<void> {
  harness = await createReactDomHarness();
  await harness.render(createElement(BrowserSignInSection));
}

beforeEach(() => {
  // The server's refusal stands in for a browser: the view shows it and opens no connection.
  apiMocks.requestSignedInBrowserLiveTicket.mockRejectedValue(
    new ApiError("An agent is waiting for you in this browser (sign in to the store).", 409),
  );
  apiMocks.removeBrowserLogin.mockResolvedValue(undefined);
});

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
  vi.resetAllMocks();
});

describe("BrowserSignInSection", () => {
  it("opens the signed-in browser in a view of its own, and reads the logins again when it is closed", async () => {
    apiMocks.fetchBrowserLogins.mockResolvedValueOnce([]).mockResolvedValueOnce([store]);
    await renderSection();
    await waitForText("None yet.");
    const viewTitles = () => findAllByTag(harness!.dom.container, "H2").map((heading) => heading.textContent);
    expect(viewTitles()).not.toContain("Signed-in browser");

    await clickButton("Open");
    await waitForText("An agent is waiting for you in this browser");
    expect(viewTitles()).toContain("Signed-in browser");
    expect(getReactProps(findButton(harness!.dom.container, "Open"))?.disabled).toBe(true);

    await clickButton("Close");
    expect(viewTitles()).not.toContain("Signed-in browser");
    expect(text()).not.toContain("An agent is waiting for you in this browser");
    await waitForText("store.example.com");
    expect(getReactProps(findButton(harness!.dom.container, "Open"))?.disabled).toBe(false);
  });

  it("tells a list that could not be read apart from an empty one, and retries", async () => {
    apiMocks.fetchBrowserLogins.mockRejectedValueOnce(new Error("The login store is locked.")).mockResolvedValueOnce([]);
    await renderSection();
    await waitForText("The login store is locked.");
    expect(text()).not.toContain("None yet.");

    await clickButton("Retry");
    await waitForText("None yet.");
    expect(text()).not.toContain("The login store is locked.");
  });

  it("keeps a removed login gone when a list requested before the removal arrives later", async () => {
    let resolveStale: (logins: BrowserSavedLogin[]) => void = () => undefined;
    apiMocks.fetchBrowserLogins
      .mockResolvedValueOnce([store, mail])
      .mockReturnValueOnce(new Promise<BrowserSavedLogin[]>((resolve) => { resolveStale = resolve; }))
      .mockResolvedValueOnce([mail]);
    await renderSection();
    await waitForText("store.example.com");
    await clickButton("Open");
    await clickButton("Close");

    await clickButton("Remove");
    expect(apiMocks.removeBrowserLogin).toHaveBeenCalledWith("store");
    await waitForText("The login for store.example.com was removed.");
    await harness!.act(async () => { resolveStale([store, mail]); });

    expect(findAllByTag(harness!.dom.container, "LI").map((item) => item.textContent)).toEqual([
      expect.stringContaining("mail.example.com"),
    ]);
  });
});
