import { mkdir, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import type { TransformedEntry } from "../event-transform.js";
import {
  clearImageDimensionsCacheForTests,
  readImageDimensionsFromFile,
  readImageDimensionsFromFileSync,
} from "../image-dimensions.js";
import {
  getOutboundAttachmentDir,
  getSessionFilesDir,
  getSessionGeneratedImagesDir,
} from "../outbound-attachments.js";
import { readMessagesFromDisk } from "../session-disk-reader.js";
import { enrichSessionImageDimensions } from "../session-image-dimensions.js";
import { publishMermaidArtifact, publishVisualArtifact, type PublishedVisualArtifact } from "../visual-artifacts.js";
import { makeTestDir } from "./helpers.js";
import { createTestApp } from "./test-app.js";

const SESSION_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const OTHER_SESSION_ID = "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee";
const SESSION_URL = `/api/sessions/${SESSION_ID}`;
const STAGED_SESSION_URL = `/staging/example${SESSION_URL}`;
const WIDTH = 640;
const HEIGHT = 360;
const SIZE = { width: WIDTH, height: HEIGHT };
const ROTATED_SIZE = { width: HEIGHT, height: WIDTH };

function pngHeader(width = WIDTH, height = HEIGHT): Buffer {
  const header = Buffer.alloc(24);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(header);
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

function gifHeader(): Buffer {
  const header = Buffer.alloc(10);
  header.write("GIF89a");
  header.writeUInt16LE(WIDTH, 6);
  header.writeUInt16LE(HEIGHT, 8);
  return header;
}

function bmpHeader(height: number): Buffer {
  const header = Buffer.alloc(26);
  header.write("BM");
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(WIDTH, 18);
  header.writeInt32LE(height, 22);
  return header;
}

function webpHeader(chunk: "VP8 " | "VP8L" | "VP8X"): Buffer {
  const header = Buffer.alloc(30);
  header.write("RIFF");
  header.write(`WEBP${chunk}`, 8);
  if (chunk === "VP8 ") {
    Buffer.from([0x9d, 0x01, 0x2a]).copy(header, 23);
    header.writeUInt16LE(WIDTH, 26);
    header.writeUInt16LE(HEIGHT, 28);
  } else if (chunk === "VP8L") {
    header[20] = 0x2f;
    header.writeUInt32LE((WIDTH - 1) | ((HEIGHT - 1) << 14), 21);
  } else {
    header.writeUIntLE(WIDTH - 1, 24, 3);
    header.writeUIntLE(HEIGHT - 1, 27, 3);
  }
  return header;
}

function jpegSegment(marker: number, payload: Buffer): Buffer {
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
}

function jpegFrame(width = WIDTH, height = HEIGHT): Buffer {
  const payload = Buffer.from([8, 0, 0, 0, 0, 1, 1, 0x11, 0]);
  payload.writeUInt16BE(height, 1);
  payload.writeUInt16BE(width, 3);
  return jpegSegment(0xc0, payload);
}

function jpeg(...segments: Buffer[]): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8]), ...segments, Buffer.from([0xff, 0xd9])]);
}

function exifEntry(tiff: Buffer, offset: number, tag: number, type: number, value: number): void {
  tiff.writeUInt16LE(tag, offset);
  tiff.writeUInt16LE(type, offset + 2);
  tiff.writeUInt32LE(1, offset + 4);
  tiff.writeUInt32LE(value, offset + 8);
}

function exifSegment(orientation: number, thumbnail?: Buffer): Buffer {
  const tiff = Buffer.alloc(thumbnail ? 56 + thumbnail.length : 26);
  tiff.write("II");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  exifEntry(tiff, 10, 0x0112, 3, orientation);
  if (thumbnail) {
    tiff.writeUInt32LE(26, 22);
    tiff.writeUInt16LE(2, 26);
    exifEntry(tiff, 28, 0x0201, 4, 56);
    exifEntry(tiff, 40, 0x0202, 4, thumbnail.length);
    thumbnail.copy(tiff, 56);
  }
  return jpegSegment(0xe1, Buffer.concat([Buffer.from("Exif\0\0"), tiff]));
}

async function saveImage(dir: string, name: string, data = pngHeader()): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), data);
}

