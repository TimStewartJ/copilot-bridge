import { isValidImageDimensions, type ImageDimensions } from "../../shared/image-dimensions";
import { normalizeImageCacheKey } from "../../shared/image-url";

const CACHE_LIMIT = 2_000;
const cache = new Map<string, ImageDimensions>();

function currentOrigin(): string | undefined {
  return typeof window === "undefined" ? undefined : window.location?.origin;
}

function cacheKey(src: string): string | null {
  return /^data:/i.test(src.trimStart()) ? null : normalizeImageCacheKey(src, currentOrigin());
}

/** Reuses natural dimensions across previews and retry URLs. */
export function getCachedImageSize(src: string): ImageDimensions | undefined {
  const key = cacheKey(src);
  if (!key) return undefined;
  const size = cache.get(key);
  if (size) {
    cache.delete(key);
    cache.set(key, size);
  }
  return size;
}

/** Records natural pixel dimensions, not the size of the rendered frame or zoom slide. */
export function recordImageSize(src: string, width: number, height: number): void {
  if (!isValidImageDimensions(width, height)) return;
  const key = cacheKey(src);
  if (!key) return;
  cache.delete(key);
  cache.set(key, { width, height });
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

interface ImageDimensionEntry {
  type?: string;
  visual?: { kind?: string; url?: string; width?: number; height?: number };
  attachments?: ReadonlyArray<{ width?: number; height?: number }>;
}

/** Primes the cache before history renders; attachment URLs are supplied by the history map. */
export function seedImageDimensions(
  map?: Record<string, ImageDimensions>,
  entries?: ReadonlyArray<ImageDimensionEntry>,
): void {
  for (const [src, size] of Object.entries(map ?? {})) {
    if (size) recordImageSize(src, size.width, size.height);
  }
  for (const { visual } of entries ?? []) {
    if (visual?.url && visual.width !== undefined && visual.height !== undefined) {
      recordImageSize(visual.url, visual.width, visual.height);
    }
  }
}

/** Drops cached sizes between tests. */
export function clearImageDimensionCacheForTests(): void {
  cache.clear();
}

/** Reserves room before decode without upscaling known raster dimensions. */
export function computeImageFrameLayout(
  natural: ImageDimensions | undefined,
  opts: { maxHeightPx: number; maxWidthPx?: number; fallbackWidthPx: number; fallbackAspectRatio?: number },
): { widthPx: number; aspectRatio: string; known: boolean } {
  if (natural && isValidImageDimensions(natural.width, natural.height)) {
    const ratio = natural.width / natural.height;
    const heightCappedWidth = Math.round(opts.maxHeightPx * ratio);
    let widthPx = Math.min(natural.width, heightCappedWidth);
    if (opts.maxWidthPx !== undefined) widthPx = Math.min(widthPx, opts.maxWidthPx);
    return { widthPx: Math.max(1, widthPx), aspectRatio: `${natural.width} / ${natural.height}`, known: true };
  }
  const fallbackRatio = opts.fallbackAspectRatio ?? (4 / 3);
  const maxByHeight = Math.round(opts.maxHeightPx * fallbackRatio);
  const widthPx = Math.max(1, Math.min(opts.fallbackWidthPx, opts.maxWidthPx ?? opts.fallbackWidthPx, maxByHeight));
  return { widthPx, aspectRatio: "4 / 3", known: false };
}
