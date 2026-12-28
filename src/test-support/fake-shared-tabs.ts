import type { OpenSharedTabs } from "../server/browser-shared-public.js";

/** What a fake agent-browser answers `get cdp-url` with. */
export const FAKE_CDP_URL = "ws://127.0.0.1:9222/devtools/browser/shared";

/** The `--json` output of `get cdp-url`, for fakes behind `execFile`. */
export const FAKE_CDP_URL_OUTPUT = JSON.stringify({ success: true, data: { cdpUrl: FAKE_CDP_URL }, error: null });

interface FakeTabGroup {
  url: string;
  closed: boolean;
}

/** One browser whose tabs are shared. */
export interface FakeSharedBrowser {
  url: string;
  closed: boolean;
  groups: FakeTabGroup[];
}

export interface FakeSharedTabs {
  /** Every browser that was opened, the latest last. */
  browsers: FakeSharedBrowser[];
  openSharedTabs: OpenSharedTabs;
  /** The latest browser dies, so the next lease starts another. */
  crash(): void;
}

/** Stands in for `SharedBrowserTabs.open` without sockets. */
export function fakeSharedTabs(): FakeSharedTabs {
  const browsers: FakeSharedBrowser[] = [];
  const openSharedTabs: OpenSharedTabs = async (url) => {
    const browser: FakeSharedBrowser = { url, closed: false, groups: [] };
    browsers.push(browser);
    return {
      get closed() {
        return browser.closed;
      },
      close: () => {
        browser.closed = true;
      },
      createGroup: () => {
        const group: FakeTabGroup = { url: `${url}-tabs-${browser.groups.length + 1}`, closed: false };
        browser.groups.push(group);
        return {
          url: group.url,
          get closed() {
            return group.closed || browser.closed;
          },
          close: async () => {
            group.closed = true;
          },
        };
      },
    };
  };
  const crash = (): void => {
    const latest = browsers.at(-1);
    if (latest) latest.closed = true;
  };
  return { browsers, openSharedTabs, crash };
}
