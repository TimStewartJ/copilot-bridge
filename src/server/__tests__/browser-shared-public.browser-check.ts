// Agents sharing one public browser, against a real one. Run with `npm run check:browser`.

import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { BrowserCommand } from "../agent-browser.js";
import type { BrowserBrokerLease } from "../browser-broker.js";
import type { BrowserSessionRecord } from "../browser-session-store.js";

vi.unmock("../browser-launch-host.js");
vi.unmock("../agent-browser-command.js");
vi.unmock("../browser-tab-filter.js");

const { ab, shutdownBridgeBrowser } = await import("../agent-browser.js");
const { BrowserBroker } = await import("../browser-broker.js");
const { BrowserSessionStore, sessionLease } = await import("../browser-session-store.js");
const { saveDownload } = await import("../browser-download.js");
const { CdpConnection, localDevToolsUrl } = await import("../browser-devtools.js");
const { FileChooserWatch } = await import("../browser-upload.js");

const OWNER = "chat-1";
const page = (name: string): string => `<title>${name}</title>
  <input id="text"><input type="file" id="file"><a id="download" href="/download-${name}">d</a>
  <button id="visit" onclick="document.cookie='${name}=1;path=/;max-age=9999'">v</button>
  <a id="blank" target="_blank" href="/popup-${name}">p</a>
  <a id="noopener" target="_blank" rel="noopener noreferrer" href="/popup-${name}">n</a>
  <button id="bare" onclick="window.open('/popup-${name}','_blank','noopener')">b</button>
  <button id="small" onclick="window.open('/popup-${name}','p','width=400,height=300')">s</button>
  <button id="confirm" onclick="document.title='answer '+confirm('${name}?')">c</button>
  <button id="close" onclick="window.close()">x</button>`;
const site = createServer((request, response) => {
  const name = (request.url ?? "").slice(1);
  if (name.startsWith("download-")) response.setHeader("content-disposition", `attachment; filename="${name}.txt"`);
  else response.setHeader("content-type", "text/html");
  response.end(name.startsWith("download-") ? name : page(name));
});

let copilotHome: string;
let broker: InstanceType<typeof BrowserBroker>;
let sessions: InstanceType<typeof BrowserSessionStore>;
let address: string;

beforeEach(async () => {
  copilotHome = await mkdtemp(join(tmpdir(), "bridge-shared-check-"));
  broker = new BrowserBroker({ copilotHome });
  sessions = new BrowserSessionStore({ browserBroker: broker });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  address = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await sessions.closeAll();
  await broker.shutdownPublic();
  site.closeAllConnections();
  await new Promise((resolve) => site.close(resolve));
  await rm(copilotHome, { recursive: true, force: true, maxRetries: 5 });
});

async function command(lease: BrowserBrokerLease, ...args: BrowserCommand): Promise<Record<string, unknown>> {
  const result = await ab(args, undefined, { browserTarget: lease.browserTarget });
  if (!result.ok) throw new Error(`${args.join(" ")}: ${result.output}`);
  return result.data ?? {};
}

const evaluate = async (lease: BrowserBrokerLease, script: string): Promise<unknown> =>
  (await command(lease, "eval", script)).result;
const title = async (lease: BrowserBrokerLease): Promise<unknown> => (await command(lease, "get", "title")).title;
const tabUrls = async (lease: BrowserBrokerLease): Promise<string[]> =>
  ((await command(lease, "tab", "list")).tabs as Array<{ url: string }>).map(({ url }) => url.replace(address, ""));

/** The browser itself, as no agent ever gets it. */
function host(session: BrowserSessionRecord): BrowserBrokerLease {
  const instance = createHash("sha1").update(copilotHome).digest("hex").slice(0, 8);
  const { attachedTo: _attachedTo, ...target } = session.browserTarget;
  return { context: "public", browserTarget: { ...target, sessionName: `copilot-bridge-public-${instance}-1` } };
}

function onSession<T>(session: BrowserSessionRecord, fn: (lease: BrowserBrokerLease) => Promise<T>): Promise<T> {
  const lease = sessionLease(session);
  return broker.withTarget(lease, { toolName: "check", browserOpId: "check" }, fn);
}

async function openSession(name: string, options?: { separate?: boolean }): Promise<BrowserSessionRecord> {
  const session = await sessions.createSession(OWNER, "public", undefined, options);
  await onSession(session, (lease) => command(lease, "open", `${address}/${name}`));
  return session;
}