function publishImage(copilotHome: string, apiBasePath?: string): PublishedVisualArtifact {
  const published = publishVisualArtifact({
    copilotHome, sessionId: SESSION_ID, kind: "image", title: "Chart",
    mimeType: "image/png", content: pngHeader().toString("base64"), apiBasePath,
  });
  if (!published.ok) throw new Error(published.error);
  return published.value;
}

afterEach(clearImageDimensionsCacheForTests);

describe("file image dimensions", () => {
  it.each([
    ["PNG", pngHeader(), SIZE],
    ["GIF", gifHeader(), SIZE],
    ["BMP", bmpHeader(HEIGHT), SIZE],
    ["top-down BMP", bmpHeader(-HEIGHT), SIZE],
    ["lossy WebP", webpHeader("VP8 "), SIZE],
    ["lossless WebP", webpHeader("VP8L"), SIZE],
    ["extended WebP", webpHeader("VP8X"), SIZE],
    ["JPEG", jpeg(jpegFrame()), SIZE],
    ["JPEG with more than 70 KiB of metadata, fill bytes and standalone markers", jpeg(
      jpegSegment(0xe2, Buffer.alloc(60 * 1024)),
      jpegSegment(0xed, Buffer.alloc(12 * 1024)),
      Buffer.from([0xff, 0xff, 0x01, 0xff, 0xd0]),
      jpegFrame(),
    ), SIZE],
    ["JPEG with EXIF orientation 6", jpeg(exifSegment(6), jpegFrame()), ROTATED_SIZE],
    ["JPEG with EXIF orientation 8", jpeg(exifSegment(8), jpegFrame()), ROTATED_SIZE],
    ["JPEG with an embedded EXIF thumbnail", jpeg(exifSegment(1, jpeg(jpegFrame(80, 60))), jpegFrame()), SIZE],
  ] as const)("reads %s with both file readers", async (_label, data, expected) => {
    const file = join(makeTestDir("image-header"), "image");
    await writeFile(file, data);
    await expect(readImageDimensionsFromFile(file)).resolves.toEqual(expected);
    expect(readImageDimensionsFromFileSync(file)).toEqual(expected);
  });

  it.each([
    ["empty file", Buffer.alloc(0)],
    ["JPEG with a truncated segment", jpeg(Buffer.from([0xff, 0xe2, 0x01, 0xff]), jpegFrame())],
    ["JPEG with no frame before scan data", jpeg(Buffer.from([0xff, 0xda]), jpegFrame())],
    ["JPEG with too many fill bytes", jpeg(Buffer.alloc(1024, 0xff), jpegFrame())],
    ["PNG with a zero dimension", pngHeader(0, HEIGHT)],
  ] as const)("returns no dimensions for a %s", async (_label, data) => {
    const file = join(makeTestDir("invalid-image-header"), "image");
    await writeFile(file, data);
    await expect(readImageDimensionsFromFile(file)).resolves.toBeUndefined();
    expect(readImageDimensionsFromFileSync(file)).toBeUndefined();
  });

  it("reuses cached dimensions until either mtime or size changes", async () => {
    const file = join(makeTestDir("cached-image-header"), "image.png");
    const firstMtime = new Date("2026-01-01T00:00:00Z");
    const nextMtime = new Date("2026-01-01T00:01:00Z");
    await writeFile(file, pngHeader());
    await utimes(file, firstMtime, firstMtime);
    await expect(readImageDimensionsFromFile(file)).resolves.toEqual(SIZE);

    await writeFile(file, pngHeader(800, 600));
    await utimes(file, firstMtime, firstMtime);
    await expect(readImageDimensionsFromFile(file)).resolves.toEqual(SIZE);

    await utimes(file, nextMtime, nextMtime);
    await expect(readImageDimensionsFromFile(file)).resolves.toEqual({ width: 800, height: 600 });

    await writeFile(file, Buffer.concat([pngHeader(120, 80), Buffer.alloc(1)]));
    await utimes(file, nextMtime, nextMtime);
    await expect(readImageDimensionsFromFile(file)).resolves.toEqual({ width: 120, height: 80 });
  });
});

