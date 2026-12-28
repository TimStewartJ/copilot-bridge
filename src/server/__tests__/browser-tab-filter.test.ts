import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

import { CdpConnection, type CdpMessage } from "../browser-devtools.js";
import type { SharedBrowserTabs as Tabs, SharedTabGroup } from "../browser-tab-filter.js";

vi.unmock("../browser-tab-filter.js");
const { SharedBrowserTabs } = await import("../browser-tab-filter.js");

interface Target {
  targetId: string;
  type: string;
  openerId?: string;
}

/** Chrome's DevTools endpoint: every connection hears of every tab, as with discovery on. */
class FakeChrome {
  readonly server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  readonly requests: CdpMessage[] = [];
  readonly targets: Target[] = [{ targetId: "first", type: "page" }];

  constructor() {
    this.server.on("connection", (socket) => socket.on("message", (data) => {
      const request = JSON.parse(data.toString()) as CdpMessage;
      this.requests.push(request);
      const { id, sessionId } = request;
      socket.send(JSON.stringify({ id, result: this.answer(request), ...(sessionId ? { sessionId } : {}) }));
    }));
  }

  get url(): string {
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}/devtools/browser/fake`;
  }

  private answer({ method, params }: CdpMessage): Record<string, unknown> {
    if (method === "Target.getTargets") return { targetInfos: this.targets };
    if (method === "Browser.getWindowForTarget") return { bounds: { width: 1200, height: 800 } };
    if (method !== "Target.createTarget") return {};
    // Chrome announces a tab before it answers the command that opened it.
    const targetId = String(params?.url);
    this.announce({ targetId, type: "page" });
    return { targetId };
  }

  announce(target: Target): void {
    this.targets.push(target);
    this.event("Target.targetCreated", { targetInfo: target });
  }

  event(method: string, params: Record<string, unknown>, sessionId?: string): void {
    for (const client of this.server.clients) {
      client.send(JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) }));
    }
  }

  sent(method: string): Array<Record<string, unknown> | undefined> {
    return this.requests.filter((request) => request.method === method).map((request) => request.params);
  }
}

interface Agent {
  group: SharedTabGroup;
  connection: CdpConnection;
  events: CdpMessage[];
}

let chrome: FakeChrome;
let tabs: Tabs;

/** An agent with its own tabs, connected the way agent-browser connects. */
async function connectAgent(...urls: string[]): Promise<Agent> {
  const group = tabs.createGroup();
  const connection = await CdpConnection.open(group.url, 5_000);
  const events: CdpMessage[] = [];
  connection.onEvent = (message) => events.push(message);
  for (const url of urls) await connection.send("Target.createTarget", { url });
  return { group, connection, events };
}

/** Resolves once everything Chrome sent an agent before has reached it. */
const settled = (agent: Agent) => agent.connection.send("Browser.getVersion");

const announcedTo = async (agent: Agent): Promise<unknown[]> => {
  await settled(agent);
  return agent.events.filter(({ method }) => method === "Target.targetCreated")
    .map(({ params }) => (params?.targetInfo as Target).targetId);
};

const targetsOf = async (agent: Agent): Promise<string[]> =>
  ((await agent.connection.send("Target.getTargets")).targetInfos as Target[]).map(({ targetId }) => targetId);

beforeEach(async () => {
  chrome = new FakeChrome();
  await once(chrome.server, "listening");
  tabs = await SharedBrowserTabs.open(chrome.url);
});

afterEach(async () => {
  tabs.close();
  for (const client of chrome.server.clients) client.terminate();
  await new Promise((resolve) => chrome.server.close(resolve));
});

describe("SharedBrowserTabs", () => {
  it("shows an agent its own tabs alone, a new one included that Chrome announced before it answered", async () => {
    const one = await connectAgent("tab-1");
    const two = await connectAgent("tab-2");

    await expect(announcedTo(one)).resolves.toEqual(["tab-1"]);
    await expect(announcedTo(two)).resolves.toEqual(["tab-2"]);
    await expect(targetsOf(one)).resolves.toEqual(["tab-1"]);
    await expect(targetsOf(two)).resolves.toEqual(["tab-2"]);
    // Each in a window of its own, of the first window's size.
    expect(chrome.sent("Target.createTarget")[0]).toEqual({ url: "tab-1", newWindow: true, width: 1200, height: 800 });
  });

  it("refuses commands on another agent's tab, and those that act on the whole browser", async () => {
    const one = await connectAgent("tab-1");
    const two = await connectAgent("tab-2");

    await expect(two.connection.send("Target.attachToTarget", { targetId: "tab-1" })).rejects.toThrow("No target with given id found");
    await expect(one.connection.send("Storage.clearCookies")).rejects.toThrow("shared with other agents");
    // A page's connection can clear the whole browser too.
    const pageAnswer = new Promise<CdpMessage>((resolve) => {
      const socket = new WebSocket(one.group.url);
      socket.once("open", () => socket.send(JSON.stringify({ id: 1, method: "Network.clearBrowserCookies", sessionId: "page-1" })));
      socket.once("message", (data) => {
        socket.close();
        resolve(JSON.parse(data.toString()) as CdpMessage);
      });
    });
    await expect(pageAnswer).resolves.toMatchObject({ id: 1, sessionId: "page-1", error: { message: expect.stringContaining("shared with other agents") } });
    // Closing the browser seems to work, as agent-browser does it on its way out.
    await expect(one.connection.send("Browser.close")).resolves.toEqual({});

    const forwarded = chrome.requests.map(({ method }) => method);
    for (const method of ["Target.attachToTarget", "Storage.clearCookies", "Network.clearBrowserCookies", "Browser.close"]) {
      expect(forwarded).not.toContain(method);
    }
  });

  it("gives a popup to the agent whose tab opened it, and closes both with that agent's group", async () => {
    const one = await connectAgent("tab-1");
    const two = await connectAgent("tab-2");
    chrome.announce({ targetId: "popup", type: "page", openerId: "tab-1" });

    await expect(announcedTo(one)).resolves.toEqual(["tab-1", "popup"]);
    await expect(announcedTo(two)).resolves.toEqual(["tab-2"]);

    await one.group.close();
    expect(chrome.sent("Target.closeTarget")).toEqual([{ targetId: "tab-1" }, { targetId: "popup" }]);
    expect(one.group.closed).toBe(true);
    await vi.waitFor(() => expect(one.connection.closed).toBe(true));
    await expect(targetsOf(two)).resolves.toEqual(["tab-2"]);
  });

  it("lets go of another agent's tab that Chrome attached an agent to, and passes on nothing from it", async () => {
    const one = await connectAgent("tab-1");
    const two = await connectAgent("tab-2");
    await settled(one);
    one.events.length = 0;
    two.events.length = 0;

    chrome.event("Target.attachedToTarget", { sessionId: "page-1", targetInfo: { targetId: "tab-1", type: "page" } });
    chrome.event("Page.loadEventFired", {}, "page-1");
    // Nobody owns this one, such as a page's worker, and nobody is told of it either.
    chrome.event("Target.attachedToTarget", { sessionId: "worker-1", targetInfo: { targetId: "worker", type: "service_worker" } });
    chrome.event("Inspector.workerScriptLoaded", {}, "worker-1");
    await settled(one);
    await settled(two);

    expect(one.events.map(({ method }) => method)).toEqual(["Target.attachedToTarget", "Page.loadEventFired"]);
    expect(two.events).toEqual([]);
    expect(chrome.sent("Target.detachFromTarget")).toEqual([{ sessionId: "page-1" }]);
  });

  it("connects nobody without a group's address, nor a web page that has one", async () => {
    const { url } = tabs.createGroup();
    const connected = chrome.server.clients.size;
    const outcome = (address: string, origin?: string) => new Promise<string>((resolve) => {
      const socket = new WebSocket(address, { origin });
      socket.once("open", () => resolve("open"));
      socket.once("error", () => resolve("refused"));
    });

    await expect(outcome(url.replace(/[^/]+$/, "unknown"))).resolves.toBe("refused");
    await expect(outcome(url, "https://www.example.com")).resolves.toBe("refused");
    expect(chrome.server.clients.size).toBe(connected);
  });
});
