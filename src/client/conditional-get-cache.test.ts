import { afterEach, describe, expect, it, vi } from "vitest";
import { CONDITIONAL_GET_CACHE_LIMIT, ConditionalGetCache, readEtagHeader } from "./conditional-get-cache";

describe("ConditionalGetCache", () => {
  it("requires a known 304 for reuse and forgets an entry when its next 200 has no ETag", () => {
    const cache = new ConditionalGetCache();
    cache.remember("/api/sessions", 'W/"abc"', { sessions: [] });
    const request = cache.prepare("/api/sessions")!;
    expect(request.reuseIfNotModified(200)).toBeUndefined();
    expect(request.reuseIfNotModified(undefined)).toBeUndefined();
    expect(cache.prepare("/api/tasks")).toBeUndefined();

    cache.remember("/api/sessions", null, { sessions: [] });
    expect(cache.prepare("/api/sessions")).toBeUndefined();
  });

  it("evicts the least recently used entry beyond the limit", () => {
    const cache = new ConditionalGetCache(2);
    cache.remember("/a", "1", "a");
    cache.remember("/b", "2", "b");
    cache.prepare("/a")!.reuseIfNotModified(304);
    cache.remember("/c", "3", "c");
    expect(cache.size).toBe(2);
    expect(cache.prepare("/b")).toBeUndefined();
    expect(cache.prepare("/a")?.headers).toEqual({ "If-None-Match": "1" });
    expect(cache.prepare("/c")?.headers).toEqual({ "If-None-Match": "3" });
  });

  it("reads ETags defensively from minimal response shapes", () => {
    expect(readEtagHeader(undefined)).toBeNull();
    expect(readEtagHeader({})).toBeNull();
    expect(readEtagHeader({ headers: new Headers({ etag: 'W/"x"' }) })).toBe('W/"x"');
  });
});

describe("apiFetch conditional GET", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("revalidates with the remembered ETag and serves the cached body on 304", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const sessions = [{ sessionId: "a", summary: "A" }];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/telemetry/batch") {
        return { ok: true, status: 200, json: async () => ({}) };
      }
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, headers });
      if (headers["If-None-Match"] === 'W/"v1"') {
        return { ok: false, status: 304, statusText: "Not Modified", headers: new Headers(), json: async () => { throw new Error("no body"); } };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ etag: 'W/"v1"' }),
        json: async () => ({ sessions }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    const { fetchSessions, resetConditionalGetCacheForTests } = await import("./api.js");
    resetConditionalGetCacheForTests();

    const first = await fetchSessions();
    expect(first).toEqual(sessions);
    expect(calls[0].headers["If-None-Match"]).toBeUndefined();

    const second = await fetchSessions();
    expect(calls[1].headers["If-None-Match"]).toBe('W/"v1"');
    expect(second).toBe(first);
  });

  it.each(["eviction", "replacement"])("returns the history validated by a late 304 after %s", async (change) => {
    const { fetchMessagesFast } = await import("./api.js");
    const read = (id = "chat") => fetchMessagesFast(id, { limit: 50 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let version = "first";
    let validator: string | null = null;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "/api/telemetry/batch") return Response.json({});
      validator = new Headers(init?.headers).get("If-None-Match");
      const etag = `"${version}"`;
      if (validator === etag) {
        await gate;
        return new Response(null, { status: 304, statusText: "Not Modified" });
      }
      return Response.json({ messages: [{ role: "user", content: version }] }, { headers: { etag } });
    });

    const first = await read();
    const pending = read();
    expect(validator).toBe('"first"');
    version = "next";
    if (change === "replacement") await read();
    else await Promise.all(Array.from({ length: CONDITIONAL_GET_CACHE_LIMIT }, (_, i) => read(`other-${i}`)));
    release();

    expect(await pending).toBe(first);
    expect((await read()).messages).toEqual([{ role: "user", content: "next" }]);
    expect(validator).toBe(change === "replacement" ? '"next"' : null);
  });

  it("primes image sizes before handing history to the caller", async () => {
    const { fetchMessagesFast } = await import("./api.js");
    const { getCachedImageSize } = await import("./lib/image-dimensions");
    const source = "/api/sessions/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/attachments/chart.png";
    vi.stubGlobal("fetch", async (url: string) => Response.json(url === "/api/telemetry/batch" ? {} : {
      messages: [{ role: "assistant", content: `![Chart](${source})` }],
      imageDimensions: { [source]: { width: 600, height: 300 } },
    }));

    await fetchMessagesFast("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    expect(getCachedImageSize(`/staging/demo${source}`)).toEqual({ width: 600, height: 300 });
  });

  it("still surfaces real errors when no cached body exists", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/telemetry/batch") {
        return { ok: true, status: 200, json: async () => ({}) };
      }
      return { ok: false, status: 500, statusText: "Boom", headers: new Headers(), json: async () => ({ error: "server down" }) };
    });
    vi.stubGlobal("fetch", fetchMock);

    const { fetchSessions, resetConditionalGetCacheForTests } = await import("./api.js");
    resetConditionalGetCacheForTests();
    await expect(fetchSessions()).rejects.toThrow("server down");
  });
});