describe("session image dimension enrichment", () => {
  it("backfills legacy visual cards and user uploads without replacing valid dimensions", async () => {
    const copilotHome = makeTestDir("image-entries");
    const files = getSessionFilesDir(copilotHome, SESSION_ID);
    const images = getSessionGeneratedImagesDir(copilotHome, SESSION_ID);
    const { width: _width, height: _height, ...published } = publishImage(copilotHome, "/staging/example/api");
    await Promise.all([
      saveImage(files, "upload.png"),
      saveImage(files, "blob", pngHeader(128, 96)),
      saveImage(images, "generated.png", pngHeader(720, 480)),
    ]);

    const generatedUrl = `${SESSION_URL}/images/generated.png`;
    const generated = {
      ...published, artifactId: "generated-generated.png", url: generatedUrl, downloadUrl: `${generatedUrl}?download`,
    };
    const attachments: NonNullable<TransformedEntry["attachments"]> = [
      { type: "file", path: join(copilotHome, "upload.png"), displayName: "upload.png" },
      { type: "blob", mimeType: "image/png", displayName: "blob" },
      { type: "blob", mimeType: "image/png", displayName: "upload.png", width: 320, height: 180 },
    ];
    const entries: TransformedEntry[] = [
      { id: "visual", type: "visual", visual: published },
      { id: "generated", type: "visual", visual: generated },
      { id: "user", type: "message", role: "user", attachments },
    ];

    expect(await enrichSessionImageDimensions(copilotHome, SESSION_ID, entries)).toEqual({
      [`${SESSION_URL}/visuals/${published.artifactId}`]: SIZE,
      [generatedUrl]: { width: 720, height: 480 },
    });
    expect(published).toMatchObject(SIZE);
    expect(generated).toMatchObject({ width: 720, height: 480 });
    expect(attachments).toMatchObject([SIZE, { width: 128, height: 96 }, { width: 320, height: 180 }]);
  });

  it("indexes markdown images, inline attachment links and HTML images by canonical URL", async () => {
    const copilotHome = makeTestDir("inline-image-dimensions");
    const artifact = publishImage(copilotHome, "/staging/example/api");
    await Promise.all([
      saveImage(getSessionFilesDir(copilotHome, SESSION_ID), "upload.png"),
      saveImage(getOutboundAttachmentDir(copilotHome, SESSION_ID), "chart final.png", pngHeader(800, 600)),
      saveImage(getSessionGeneratedImagesDir(copilotHome, SESSION_ID), "generated.png", pngHeader(720, 480)),
    ]);
    const upload = `${SESSION_URL}/files/upload.png`;
    const chart = `${SESSION_URL}/attachments/chart%20final.png`;
    const generated = `${SESSION_URL}/images/generated.png`;
    const content = `![Upload](${upload} "Photo")\n[Chart](/staging/example${chart}?retry=1)\n![Visual](${artifact.url})`;
    const entries: TransformedEntry[] = [
      { id: "message", type: "message", content },
      { id: "completion", type: "completion", content: `<img alt="Result" src='${generated}'>` },
    ];

    expect(await enrichSessionImageDimensions(copilotHome, SESSION_ID, entries)).toEqual({
      [upload]: SIZE,
      [chart]: { width: 800, height: 600 },
      [generated]: { width: 720, height: 480 },
      [`${SESSION_URL}/visuals/${artifact.artifactId}`]: SIZE,
    });
  });

  it("ignores malformed and cross-session URLs, downloads, traversal and non-image links", async () => {
    const copilotHome = makeTestDir("rejected-image-urls");
    const files = getSessionFilesDir(copilotHome, SESSION_ID);
    const outgoing = getOutboundAttachmentDir(copilotHome, SESSION_ID);
    const artifact = publishImage(copilotHome);
    await Promise.all([
      saveImage(files, "hidden.png"),
      saveImage(outgoing, "..hidden.png"),
      saveImage(outgoing, "invalid%zz.png"),
      saveImage(outgoing, "notes.txt"),
      saveImage(getSessionFilesDir(copilotHome, OTHER_SESSION_ID), "hidden.png"),
    ]);
    const content = [
      `![](${SESSION_URL}/attachments/invalid%zz.png)`,
      `![](${SESSION_URL}/attachments/%2e%2ehidden.png)`,
      `![](${SESSION_URL}/attachments/..%2fhidden.png)`,
      `![](/api/sessions/${OTHER_SESSION_ID}/files/hidden.png)`,
      `![](${artifact.downloadUrl})`,
      `[Notes](${SESSION_URL}/attachments/notes.txt)`,
      `[File](${SESSION_URL}/files/hidden.png)`,
      `Bare URL: ${artifact.url}`,
    ].join("\n");

    await expect(enrichSessionImageDimensions(copilotHome, SESSION_ID, [{ id: "message", type: "message", content }]))
      .resolves.toBeUndefined();
  });

  it("limits unique lookups including misses without charging for aliases of the same URL", async () => {
    const copilotHome = makeTestDir("bounded-image-urls");
    const files = getSessionFilesDir(copilotHome, SESSION_ID);
    await Promise.all(["first.png", "last.png", "past-limit.png"].map((name) => saveImage(files, name)));
    const content = [
      `![](${SESSION_URL}/files/first.png)`,
      ...Array.from({ length: 100 }, (_, i) => `![](${STAGED_SESSION_URL}/files/first.png?retry=${i})`),
      ...Array.from({ length: 98 }, (_, i) => `![](${SESSION_URL}/files/missing-${i}.png)`),
      `![](${SESSION_URL}/files/last.png)`,
      `![](${SESSION_URL}/files/past-limit.png)`,
    ].join("\n");

    expect(await enrichSessionImageDimensions(copilotHome, SESSION_ID, [{ id: "message", type: "message", content }]))
      .toEqual({ [`${SESSION_URL}/files/first.png`]: SIZE, [`${SESSION_URL}/files/last.png`]: SIZE });
  });
});

