// Lets agents share one Chrome: over DevTools, each group of tabs sees and touches only its own.

import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { WebSocket, WebSocketServer, type RawData } from "ws";

import { CdpConnection, type CdpMessage } from "./browser-devtools.js";

/** Tabs of a shared browser that belong together, such as those of one agent. */
export interface SharedTabGroup {
  /** The DevTools address through which only the group's tabs exist. */
  readonly url: string;
  /** The browser is gone, and the tabs with it. */
  readonly closed: boolean;
  /** Closes the group's tabs and connections. Never throws. */
  close(): Promise<void>;
}

interface TargetInfo {
  targetId: string;
  type: string;
  openerId?: string;
}

interface WindowSize {
  width: number;
  height: number;
}

interface TabGroup {
  token: string;
  clients: Set<FilteredClient>;
}

const REQUEST_TIMEOUT_MS = 5_000;
/** Far above any id a client counts up to, so an answer to the filter's own request is known. */
const OWN_REQUEST_ID_BASE = 2_000_000_000;
const PATH_PREFIX = "/devtools/browser/";

/** Commands that act on the whole browser, and so on the tabs of every other agent. */
const BROWSER_WIDE_COMMANDS = new Set([
  "Browser.crash",
  "Network.clearBrowserCache",
  "Network.clearBrowserCookies",
  "Storage.clearCookies",
  "Target.attachToBrowserTarget",
]);
const BROWSER_WIDE_REFUSAL = "This browser is shared with other agents, so nothing may be cleared for all of it. "
  + "For a browser of its own, start one with browser_session_start and separate: true.";

/** Chrome ends a message of a page's connection so; one inside a value would end in two braces. */
const PAGE_MESSAGE_END = /"sessionId":"([^"\\]+)"\}$/;
const PAGE_MESSAGE_END_LENGTH = 100;

/** The page connection a message belongs to, read without parsing pictures and whole responses. */
function pageSessionOf(data: Buffer): string | undefined {
  return PAGE_MESSAGE_END.exec(data.subarray(-PAGE_MESSAGE_END_LENGTH).toString("latin1"))?.[1];
}

function parseMessage(data: RawData): CdpMessage | undefined {
  try {
    return JSON.parse(data.toString()) as CdpMessage;
  } catch {
    return undefined;
  }
}

function targetInfoOf(params: Record<string, unknown> | undefined): TargetInfo | undefined {
  const info = params?.targetInfo as Partial<TargetInfo> | undefined;
  return typeof info?.targetId === "string" ? info as TargetInfo : undefined;
}

/** The tab an event is about; events about something else have none. */
function eventTargetId(message: CdpMessage): string | undefined {
  const id = targetInfoOf(message.params)?.targetId ?? message.params?.targetId;
  return typeof id === "string" ? id : undefined;
}

/** One DevTools client of a group, with a connection of its own to the browser. */
class FilteredClient {
  private readonly upstream: WebSocket;
  private readonly unsent: string[] = [];
  /** What the client asked that the answer has to be read for, by request id. */
  private readonly asked = new Map<number, string>();
  /** Events about tabs nobody owns yet: the browser announces a tab before it answers for it. */
  private readonly withheld = new Map<string, CdpMessage[]>();
  private readonly hiddenSessions = new Set<string>();
  private readonly hiddenDownloads = new Set<string>();
  private nextOwnId = OWN_REQUEST_ID_BASE;

  constructor(
    private readonly tabs: SharedBrowserTabs,
    private readonly group: TabGroup,
    private readonly socket: WebSocket,
    browserUrl: string,
  ) {
    this.upstream = new WebSocket(browserUrl, { perMessageDeflate: false });
    this.upstream.on("open", () => {
      for (const text of this.unsent.splice(0)) this.upstream.send(text);
    });
    this.upstream.on("message", (data) => this.fromBrowser(data));
    this.upstream.on("close", () => this.close());
    socket.on("message", (data) => this.fromClient(data));
    socket.on("close", () => this.close());
    // A close always follows; without a listener the error would be thrown.
    this.upstream.on("error", () => {});
    socket.on("error", () => {});
  }

  close(): void {
    this.group.clients.delete(this);
    this.socket.close();
    this.upstream.close();
  }

  /** A tab got its owner: what was held back about it is passed on, or dropped for good. */
  ownerFound(targetId: string): void {
    const messages = this.withheld.get(targetId);
    if (!messages) return;
    this.withheld.delete(targetId);
    for (const message of messages) {
      if (this.tabs.ownerOf(targetId) !== this.group) {
        this.hide(message);
        continue;
      }
      if (typeof message.params?.sessionId === "string") this.hiddenSessions.delete(message.params.sessionId);
      this.toClient(message);
    }
  }

