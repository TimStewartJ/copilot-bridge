import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeImageCacheKey } from "../../shared/image-url";
import {
  clearImageDimensionCacheForTests,
  computeImageFrameLayout,
  getCachedImageSize,
  recordImageSize,
  seedImageDimensions,
} from "./image-dimensions";

const origin = "https://bridge.example.test";
const sessionPath = "/api/sessions/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

afterEach(() => {
  clearImageDimensionCacheForTests();
  vi.unstubAllGlobals();
});

describe("normalizeImageCacheKey", () => {
  it.each([
    [`/staging/demo${sessionPath}/files/my shot.png?retry=2`, `${sessionPath}/files/my%20shot.png`],
    [`${origin}${sessionPath}/files/m%79%20shot.png`, `${sessionPath}/files/my%20shot.png`],
    ["https://images.example.test/photo.png?size=large&retry=1#preview", "https://images.example.test/photo.png?size=large"],
    ["data:image/png;base64,AAAA", null],
  ])("normalizes %s", (source, key) => {
    expect(normalizeImageCacheKey(source, origin)).toBe(key);
  });
});

describe("computeImageFrameLayout", () => {
  it.each([
    [1920, 1080, undefined, 683],
    [1080, 1920, undefined, 216],
    [180, 120, undefined, 180],
    [3000, 300, undefined, 3000],
    [1920, 1080, 352, 352],
  ])("frames %ix%i with width cap %s at %ipx", (width, height, maxWidthPx, widthPx) => {
    expect(computeImageFrameLayout({ width, height }, { maxHeightPx: 384, maxWidthPx, fallbackWidthPx: 448 }))
      .toEqual({ widthPx, aspectRatio: `${width} / ${height}`, known: true });
  });

  it("uses a 4:3 placeholder within the configured caps when dimensions are missing or invalid", () => {
    expect(computeImageFrameLayout(undefined, { maxHeightPx: 384, fallbackWidthPx: 448 }))
      .toEqual({ widthPx: 448, aspectRatio: "4 / 3", known: false });
    expect(computeImageFrameLayout({ width: 0, height: 900 }, { maxHeightPx: 180, maxWidthPx: 352, fallbackWidthPx: 448 }))
      .toEqual({ widthPx: 240, aspectRatio: "4 / 3", known: false });
  });
});

describe("image dimension cache", () => {
  it("seeds valid history and visual sizes for staged URLs but never stores data sources", () => {
    vi.stubGlobal("window", { location: { origin } });
    const file = `${sessionPath}/files/chart%20one.png`;
    const visual = `${sessionPath}/visuals/chart-two`;
    const data = "data:image/png;base64,AAAA";
    const invalid = "/invalid.png";
    seedImageDimensions({
      [file]: { width: 1920, height: 1080 },
      [data]: { width: 400, height: 300 },
      [invalid]: { width: Number.NaN, height: 300 },
    }, [
      { type: "visual", visual: { kind: "image", url: visual, width: 500, height: 250 } },
      { type: "visual", visual: { kind: "image", url: "/missing.png", width: 400 } },
    ]);

    expect(getCachedImageSize(`${origin}/staging/demo${file}?retry=3`)).toEqual({ width: 1920, height: 1080 });
    expect(getCachedImageSize(`/staging/demo${visual}`)).toEqual({ width: 500, height: 250 });
    expect(getCachedImageSize(data)).toBeUndefined();
    expect(getCachedImageSize(invalid)).toBeUndefined();
    expect(getCachedImageSize("/missing.png")).toBeUndefined();
  });

  it("evicts the least recently used entry when recording a size past the limit", () => {
    for (let i = 0; i < 2_000; i++) recordImageSize(`/image-${i}.png`, 80, 60);
    recordImageSize("data:image/png;base64,AAAA", 80, 60);
    recordImageSize("DATA:image/png;base64,AAAA", 80, 60);
    expect(getCachedImageSize("/image-0.png")).toEqual({ width: 80, height: 60 });
    recordImageSize("/new.png", 180, 120);
    expect(getCachedImageSize("/image-1.png")).toBeUndefined();
    expect(getCachedImageSize("/image-0.png")).toEqual({ width: 80, height: 60 });
    expect(getCachedImageSize("/new.png")).toEqual({ width: 180, height: 120 });
  });
});
