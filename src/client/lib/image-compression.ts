/** Client-side raster image downscaling and compression before chat attachment upload. */

export const IMAGE_MAX_EDGE_PX = 2048;
export const IMAGE_COMPRESS_THRESHOLD_BYTES = 1_500_000;
export const IMAGE_JPEG_QUALITY = 0.85;
export const IMAGE_MAX_DECODE_BYTES = 50 * 1024 * 1024;
export const IMAGE_MAX_DECODE_PIXELS = 100_000_000;

export interface CompressedImageResult {
  /** File to attach (compressed copy when smaller, otherwise the original). */
  file: File;
  /** Original file with verified MIME filled in when the input omitted it. */
  originalFile: File;
  /** True when compression produced a strictly smaller file. */
  compressed: boolean;
  originalSize: number;
  finalSize: number;
}

export interface CompressImageOptions {
  maxEdge?: number;
  quality?: number;
  thresholdBytes?: number;
}

export interface DetectedImageFormat {
  mime: string;
  animated: boolean;
  mayHaveAlpha: boolean;
  width?: number;
  height?: number;
}

const HEADER_PEEK_BYTES = 4096;

/** Detects still vs animated raster formats from magic bytes, falling back to declared MIME. */
export function detectImageFormat(header: Uint8Array, declaredMime: string): DetectedImageFormat | null {
  const mime = declaredMime.toLowerCase().trim();
  if (mime === "image/svg+xml" || mime === "image/gif") return null;

  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    const dims = readJpegDimensions(header);
    return { mime: "image/jpeg", animated: false, mayHaveAlpha: false, ...dims };
  }

  if (
    header.length >= 24
    && header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47
    && header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a
  ) {
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    const animated = hasPngAnimationChunk(header);
    return { mime: "image/png", animated, mayHaveAlpha: true, width, height };
  }

  if (
    header.length >= 12
    && header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46
    && header[8] === 0x57 && header[9] === 0x45 && header[10] === 0x42 && header[11] === 0x50
  ) {
    return { mime: "image/webp", animated: isAnimatedWebp(header), mayHaveAlpha: true };
  }

  if (header.length >= 2 && header[0] === 0x42 && header[1] === 0x4d) {
    return { mime: "image/bmp", animated: false, mayHaveAlpha: false };
  }

  if (
    header.length >= 6
    && header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x38
    && (header[4] === 0x37 || header[4] === 0x39) && header[5] === 0x61
  ) {
    return null;
  }

  if (mime === "image/heic" || mime === "image/heif") {
    return { mime, animated: false, mayHaveAlpha: true };
  }
  return null;
}

function readJpegDimensions(bytes: Uint8Array): { width?: number; height?: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) break;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > bytes.length) break;
    const length = view.getUint16(offset, false);
    if (length < 2 || offset + length > bytes.length) break;
    // SOF0-SOF3, SOF5-SOF7, SOF9-SOF11, SOF13-SOF15 hold frame height/width.
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof && offset + 7 <= bytes.length) {
      return { height: view.getUint16(offset + 3, false), width: view.getUint16(offset + 5, false) };
    }
    offset += length;
  }
  return {};
}

function hasPngAnimationChunk(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const t0 = bytes[offset + 4];
    const t1 = bytes[offset + 5];
    const t2 = bytes[offset + 6];
    const t3 = bytes[offset + 7];
    // `acTL` marks an APNG; stop scanning once image data (`IDAT`) starts.
    if (t0 === 0x61 && t1 === 0x63 && t2 === 0x54 && t3 === 0x4c) return true;
    if (t0 === 0x49 && t1 === 0x44 && t2 === 0x41 && t3 === 0x54) return false;
    const next = offset + 12 + length;
    if (next <= offset || next > bytes.length) return true;
    offset = next;
  }
  // If `IDAT` was not reached within the header peek, skip compression to preserve potential APNG.
  return true;
}

function isAnimatedWebp(bytes: Uint8Array): boolean {
  if (
    bytes.length >= 21
    && bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38 && bytes[15] === 0x58
  ) {
    // Extended WebP (`VP8X`): bit 1 of the flags byte at offset 20 signals animation.
    return (bytes[20]! & 0x02) !== 0;
  }
  for (let i = 12; i + 4 <= bytes.length; i += 1) {
    if (bytes[i] === 0x41 && bytes[i + 1] === 0x4e && bytes[i + 2] === 0x49 && bytes[i + 3] === 0x4d) {
      return true;
    }
  }
  return false;
}

/** Proportional target dimensions capped at `maxEdge`; never upscales. */
export function computeTargetDimensions(
  width: number,
  height: number,
  maxEdge = IMAGE_MAX_EDGE_PX,
): { width: number; height: number; resized: boolean } {
  const longest = Math.max(width, height);
  if (longest <= 0 || longest <= maxEdge) {
    return { width, height, resized: false };
  }
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    resized: true,
  };
}