  private toClient(message: CdpMessage | RawData): void {
    if (this.socket.readyState !== WebSocket.OPEN) return;
    const raw = Buffer.isBuffer(message) || Array.isArray(message) || message instanceof ArrayBuffer;
    this.socket.send(raw ? message : JSON.stringify(message), { binary: false });
  }

  private toBrowser(message: CdpMessage): void {
    const text = JSON.stringify(message);
    if (this.upstream.readyState === WebSocket.OPEN) this.upstream.send(text);
    else this.unsent.push(text);
  }

  private fromClient(data: RawData): void {
    const message = parseMessage(data);
    if (!message?.method) return;
    const refuse = (reason: string): void =>
      this.toClient({ id: message.id, error: { message: reason }, ...(message.sessionId ? { sessionId: message.sessionId } : {}) });

    if (BROWSER_WIDE_COMMANDS.has(message.method)) return refuse(BROWSER_WIDE_REFUSAL);
    // A page's own connection was only ever given for a tab of the group.
    if (!message.sessionId) {
      const targetId = message.params?.targetId;
      if (typeof targetId === "string" && this.tabs.ownerOf(targetId) !== this.group) {
        return refuse("No target with given id found");
      }
      // The browser is the Bridge's to close.
      if (message.method === "Browser.close") return this.toClient({ id: message.id, result: {} });
      if (message.method === "Target.createTarget") {
        // Hidden tabs of a window are throttled and send no picture, so each gets a window.
        message.params = { ...this.tabs.windowSize, ...message.params, newWindow: true };
      }
      if (message.id !== undefined) this.asked.set(message.id, message.method);
    }
    this.toBrowser(message);
  }

  private fromBrowser(data: RawData): void {
    const pageSession = Buffer.isBuffer(data) ? pageSessionOf(data) : undefined;
    const message = pageSession ? undefined : parseMessage(data);
    const sessionId = pageSession ?? message?.sessionId;
    if (sessionId) {
      if (!this.hiddenSessions.has(sessionId)) this.toClient(data);
      return;
    }
    if (!message) return;
    if (message.id !== undefined) this.answer(message.id, message, data);
    else this.event(message, data);
  }

  private answer(id: number, message: CdpMessage, data: RawData): void {
    if (id >= OWN_REQUEST_ID_BASE) return;
    const method = this.asked.get(id);
    this.asked.delete(id);
    if (method === "Target.createTarget" && typeof message.result?.targetId === "string") {
      this.tabs.claim(message.result.targetId, this.group);
    }
    if (method === "Target.getTargets" && Array.isArray(message.result?.targetInfos)) {
      const targetInfos = (message.result.targetInfos as TargetInfo[])
        .filter((info) => this.tabs.noticed(info) === this.group);
      return this.toClient({ ...message, result: { ...message.result, targetInfos } });
    }
    this.toClient(data);
  }

  private event(message: CdpMessage, data: RawData): void {
    if (message.method === "Browser.downloadWillBegin" || message.method === "Browser.downloadProgress") {
      const { guid, frameId } = message.params ?? {};
      // A tab's main frame has the tab's id. A frame inside it is let through.
      const owner = typeof frameId === "string" ? this.tabs.ownerOf(frameId) : undefined;
      if (typeof guid === "string" && owner && owner !== this.group) this.hiddenDownloads.add(guid);
      if (typeof guid === "string" && this.hiddenDownloads.has(guid)) return;
    }
    const targetId = eventTargetId(message);
    if (targetId !== undefined) {
      const info = targetInfoOf(message.params);
      const owner = info ? this.tabs.noticed(info) : this.tabs.ownerOf(targetId);
      if (!owner) return this.withhold(targetId, message);
      if (owner !== this.group) return this.hide(message);
    }
    this.toClient(data);
  }

  private withhold(targetId: string, message: CdpMessage): void {
    if (message.method === "Target.targetDestroyed") {
      this.withheld.delete(targetId);
      return;
    }
    // Nothing is lost: a client asks nothing of a page before it is told of it.
    if (typeof message.params?.sessionId === "string") this.hiddenSessions.add(message.params.sessionId);
    const messages = this.withheld.get(targetId) ?? [];
    this.withheld.set(targetId, messages);
    if (message.method !== "Target.targetInfoChanged") messages.push(message);
    else for (const earlier of messages) earlier.params = { ...earlier.params, ...message.params };
  }

  /** Drops an event about another group's tab, and detaches the tab if that was the event. */
  private hide(message: CdpMessage): void {
    const sessionId = message.params?.sessionId;
    if (typeof sessionId !== "string") return;
    if (message.method === "Target.detachedFromTarget") {
      this.hiddenSessions.delete(sessionId);
    } else if (message.method === "Target.attachedToTarget") {
      this.hiddenSessions.add(sessionId);
      this.toBrowser({ id: this.nextOwnId++, method: "Target.detachFromTarget", params: { sessionId } });
    }
  }
}

