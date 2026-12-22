import type { ToolResultObject } from "@microsoft/copilot-sdk";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";

import { compactImageResult } from "../compact-image-results.js";

type Binary = NonNullable<ToolResultObject["binaryResultsForLlm"]>[number];
type SkipFixture = { toolName?: string; data: string; mimeType?: string };

const WIDTH = 1600;
const HEIGHT = 900;
let largePng: Buffer;

function pixels(width: number, height: number, flat = false): Buffer {
  const data = Buffer.alloc(width * height * 4);
  let state = 0x12345678;
  const clamp = (value: number): number => Math.max(0, Math.min(255, value));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4;
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const noise = (state >>> 24) - 128;
      if (flat) {
        const value = x % 64 < 2 || y % 64 < 2 || (state >>> 24) < 40 ? 0 : 255;
        data[index] = data[index + 1] = data[index + 2] = value;
      } else {
        data[index] = clamp(Math.round(255 * x / (width - 1)) + Math.trunc(noise / 8));
        data[index + 1] = clamp(Math.round(255 * y / (height - 1)) + Math.trunc(noise / 8));
        data[index + 2] = clamp(Math.round((x + y) * 127 / (width + height - 2)) + Math.trunc(noise / 16));
      }
      data[index + 3] = 255;
    }
  }
  return data;
}

function png(data: Buffer, width: number, height: number): Promise<Buffer> {
  return sharp(data, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

function smallPng(): Promise<Buffer> {
  return png(pixels(8, 8), 8, 8);
}

function corruptPng(): string {
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300_000)])
    .toString("base64");
}

function pngChunk(type: string, data: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length);
  header.write(type, 4, 4, "ascii");
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(data, crc32(header.subarray(4))) >>> 0);
  return Buffer.concat([header, data, checksum]);
}

function animatedPng(source: Buffer): Buffer {
  const chunks: Array<{ type: string; data: Buffer; whole: Buffer }> = [];
  for (let offset = 8; offset + 12 <= source.length;) {
    const length = source.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > source.length) break;
    chunks.push({
      type: source.toString("ascii", offset + 4, offset + 8),
      data: source.subarray(offset + 8, end - 4),
      whole: source.subarray(offset, end),
    });
    offset = end;
  }
  const control = Buffer.alloc(8);
  control.writeUInt32BE(2);
  const frame = (sequence: number): Buffer => {
    const data = Buffer.alloc(26);
    data.writeUInt32BE(sequence);
    data.writeUInt32BE(source.readUInt32BE(16), 4);
    data.writeUInt32BE(source.readUInt32BE(20), 8);
    data.writeUInt16BE(1, 20);
    data.writeUInt16BE(10, 22);
    return pngChunk("fcTL", data);
  };
  const imageData = chunks.filter(({ type }) => type === "IDAT").map(({ data }) => data);
  const parts = [source.subarray(0, 8)];
  let started = false;
  for (const chunk of chunks) {
    if (chunk.type === "IDAT" && !started) {
      parts.push(pngChunk("acTL", control), frame(0));
      started = true;
    }
    if (chunk.type === "IEND") {
      parts.push(frame(1));
      for (let index = 0; index < imageData.length; index++) {
        const sequence = Buffer.alloc(4);
        sequence.writeUInt32BE(index + 2);
        parts.push(pngChunk("fdAT", Buffer.concat([sequence, imageData[index]])));
      }
    }
    parts.push(chunk.whole);
  }
  return Buffer.concat(parts);
}

function image(data: string, mimeType = "image/png"): Binary {
  return { type: "image", data, mimeType };
}

function result(binary: Binary[]): ToolResultObject {
  return { textResultForLlm: "result", resultType: "success", binaryResultsForLlm: binary };
}

beforeAll(async () => {
  largePng = await png(pixels(WIDTH, HEIGHT), WIDTH, HEIGHT);
});

