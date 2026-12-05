import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compressImageFile,
  computeTargetDimensions,
  detectImageFormat,
  normalizedCompressedFilename,
} from "./image-compression";

function pngHeader(width: number, height: number, extraChunk?: string): Uint8Array<ArrayBuffer> {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const buf = new Uint8Array(new ArrayBuffer(extraChunk ? 45 : 33));
  buf.set(sig, 0);
  const view = new DataView(buf.buffer);
  view.setUint32(8, 13, false); // IHDR length
  buf.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  if (extraChunk) {
    view.setUint32(33, 0, false);
    for (let i = 0; i < 4; i += 1) buf[37 + i] = extraChunk.charCodeAt(i);
  }
  return buf;
}

function webpHeader(animated: boolean): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(24));
  buf.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  buf.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  buf.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  buf[20] = animated ? 0x02 : 0x00;
  return buf;
}

function jpegBytes(size = 100): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(size));
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  return buf;
}

function mockCanvasEnvironment(options: {
  width: number;
  height: number;
  hasAlpha?: boolean;
  outputSize?: number;
  outputMime?: string;
  onEncode?: (mime: string, width: number, height: number) => void;
}) {
  const close = vi.fn();
  vi.stubGlobal("createImageBitmap", vi.fn(async () => ({
    width: options.width,
    height: options.height,
    close,
  })));
  const alphaValue = options.hasAlpha ? 128 : 255;
  const ctx = {
    imageSmoothingEnabled: false,
    imageSmoothingQuality: "low",
    drawImage: vi.fn(),
    getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let i = 3; i < data.length; i += 4) data[i] = alphaValue;
      return { data };
    }),
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(() => ctx),
    toBlob: vi.fn((cb: (blob: Blob | null) => void, mime?: string) => {
      options.onEncode?.(mime ?? "", canvas.width, canvas.height);
      const actualMime = options.outputMime ?? mime ?? "image/jpeg";
      const outBytes = new Uint8Array(options.outputSize ?? 512);
      cb(new Blob([outBytes], { type: actualMime }));
    }),
  };
  vi.stubGlobal("document", {
    createElement: vi.fn(() => canvas),
  });
  return { close, canvas, ctx };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("detectImageFormat", () => {
  it("recognizes still formats from magic bytes and flags animated or excluded types", () => {
    expect(detectImageFormat(jpegBytes(), "")).toEqual({
      mime: "image/jpeg",
      animated: false,
      mayHaveAlpha: false,
    });
    expect(detectImageFormat(pngHeader(800, 600, "IDAT"), "image/png")).toEqual({
      mime: "image/png",
      animated: false,
      mayHaveAlpha: true,
      width: 800,
      height: 600,
    });
    expect(detectImageFormat(pngHeader(800, 600, "acTL"), "image/png")?.animated).toBe(true);
    // An inconclusive PNG peek without IDAT conservatively skips compression to protect APNGs.
    expect(detectImageFormat(pngHeader(800, 600), "image/png")?.animated).toBe(true);
    expect(detectImageFormat(webpHeader(false), "image/webp")?.animated).toBe(false);
    expect(detectImageFormat(webpHeader(true), "image/webp")?.animated).toBe(true);
    expect(detectImageFormat(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]), "image/gif")).toBeNull();
    expect(detectImageFormat(new Uint8Array([0x3c, 0x73, 0x76, 0x67]), "image/svg+xml")).toBeNull();
  });
});

describe("computeTargetDimensions", () => {
  it.each([
    [5712, 4284, 2048, 2048, 1536, true],
    [4284, 5712, 2048, 1536, 2048, true],
    [2048, 1536, 2048, 2048, 1536, false],
    [1200, 800, 2048, 1200, 800, false],
  ])("scales %ix%i with maxEdge=%i -> %ix%i (resized=%s)", (w, h, max, ew, eh, resized) => {
    expect(computeTargetDimensions(w, h, max)).toEqual({ width: ew, height: eh, resized });
  });
});

describe("normalizedCompressedFilename", () => {
  it("keeps matching extensions and updates mismatched ones to the output MIME", () => {
    expect(normalizedCompressedFilename("photo.JPEG", "image/jpeg")).toBe("photo.JPEG");
    expect(normalizedCompressedFilename("screen.png", "image/jpeg")).toBe("screen.jpg");
    expect(normalizedCompressedFilename("photo.heic", "image/jpeg")).toBe("photo.jpg");
    expect(normalizedCompressedFilename("diagram.webp", "image/png")).toBe("diagram.png");
    expect(normalizedCompressedFilename("clipboard", "image/jpeg")).toBe("clipboard.jpg");
  });
});