it("keeps agents that type at the same time apart, while they share cookies", async () => {
  const names = ["one", "two", "three"];
  const all = await Promise.all(names.map((name) => openSession(name)));

  for (let round = 0; round < 5; round++) {
    const read = await Promise.all(all.map((session, index) => onSession(session, async (lease) => {
      await command(lease, "open", `${address}/${names[index]}`);
      await command(lease, "click", "#text");
      await command(lease, "keyboard", "type", `${names[index]}-${round}`);
      return evaluate(lease, "[document.title, document.querySelector('#text').value, document.visibilityState].join()");
    })));
    expect(read).toEqual(names.map((name) => `${name},${name}-${round},visible`));
  }

  await onSession(all[0], (lease) => command(lease, "click", "#visit"));
  await expect(onSession(all[1], (lease) => evaluate(lease, "document.cookie"))).resolves.toContain("one=1");
  // A one-off call is still the same visitor once the Bridge has restarted.
  await sessions.closeAll();
  await broker.shutdownPublic();
  broker = new BrowserBroker({ copilotHome });
  const later = await broker.withEphemeralContext("public", { toolName: "check", browserOpId: "later" }, async (lease) => {
    await command(lease, "open", `${address}/later`);
    return evaluate(lease, "document.cookie");
  });
  expect(later).toContain("one=1");
  await expect(broker.getPublicProfileStats()).resolves.toEqual({ profiles: 1, inUse: 1 });
});

it("follows an agent's popups and returns from them, unseen by the others", async () => {
  const one = await openSession("one");
  const two = await openSession("two");

  for (const opener of ["#blank", "#noopener", "#bare", "#small"]) {
    await onSession(one, (lease) => command(lease, "click", opener));
    await vi.waitFor(async () => expect(await onSession(one, title)).toBe("popup-one"));
    await expect(onSession(two, tabUrls)).resolves.toEqual(["/two"]);
    await onSession(one, (lease) => command(lease, opener === "#small" ? "click" : "tab", opener === "#small" ? "#close" : "close"));
    await vi.waitFor(async () => expect(await onSession(one, title)).toBe("one"));
  }

  await onSession(one, (lease) => command(lease, "click", "#confirm"));
  await expect(onSession(two, title)).resolves.toBe("two");
  await expect(onSession(two, (lease) => command(lease, "dialog", "status"))).resolves.toMatchObject({ hasDialog: false });
  await onSession(one, (lease) => command(lease, "dialog", "accept"));
  await expect(onSession(one, title)).resolves.toBe("answer true");
});

it("closes an agent's tabs with its session and leaves the others working", async () => {
  const one = await openSession("one");
  const two = await openSession("two");
  await onSession(one, (lease) => command(lease, "click", "#blank"));
  await onSession(one, (lease) => command(lease, "tab", "new", `${address}/more`));

  await sessions.closeSession(one.id, OWNER);

  await expect(onSession(two, title)).resolves.toBe("two");
  await expect(tabUrls(host(two))).resolves.toEqual(["about:blank", "/two"]);
  await expect(onSession(two, (lease) => command(lease, "cookies", "clear"))).rejects.toThrow("shared with other agents");
});

it("gives each agent its own file choosers and downloads", async () => {
  const [one, two] = [await openSession("one"), await openSession("two")];
  const choosers: string[] = [];
  const watches = await Promise.all([one, two].map(async (session, index) => {
    const { cdpUrl } = await onSession(session, (lease) => command(lease, "get", "cdp-url"));
    return FileChooserWatch.open(localDevToolsUrl(cdpUrl)!, { onChooser: () => choosers.push(["one", "two"][index]) });
  }));
  await onSession(one, (lease) => command(lease, "click", "#file"));
  await vi.waitFor(() => expect(choosers).toEqual(["one"]));
  await Promise.all(watches.map((watch) => watch.close()));
  const { cdpUrl } = await onSession(two, (lease) => command(lease, "get", "cdp-url"));
  const client = await CdpConnection.open(localDevToolsUrl(cdpUrl)!, 5_000);
  const attached: unknown[] = [];
  client.onEvent = ({ params }) => attached.push((params?.targetInfo as { url?: string } | undefined)?.url);
  await client.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  client.close();
  expect(attached).toEqual([`${address}/two`]);

  const saved = await Promise.all([one, two].map((session, index) => onSession(session, async (lease) => {
    const file = join(copilotHome, `folder-${index}`, "saved.txt");
    const result = await saveDownload(["#download", file], undefined, { browserTarget: lease.browserTarget });
    return result.ok ? readFile(file, "utf-8") : result.output;
  })));
  expect(saved).toEqual(["download-one", "download-two"]);
});

it("starts again after the browser is killed, and says what became of the open sessions", async () => {
  const before = await openSession("one");
  await shutdownBridgeBrowser(host(before).browserTarget);

  await vi.waitFor(async () => {
    await expect(onSession(before, title)).rejects.toThrow("Start a new browser session");
  });
  const after = await openSession("two");
  await expect(onSession(after, title)).resolves.toBe("two");
  await sessions.closeSession(before.id, OWNER);
  await expect(onSession(after, title)).resolves.toBe("two");
});

it("gives a separate session a blank profile and deletes it afterwards", async () => {
  const shared = await openSession("one");
  await onSession(shared, (lease) => command(lease, "click", "#visit"));
  const separate = await openSession("two", { separate: true });

  await expect(onSession(separate, (lease) => evaluate(lease, "document.cookie"))).resolves.toBe("");
  await sessions.closeSession(separate.id, OWNER);
  await expect(readdir(join(copilotHome, "browser-separate"))).resolves.toEqual([]);
  await expect(onSession(shared, title)).resolves.toBe("one");
});
