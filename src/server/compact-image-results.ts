import type { ToolResultObject } from "@microsoft/copilot-sdk";

import { sniffImageMimeFromBase64 } from "./image-mime.js";

const MIN_PNG_BASE64_LENGTH = 300_000;
const MAX_JPEG_BASE64_LENGTH = 500_000;
const JPEG_QUALITIES = [90, 80, 70];

type SharpFactory = typeof import("sharp")["default"];
let sharpPromise: Promise<SharpFactory | undefined> | undefined;

function loadSharp(): Promise<SharpFactory | undefined> {
  return sharpPromise ??= import("sharp").then((module) => {
    if (typeof module.default !== "function") throw new Error("sharp did not export an image factory");
    return module.default;
  }).catch((error: unknown) => {
    console.warn("[compact-image-results] Could not load sharp:", error instanceof Error ? error.message : String(error));
    return undefined;
  });
}

function isAnimatedPng(bytes: Buffer): boolean {
  // libvips may report only the default PNG frame; APNG stores its frame markers in chunks.
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    if (type === "acTL" || type === "fcTL" || type === "fdAT") return true;
    if (type === "IEND") break;
    offset += 12 + length;
  }
  return false;
}

async function compactPng(sharp: SharpFactory, bytes: Buffer, originalLength: number): Promise<string | undefined> {
  const image = sharp(bytes);
  const metadata = await image.metadata();
  if ((metadata.pages ?? 1) > 1 || (metadata.pageHeight !== undefined && metadata.pageHeight < metadata.height)) {
    return undefined;
  }
  // Raw output is 8-bit, so check 16-bit alpha before it can round up to opaque.
  if (metadata.hasAlpha && metadata.depth !== "uchar" && !(await image.stats()).isOpaque) return undefined;

  const { data, info } = await image.toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
  const raw = { width: info.width, height: info.height, channels: info.channels };
  if (!(await sharp(data, { raw }).stats()).isOpaque) return undefined;

  let smallest: Buffer | undefined;
  let smallestLength = Infinity;
  for (const quality of JPEG_QUALITIES) {
    const jpeg = await sharp(data, { raw }).jpeg({ quality, chromaSubsampling: "4:4:4" }).toBuffer();
    const length = Math.ceil(jpeg.length / 3) * 4;
    if (length < smallestLength) {
      smallest = jpeg;
      smallestLength = length;
    }
    if (length <= MAX_JPEG_BASE64_LENGTH) break;
  }
  if (!smallest || smallestLength * 5 > originalLength * 4) return undefined;
  return smallest.toString("base64");
}

/** Return undefined when unchanged so callers can leave the original tool result in place. */
export async function compactImageResult(toolName: string, result: ToolResultObject): Promise<ToolResultObject | undefined> {
  if (toolName === "image_generation" || !Array.isArray(result?.binaryResultsForLlm)) return undefined;
  const binary = result.binaryResultsForLlm;
  let next: ToolResultObject["binaryResultsForLlm"];
  for (let index = 0; index < binary.length; index++) {
    const entry = binary[index];
    if (entry?.type !== "image" || typeof entry.data !== "string" || entry.data.length <= MIN_PNG_BASE64_LENGTH
      || sniffImageMimeFromBase64(entry.data) !== "image/png") continue;
    try {
      const base64 = entry.data.trim().replace(/^data:[^;,]*;base64,/i, "").replace(/\s+/g, "");
      if (base64.length <= MIN_PNG_BASE64_LENGTH) continue;
      const bytes = Buffer.from(base64, "base64");
      if (isAnimatedPng(bytes)) continue;
      const sharp = await loadSharp();
      if (!sharp) continue;
      const data = await compactPng(sharp, bytes, base64.length);
      if (data !== undefined) {
        next ??= binary.slice();
        next[index] = { ...entry, data, mimeType: "image/jpeg" };
      }
    } catch {
      continue;
    }
  }
  return next ? { ...result, binaryResultsForLlm: next } : undefined;
}