describe("compressImageFile", () => {
  it("downscales large JPEGs, releases bitmap/canvas memory, and restores missing MIME", async () => {
    const encoded: Array<{ mime: string; width: number; height: number }> = [];
    const { close, canvas } = mockCanvasEnvironment({
      width: 5712,
      height: 4284,
      outputSize: 400_000,
      onEncode: (mime, width, height) => encoded.push({ mime, width, height }),
    });
    const raw = new File([jpegBytes(6_000_000)], "photo.jpg", { type: "" });

    const result = await compressImageFile(raw);
    expect(result.compressed).toBe(true);
    expect(result.originalSize).toBe(6_000_000);
    expect(result.finalSize).toBe(400_000);
    expect(result.file.type).toBe("image/jpeg");
    expect(result.file.name).toBe("photo.jpg");
    expect(result.originalFile.type).toBe("image/jpeg");
    expect(encoded).toEqual([{ mime: "image/jpeg", width: 2048, height: 1536 }]);
    expect(close).toHaveBeenCalledOnce();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
  });

  it("skips small images within maxEdge and threshold without re-encoding", async () => {
    const { canvas } = mockCanvasEnvironment({ width: 1200, height: 800, outputSize: 100 });
    const raw = new File([jpegBytes(200_000)], "small.jpg", { type: "image/jpeg" });

    const result = await compressImageFile(raw);
    expect(result.compressed).toBe(false);
    expect(result.file).toBe(raw);
    expect(canvas.toBlob).not.toHaveBeenCalled();
  });

  it("preserves PNG for transparent images and converts large opaque PNGs to JPEG", async () => {
    const mimes: string[] = [];
    mockCanvasEnvironment({
      width: 400,
      height: 300,
      hasAlpha: true,
      outputSize: 50_000,
      onEncode: (mime) => mimes.push(mime),
    });
    const transparentPng = new File([pngHeader(400, 300, "IDAT"), new Uint8Array(2_000_000)], "ui.png", { type: "image/png" });
    const alphaRes = await compressImageFile(transparentPng);
    expect(alphaRes.compressed).toBe(true);
    expect(alphaRes.file.type).toBe("image/png");
    expect(alphaRes.file.name).toBe("ui.png");

    mockCanvasEnvironment({
      width: 400,
      height: 300,
      hasAlpha: false,
      outputSize: 50_000,
      onEncode: (mime) => mimes.push(mime),
    });
    const opaquePng = new File([pngHeader(400, 300, "IDAT"), new Uint8Array(2_000_000)], "scan.png", { type: "image/png" });
    const opaqueRes = await compressImageFile(opaquePng);
    expect(opaqueRes.compressed).toBe(true);
    expect(opaqueRes.file.type).toBe("image/jpeg");
    expect(opaqueRes.file.name).toBe("scan.jpg");
    expect(mimes).toEqual(["image/png", "image/jpeg"]);
  });

  it("uses actual blob MIME when canvas falls back, keeps original if larger, and skips APNG", async () => {
    mockCanvasEnvironment({ width: 3000, height: 2000, outputSize: 100_000, outputMime: "image/png" });
    const largeJpeg = new File([jpegBytes(2_000_000)], "shot.jpg", { type: "image/jpeg" });
    const fallbackRes = await compressImageFile(largeJpeg);
    expect(fallbackRes.file.type).toBe("image/png");
    expect(fallbackRes.file.name).toBe("shot.png");

    mockCanvasEnvironment({ width: 3000, height: 2000, outputSize: 3_000_000 });
    const largerRes = await compressImageFile(largeJpeg);
    expect(largerRes.compressed).toBe(false);
    expect(largerRes.file).toBe(largeJpeg);

    const apng = new File([pngHeader(3000, 2000, "acTL"), new Uint8Array(2_000_000)], "anim.png", { type: "image/png" });
    const apngRes = await compressImageFile(apng);
    expect(apngRes.compressed).toBe(false);
    expect(apngRes.file).toBe(apng);
  });
});
