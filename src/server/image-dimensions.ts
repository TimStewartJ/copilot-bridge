import { closeSync, openSync, readSync, statSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import {
  applyExifOrientation,
  isJpegSofMarker,
  isJpegStandaloneMarker,
  isValidImageDimensions,
  readExifOrientation,
  readImageDimensionsFromBytes,
  type ImageDimensions,
} from "../shared/image-dimensions.js";

const MAX_CACHE_ENTRIES = 2_000;
const MAX_JPEG_MARKERS = 512;
const cache = new Map<string, { mtimeMs: number; size: number; dims: ImageDimensions | undefined }>();

interface PositionedRead {
  buffer: Buffer;
  length: number;
  offset: number;
}

// Share the segment walk without making the history reader use synchronous I/O.
function* readDimensions(size: number): Generator<PositionedRead, ImageDimensions | undefined, number> {
  const head = Buffer.alloc(32);
  const bytesRead = yield { buffer: head, length: head.length, offset: 0 };
  if (bytesRead < 2 || head[0] !== 0xff || head[1] !== 0xd8) {
    return readImageDimensionsFromBytes(head.subarray(0, bytesRead));
  }

  const segment = Buffer.alloc(9);
  let offset = 2;
  let orientation: number | undefined;
  let afterFillByte = false;
  for (let i = 0; i < MAX_JPEG_MARKERS && offset < size; i += 1) {
    const markerBytes: number = afterFillByte ? 1 : 2;
    if ((yield { buffer: segment, length: markerBytes, offset }) !== markerBytes) break;
    if (!afterFillByte && segment[0] !== 0xff) break;
    const marker = segment[markerBytes - 1];
    offset += markerBytes;
    afterFillByte = marker === 0xff;
    if (afterFillByte) continue;
    if (marker === 0xd9 || marker === 0xda || marker === 0x00) break;
    if (isJpegStandaloneMarker(marker)) continue;

    if ((yield { buffer: segment, length: 2, offset }) !== 2) break;
    const length = segment.readUInt16BE(0);
    if (length < 2 || offset + length > size) break;

    if (marker === 0xe1 && orientation === undefined) {
      // The segment's 16-bit length bounds the EXIF payload to less than 64 KiB.
      const payload = Buffer.alloc(length - 2);
      const count = yield { buffer: payload, length: payload.length, offset: offset + 2 };
      orientation = readExifOrientation(payload.subarray(0, count));
    } else if (isJpegSofMarker(marker)) {
      if (length < segment.length || (yield { buffer: segment, length: segment.length, offset }) !== segment.length) {
        break;
      }
      const height = segment.readUInt16BE(3);
      const width = segment.readUInt16BE(5);
      return isValidImageDimensions(width, height)
        ? applyExifOrientation({ width, height }, orientation)
        : undefined;
    }

    offset += length;
  }
  return undefined;
}

/** Reads display dimensions with bounded, positioned I/O and caches unchanged files. */
export async function readImageDimensionsFromFile(filePath: string): Promise<ImageDimensions | undefined> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0) return undefined;
    const { mtimeMs, size } = info;
    const cached = cache.get(filePath);
    if (cached?.mtimeMs === mtimeMs && cached.size === size) return cached.dims;

    const fh = await open(filePath, "r");
    let dims: ImageDimensions | undefined;
    try {
      const reader = readDimensions(size);
      let step = reader.next();
      while (!step.done) {
        const { buffer, length, offset } = step.value;
        const { bytesRead } = await fh.read(buffer, 0, length, offset);
        step = reader.next(bytesRead);
      }
      dims = step.value;
    } finally {
      await fh.close();
    }

    cache.delete(filePath);
    cache.set(filePath, { mtimeMs, size, dims });
    if (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    return dims;
  } catch {
    return undefined;
  }
}

/** Reads dimensions of a new Bridge-owned visual copy; use async reads for external files. */
export function readImageDimensionsFromFileSync(filePath: string): ImageDimensions | undefined {
  try {
    const info = statSync(filePath);
    if (!info.isFile() || info.size === 0) return undefined;
    const fd = openSync(filePath, "r");
    try {
      const reader = readDimensions(info.size);
      let step = reader.next();
      while (!step.done) {
        const { buffer, length, offset } = step.value;
        step = reader.next(readSync(fd, buffer, 0, length, offset));
      }
      return step.value;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** Drops cached file dimensions between tests. */
export function clearImageDimensionsCacheForTests(): void {
  cache.clear();
}