/** Aligns the filename extension with the encoded output MIME type. */
export function normalizedCompressedFilename(name: string, outputMime: string): string {
  const clean = name.trim() || "image";
  const dot = clean.lastIndexOf(".");
  const stem = dot > 0 ? clean.slice(0, dot) : clean;
  const ext = dot > 0 ? clean.slice(dot).toLowerCase() : "";
  if (outputMime === "image/jpeg") {
    return ext === ".jpg" || ext === ".jpeg" ? clean : `${stem}.jpg`;
  }
  if (outputMime === "image/png") {
    return ext === ".png" ? clean : `${stem}.png`;
  }
  if (outputMime === "image/webp") {
    return ext === ".webp" ? clean : `${stem}.webp`;
  }
  return clean;
}

function canvasHasTransparency(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
  try {
    const data = ctx.getImageData(0, 0, width, height).data;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i]! < 255) return true;
    }
    return false;
  } catch {
    return true;
  }
}

interface DecodedImage {
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
}

async function decodeImage(file: File): Promise<DecodedImage | null> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => bitmap.close(),
      };
    } catch {
      // Fall through to HTMLImageElement when createImageBitmap cannot decode this input.
    }
  }
  if (typeof Image === "undefined" || typeof URL.createObjectURL !== "function") return null;
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Image decode failed"));
      el.src = url;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      release: () => URL.revokeObjectURL(url),
    };
  } catch {
    URL.revokeObjectURL(url);
    return null;
  }
}

function encodeCanvasBlob(canvas: HTMLCanvasElement, mime: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mime, mime === "image/jpeg" ? quality : undefined);
  });
}

// Serializes bitmap decoding across batches to bound peak mobile memory use.
let compressionQueue: Promise<unknown> = Promise.resolve();

function enqueueCompression<T>(work: () => Promise<T>): Promise<T> {
  const next = compressionQueue.then(work, work);
  compressionQueue = next.then(() => undefined, () => undefined);
  return next;
}

async function readHeaderBytes(file: File): Promise<Uint8Array> {
  const slice = file.slice(0, HEADER_PEEK_BYTES);
  if (typeof slice.arrayBuffer === "function") {
    return new Uint8Array(await slice.arrayBuffer());
  }
  return new Uint8Array(await new Response(slice).arrayBuffer());
}

/** Downscales and compresses large still raster images; falls back safely to the original file. */
export function compressImageFile(
  file: File,
  options: CompressImageOptions = {},
): Promise<CompressedImageResult> {
  return enqueueCompression(() => compressImageFileNow(file, options));
}

async function compressImageFileNow(
  file: File,
  options: CompressImageOptions,
): Promise<CompressedImageResult> {
  const untouched = (normalizedFile = file): CompressedImageResult => ({
    file: normalizedFile,
    originalFile: normalizedFile,
    compressed: false,
    originalSize: normalizedFile.size,
    finalSize: normalizedFile.size,
  });

  if (file.size <= 0 || file.size > IMAGE_MAX_DECODE_BYTES) return untouched();
  if (typeof document === "undefined" || typeof document.createElement !== "function") return untouched();

  let format: DetectedImageFormat | null;
  try {
    format = detectImageFormat(await readHeaderBytes(file), file.type);
  } catch {
    return untouched();
  }
  if (!format || format.animated) return untouched();

  // Fill in missing MIME from verified magic bytes so uploads keep their real image type.
  const typedFile = !file.type && format.mime
    ? new File([file], file.name, { type: format.mime, lastModified: file.lastModified })
    : file;

  if (format.width && format.height && format.width * format.height > IMAGE_MAX_DECODE_PIXELS) {
    return untouched(typedFile);
  }

  const maxEdge = options.maxEdge ?? IMAGE_MAX_EDGE_PX;
  const quality = options.quality ?? IMAGE_JPEG_QUALITY;
  const thresholdBytes = options.thresholdBytes ?? IMAGE_COMPRESS_THRESHOLD_BYTES;

  const decoded = await decodeImage(typedFile);
  if (!decoded) return untouched(typedFile);

  let canvas: HTMLCanvasElement | null = null;
  try {
    if (decoded.width <= 0 || decoded.height <= 0) return untouched(typedFile);
    if (decoded.width * decoded.height > IMAGE_MAX_DECODE_PIXELS) return untouched(typedFile);

    const target = computeTargetDimensions(decoded.width, decoded.height, maxEdge);
    if (!target.resized && typedFile.size <= thresholdBytes) return untouched(typedFile);

    canvas = document.createElement("canvas");
    canvas.width = target.width;
    canvas.height = target.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return untouched(typedFile);

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(decoded.source, 0, 0, target.width, target.height);

    const hasAlpha = format.mayHaveAlpha && canvasHasTransparency(ctx, target.width, target.height);
    const requestedMime = hasAlpha ? "image/png" : "image/jpeg";
    const blob = await encodeCanvasBlob(canvas, requestedMime, quality);
    if (!blob || blob.size <= 0 || blob.size >= typedFile.size) return untouched(typedFile);

    const actualMime = blob.type || requestedMime;
    const outFile = new File([blob], normalizedCompressedFilename(typedFile.name, actualMime), {
      type: actualMime,
      lastModified: typedFile.lastModified,
    });
    return {
      file: outFile,
      originalFile: typedFile,
      compressed: true,
      originalSize: typedFile.size,
      finalSize: outFile.size,
    };
  } catch {
    return untouched(typedFile);
  } finally {
    decoded.release();
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}