/** The tabs of one shared browser, told apart by the group that opened them. */
export class SharedBrowserTabs {
  windowSize: WindowSize | undefined;
  private readonly groups = new Map<string, TabGroup>();
  /** Kept after a tab closes, as what it opened may be announced later. */
  private readonly owners = new Map<string, TabGroup>();
  private readonly server: Server;
  private readonly sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  private constructor(private readonly browser: CdpConnection, private readonly browserUrl: string) {
    this.server = createServer((_request, response) => response.writeHead(404).end());
    this.server.on("upgrade", (request, socket, head) => {
      const group = this.groups.get((request.url ?? "").slice(PATH_PREFIX.length));
      // Web pages always send an Origin and the Bridge's own clients never do.
      if (!group || request.headers.origin) {
        socket.destroy();
        return;
      }
      this.sockets.handleUpgrade(request, socket, head, (client) => {
        group.clients.add(new FilteredClient(this, group, client, this.browserUrl));
      });
    });
    browser.onEvent = (message) => {
      const info = targetInfoOf(message.params);
      if (!info || message.method !== "Target.targetCreated") return;
      // Its group is gone, so nobody would ever close it.
      if (!this.noticed(info) && info.openerId && info.type === "page") void this.closeTab(info.targetId);
    };
  }

  /** Connects to a browser that has one tab open, which stays nobody's and keeps it running. */
  static async open(browserUrl: string, options: { onClose?: () => void } = {}): Promise<SharedBrowserTabs> {
    const browser = await CdpConnection.open(browserUrl, REQUEST_TIMEOUT_MS);
    const tabs = new SharedBrowserTabs(browser, browserUrl);
    browser.onClose = () => {
      tabs.stopServing();
      options.onClose?.();
    };
    try {
      await browser.send("Target.setDiscoverTargets", { discover: true });
      tabs.windowSize = await tabs.readWindowSize();
      await new Promise<void>((resolve, reject) => {
        tabs.server.once("error", reject);
        tabs.server.listen(0, "127.0.0.1", resolve);
      });
    } catch (error) {
      tabs.close();
      throw error;
    }
    return tabs;
  }

  get closed(): boolean {
    return this.browser.closed;
  }

  createGroup(): SharedTabGroup {
    const group: TabGroup = { token: randomBytes(16).toString("hex"), clients: new Set() };
    this.groups.set(group.token, group);
    const isClosed = (): boolean => this.closed || !this.groups.has(group.token);
    return {
      url: `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}${PATH_PREFIX}${group.token}`,
      get closed() {
        return isClosed();
      },
      close: () => this.closeGroup(group),
    };
  }

  /** Disconnects from the browser, which goes on running. */
  close(): void {
    this.browser.close();
    this.stopServing();
  }

  ownerOf(targetId: string): TabGroup | undefined {
    return this.owners.get(targetId);
  }

  /** The owner of a tab the browser told of; a tab that another one opened is of the same group. */
  noticed(info: TargetInfo): TabGroup | undefined {
    const owner = this.owners.get(info.targetId);
    if (owner || !info.openerId) return owner;
    const opener = this.owners.get(info.openerId);
    if (opener) this.claim(info.targetId, opener);
    return opener;
  }

  claim(targetId: string, group: TabGroup): void {
    if (this.owners.has(targetId)) return;
    // It answered for the tab after the group had closed.
    if (!this.groups.has(group.token)) {
      void this.closeTab(targetId);
      return;
    }
    this.owners.set(targetId, group);
    for (const { clients } of this.groups.values()) {
      for (const client of clients) client.ownerFound(targetId);
    }
  }

  private async closeGroup(group: TabGroup): Promise<void> {
    if (!this.groups.delete(group.token)) return;
    for (const client of [...group.clients]) client.close();
    const owned = [...this.owners].filter(([, owner]) => owner === group).map(([targetId]) => targetId);
    for (const targetId of owned) this.owners.delete(targetId);
    await Promise.all(owned.map((targetId) => this.closeTab(targetId)));
  }

  private async closeTab(targetId: string): Promise<void> {
    // Already closed, or gone with its browser.
    await this.browser.send("Target.closeTarget", { targetId }).catch(() => {});
  }

  /** The size of the browser's first window; later ones would open at the last popup's size. */
  private async readWindowSize(): Promise<WindowSize | undefined> {
    try {
      const { targetInfos } = await this.browser.send("Target.getTargets");
      const first = (targetInfos as TargetInfo[]).find((info) => info.type === "page");
      if (!first) return undefined;
      const { bounds } = await this.browser.send("Browser.getWindowForTarget", { targetId: first.targetId });
      const { width, height } = (bounds ?? {}) as Partial<WindowSize>;
      return width && height ? { width, height } : undefined;
    } catch {
      return undefined;
    }
  }

  private stopServing(): void {
    for (const { clients } of this.groups.values()) {
      for (const client of [...clients]) client.close();
    }
    this.server.close();
  }
}
