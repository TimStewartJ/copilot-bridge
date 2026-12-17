export interface ImageDimensions {
  width: number;
  height: number;
}

export const MAX_IMAGE_DIMENSION = 65_535;

/** Checks whether width and height are finite positive pixel dimensions within bounds. */
export function isValidImageDimensions(width: unknown, height: unknown): boolean {
  return typeof width === "number"
    && typeof height === "number"
    && Number.isFinite(width)
    && Number.isFinite(height)
    && width >= 1
    && height >= 1
    && width <= MAX_IMAGE_DIMENSION
    && height <= MAX_IMAGE_DIMENSION;
}

/** Swaps width and height for EXIF orientations 5–8 (90°/270° rotations). */
export function applyExifOrientation(dims: ImageDimensions, orientation?: number): ImageDimensions {
  if (orientation !== undefined && orientation >= 5 && orientation <= 8) {
    return { width: dims.height, height: dims.width };
  }
  return dims;
}

/** Reads EXIF orientation (0x0112) from a JPEG APP1 payload starting at "Exif\0\0". */
export function readExifOrientation(payload: Uint8Array): number | undefined {
  if (
    payload.length < 14
    || payload[0] !== 0x45 || payload[1] !== 0x78 || payload[2] !== 0x69 || payload[3] !== 0x66
    || payload[4] !== 0x00 || payload[5] !== 0x00
  ) {
    return undefined;
  }
  const tiffStart = 6;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const byteOrder = view.getUint16(tiffStart, false);
  const littleEndian = byteOrder === 0x4949;
  if (!littleEndian && byteOrder !== 0x4d4d) return undefined;
  if (view.getUint16(tiffStart + 2, littleEndian) !== 42) return undefined;
  const ifdOffset = view.getUint32(tiffStart + 4, littleEndian);
  const ifdStart = tiffStart + ifdOffset;
  if (ifdStart + 2 > payload.length) return undefined;
  const entryCount = view.getUint16(ifdStart, littleEndian);
  for (let i = 0; i < entryCount; i += 1) {
    const entry = ifdStart + 2 + i * 12;
    if (entry + 12 > payload.length) break;
    if (view.getUint16(entry, littleEndian) === 0x0112) {
      const type = view.getUint16(entry + 2, littleEndian);
      const count = view.getUint32(entry + 4, littleEndian);
      if (type === 3 && count === 1) {
        const value = view.getUint16(entry + 8, littleEndian);
        return value >= 1 && value <= 8 ? value : undefined;
      }
      return undefined;
    }
  }
  return undefined;
}

/** True when a JPEG marker byte is a Start-of-Frame marker carrying image dimensions. */
export function isJpegSofMarker(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

/** True when a JPEG marker has no length payload (RST0–RST7, TEM, SOI, EOI). */
export function isJpegStandaloneMarker(marker: number): boolean {
  return marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9);
}

function readPngDimensions(bytes: Uint8Array, view: DataView): ImageDimensions | undefined {
  if (
    bytes.length < 24
    || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47
    || bytes[4] !== 0x0d || bytes[5] !== 0x0a || bytes[6] !== 0x1a || bytes[7] !== 0x0a
  ) {
    return undefined;
  }
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return isValidImageDimensions(width, height) ? { width, height } : undefined;
}

function readGifDimensions(bytes: Uint8Array, view: DataView): ImageDimensions | undefined {
  if (
    bytes.length < 10
    || bytes[0] !== 0x47 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x38
    || (bytes[4] !== 0x37 && bytes[4] !== 0x39) || bytes[5] !== 0x61
  ) {
    return undefined;
  }
  const width = view.getUint16(6, true);
  const height = view.getUint16(8, true);
  return isValidImageDimensions(width, height) ? { width, height } : undefined;
}

function readBmpDimensions(bytes: Uint8Array, view: DataView): ImageDimensions | undefined {
  if (bytes.length < 26 || bytes[0] !== 0x42 || bytes[1] !== 0x4d) return undefined;
  const dibSize = view.getUint32(14, true);
  let width: number;
  let height: number;
  if (dibSize === 12) {
    width = view.getUint16(18, true);
    height = view.getUint16(20, true);
  } else {
    width = view.getInt32(18, true);
    height = Math.abs(view.getInt32(22, true));
  }
  return isValidImageDimensions(width, height) ? { width, height } : undefined;
}

function readWebpDimensions(bytes: Uint8Array, view: DataView): ImageDimensions | undefined {
  if (
    bytes.length < 30
    || bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46
    || bytes[8] !== 0x57 || bytes[9] !== 0x45 || bytes[10] !== 0x42 || bytes[11] !== 0x50
  ) {
    return undefined;
  }
  const c0 = bytes[12];
  const c1 = bytes[13];
  const c2 = bytes[14];
  const c3 = bytes[15];
  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x58) {
    // Extended WebP (VP8X): 24-bit little-endian canvas width-1 and height-1 at offsets 24 and 27.
    const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
    const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
    return isValidImageDimensions(width, height) ? { width, height } : undefined;
  }
  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x4c) {
    // Lossless WebP (VP8L): 0x2f signature byte at 20, followed by 14-bit width-1 and height-1.
    if (bytes[20] !== 0x2f) return undefined;
    const b0 = bytes[21]!;
    const b1 = bytes[22]!;
    const b2 = bytes[23]!;
    const b3 = bytes[24]!;
    const width = 1 + (((b1 & 0x3f) << 8) | b0);
    const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
    return isValidImageDimensions(width, height) ? { width, height } : undefined;
  }
  if (c0 === 0x56 && c1 === 0x50 && c2 === 0x38 && c3 === 0x20) {
    // Lossy WebP (VP8 ): frame sync 0x9d 0x01 0x2a at offset 23, 14-bit dimensions at 26 and 28.
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return undefined;
    const width = view.getUint16(26, true) & 0x3fff;
    const height = view.getUint16(28, true) & 0x3fff;
    return isValidImageDimensions(width, height) ? { width, height } : undefined;
  }
  return undefined;
}

function readJpegDimensionsFromBytes(bytes: Uint8Array, view: DataView): ImageDimensions | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let offset = 2;
  let orientation: number | undefined;
  while (offset + 2 <= bytes.length) {
    if (bytes[offset] !== 0xff) break;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (isJpegStandaloneMarker(marker)) continue;
    if (offset + 2 > bytes.length) break;
    const length = view.getUint16(offset, false);
    if (length < 2 || offset + length > bytes.length) break;
    if (marker === 0xe1 && orientation === undefined) {
      orientation = readExifOrientation(bytes.subarray(offset + 2, offset + length));
    } else if (isJpegSofMarker(marker) && offset + 7 <= bytes.length) {
      const height = view.getUint16(offset + 3, false);
      const width = view.getUint16(offset + 5, false);
      if (isValidImageDimensions(width, height)) {
        return applyExifOrientation({ width, height }, orientation);
      }
      return undefined;
    }
    offset += length;
  }
  return undefined;
}

/** Reads display pixel dimensions from a PNG, JPEG (with EXIF orientation), GIF, WebP, or BMP. */
export function readImageDimensionsFromBytes(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.length < 10) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return readPngDimensions(bytes, view)
    ?? readJpegDimensionsFromBytes(bytes, view)
    ?? readGifDimensions(bytes, view)
    ?? readWebpDimensions(bytes, view)
    ?? readBmpDimensions(bytes, view);
}