describe("compactImageResult", () => {
  it("converts a noisy opaque RGBA PNG without changing dimensions or other entries", async () => {
    const resource: Binary = { type: "resource", data: largePng.toString("base64"), mimeType: "image/png" };
    const corrupt = image(corruptPng());
    const candidate = { ...image(largePng.toString("base64")), description: "screenshot" };
    const small = image((await smallPng()).toString("base64"));
    const binary = [resource, corrupt, candidate, small];
    const input = { ...result(binary), sessionLog: "session" };

    const converted = await compactImageResult("view", input);

    const output = converted?.binaryResultsForLlm?.[2];
    if (!converted || !output) throw new Error("Expected a compacted image");
    expect(converted).toMatchObject({ textResultForLlm: "result", resultType: "success", sessionLog: "session" });
    expect([0, 1, 3].map((index) => converted.binaryResultsForLlm?.[index])).toEqual([resource, corrupt, small]);
    expect(output).toMatchObject({ description: "screenshot", mimeType: "image/jpeg" });
    expect(output.data.length).toBeLessThan(500_000);
    expect(input.binaryResultsForLlm?.[2]).toBe(candidate);
    expect(await sharp(Buffer.from(output.data, "base64")).metadata())
      .toMatchObject({ width: WIDTH, height: HEIGHT, format: "jpeg", chromaSubsampling: "4:4:4" });
  });

  it("converts a PNG with a different ICC profile to sRGB", async () => {
    const encoded = await sharp(pixels(512, 384), { raw: { width: 512, height: 384, channels: 4 } })
      .withIccProfile("p3").png().toBuffer();
    expect((await sharp(encoded).metadata()).hasProfile).toBe(true);
    const converted = await compactImageResult("view", result([image(encoded.toString("base64"))]));
    const output = converted?.binaryResultsForLlm?.[0];
    if (!output) throw new Error("Expected a compacted image");
    expect(await sharp(Buffer.from(output.data, "base64")).metadata()).toMatchObject({ space: "srgb", hasProfile: false });
  });

  const skipCases: Array<[string, () => Promise<SkipFixture>]> = [
    ["small PNG", async () => ({ data: (await smallPng()).toString("base64") })],
    ["transparent PNG", async () => {
      const data = pixels(512, 384);
      data[3] = 254;
      const encoded = await png(data, 512, 384);
      expect(encoded.toString("base64").length).toBeGreaterThan(300_000);
      expect((await sharp(encoded).stats()).isOpaque).toBe(false);
      return { data: encoded.toString("base64") };
    }],
    ["16-bit PNG with almost-opaque alpha", async () => {
      const data = Uint16Array.from(pixels(512, 384), (value) => value * 257);
      data[3] = 65534;
      const encoded = await sharp(data, { raw: { width: 512, height: 384, channels: 4 } })
        .toColourspace("rgb16").png().toBuffer();
      expect(encoded.toString("base64").length).toBeGreaterThan(300_000);
      expect((await sharp(encoded).metadata()).depth).toBe("ushort");
      expect((await sharp(encoded).stats()).isOpaque).toBe(false);
      return { data: encoded.toString("base64") };
    }],
    ["already JPEG", async () => {
      const encoded = await sharp(largePng).jpeg({ quality: 90, chromaSubsampling: "4:4:4" }).toBuffer();
      expect(encoded.toString("base64").length).toBeGreaterThan(300_000);
      return { data: encoded.toString("base64"), mimeType: "image/jpeg" };
    }],
    ["flat PNG smaller than JPEG", async () => {
      const encoded = await png(pixels(WIDTH, HEIGHT, true), WIDTH, HEIGHT);
      const data = encoded.toString("base64");
      const jpeg = await sharp(encoded).jpeg({ quality: 70, chromaSubsampling: "4:4:4" }).toBuffer();
      expect(data.length).toBeGreaterThan(300_000);
      expect(jpeg.toString("base64").length).toBeGreaterThan(data.length);
      return { data };
    }],
    ["image_generation tool", async () => ({ toolName: "image_generation", data: largePng.toString("base64") })],
    ["corrupt PNG bytes", async () => ({ data: corruptPng() })],
    ["animated PNG", async () => ({ data: animatedPng(largePng).toString("base64") })],
  ];

  it.each(skipCases)("returns undefined for %s", async (_name, makeFixture) => {
    const { toolName = "view", data, mimeType } = await makeFixture();
    await expect(compactImageResult(toolName, result([image(data, mimeType)]))).resolves.toBeUndefined();
  });
});