describe("session image HTTP responses", () => {
  it("returns image dimensions on the latest page and around a source event", async () => {
    const copilotHome = makeTestDir("image-history-api");
    const files = getSessionFilesDir(copilotHome, SESSION_ID);
    const url = `${SESSION_URL}/files/upload.png`;
    await saveImage(files, "upload.png");
    const event = {
      id: "reply-1", type: "assistant.message", timestamp: "2026-01-01T00:00:00Z",
      data: { content: `![Upload](${url})` },
    };
    await writeFile(join(dirname(files), "events.jsonl"), `${JSON.stringify(event)}\n`);
    const { app, ctx } = createTestApp({ copilotHome });
    ctx.sessionManager.readMessagesFromDisk = (id, opts) => readMessagesFromDisk({
      copilotHome,
      eventBusRegistry: ctx.eventBusRegistry,
      resolveEffectiveSessionCwdFromWorkspaceYaml: () => undefined,
      recordSpan: () => {},
      persistLastVisibleActivityAt: () => {},
    }, id, opts);

    for (const query of ["limit=10", "aroundEventId=reply-1"]) {
      const { body } = await request(app).get(`${SESSION_URL}/messages-fast?${query}`).expect(200);
      expect(body.imageDimensions).toEqual({ [url]: SIZE });
    }
  });

  it("serves published image metadata and applies image caching only on successful sends", async () => {
    const copilotHome = makeTestDir("image-cache-api");
    const artifact = publishImage(copilotHome);
    const diagram = publishMermaidArtifact({ copilotHome, sessionId: SESSION_ID, title: "Flow", source: "graph TD; A-->B" });
    if (!diagram.ok) throw new Error(diagram.error);
    const fileUrl = `${SESSION_URL}/files/upload.png`;
    await saveImage(getSessionFilesDir(copilotHome, SESSION_ID), "upload.png");
    const { app } = createTestApp({ copilotHome });

    expect(artifact).toMatchObject(SIZE);
    const { body } = await request(app).get(artifact.metaUrl).expect(200);
    expect(body).toMatchObject(SIZE);
    await request(app).get(artifact.url).expect(200)
      .expect("Cache-Control", "private, max-age=31536000, immutable")
      .expect("X-Content-Type-Options", "nosniff");
    await request(app).get(fileUrl).expect(200).expect("Cache-Control", "private, max-age=3600");
    for (const url of [artifact.downloadUrl, diagram.value.url]) {
      const { headers } = await request(app).get(url).expect(200);
      expect(headers["cache-control"] ?? "").not.toContain("immutable");
    }
    for (const url of [artifact.url, fileUrl]) {
      await request(app).get(url).set("Range", "bytes=1024-").expect(416).expect("Cache-Control", "no-store");
    }
  });
});
