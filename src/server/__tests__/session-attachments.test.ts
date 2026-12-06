import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { publishOutboundAttachment } from "../outbound-attachments.js";
import { publishMermaidArtifact, publishVegaLiteArtifact, publishVisualArtifact } from "../visual-artifacts.js";
import { clearSessionAttachmentsCache, listSessionAttachments } from "../session-attachments.js";
import { makeTestDir } from "./helpers.js";

const SESSION_ID = "11111111-2222-3333-4444-555555555555";
const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

afterEach(() => {
  clearSessionAttachmentsCache();
});

describe("listSessionAttachments", () => {
  it("lists outbound files, visuals, generated images and verified user uploads while excluding agent scratch files", async () => {
    const copilotHome = makeTestDir("session-attachments");
    const sessionDir = join(copilotHome, "session-state", SESSION_ID);
    const filesDir = join(sessionDir, "files");
    const imagesDir = join(sessionDir, "images");
    mkdirSync(filesDir, { recursive: true });
    mkdirSync(imagesDir, { recursive: true });

    const outboundHtml = publishOutboundAttachment({
      copilotHome,
      sessionId: SESSION_ID,
      content: "# Summary\n",
      displayName: "report.md",
    });
    const outboundSvg = publishOutboundAttachment({
      copilotHome,
      sessionId: SESSION_ID,
      content: "<svg xmlns='http://www.w3.org/2000/svg'/>",
      displayName: "diagram.svg",
    });
    const outboundDup = publishOutboundAttachment({
      copilotHome,
      sessionId: SESSION_ID,
      content: "# Summary v2\n",
      displayName: "report.md",
    });
    expect(outboundHtml.ok && outboundSvg.ok && outboundDup.ok).toBe(true);

    const visualImage = publishVisualArtifact({
      copilotHome,
      sessionId: SESSION_ID,
      kind: "image",
      title: "Latency chart",
      mimeType: "image/png",
      content: TINY_PNG_BASE64,
      displayName: "latency.png",
      caption: "P95 across runs",
    });
    const visualMermaid = publishMermaidArtifact({
      copilotHome,
      sessionId: SESSION_ID,
      title: "Request flow",
      source: "graph TD\n  A --> B",
    });
    const visualVega = publishVegaLiteArtifact({
      copilotHome,
      sessionId: SESSION_ID,
      title: "Stage breakdown",
      spec: JSON.stringify({
        $schema: "https://vega.github.io/schema/vega-lite/v5.json",
        data: { values: [{ stage: "A", count: 3 }] },
        mark: "bar",
        encoding: { x: { field: "stage", type: "nominal" }, y: { field: "count", type: "quantitative" } },
      }),
    });
    expect(visualImage.ok && visualMermaid.ok && visualVega.ok).toBe(true);

    // Corrupt visual metadata and non-raster generated image should be ignored cleanly.
    const visualsDir = join(filesDir, "visuals");
    writeFileSync(join(visualsDir, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.meta.json"), "{not-json", "utf8");
    writeFileSync(join(imagesDir, "render-01.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
    writeFileSync(join(imagesDir, "notes.txt"), "not a raster image", "utf8");

    // Mix user-attached files with agent scratch scripts in files/.
    writeFileSync(join(filesDir, "photo.png"), Buffer.from(TINY_PNG_BASE64, "base64"));
    writeFileSync(join(filesDir, "notes.csv"), "a,b\n1,2\n", "utf8");
    writeFileSync(join(filesDir, "scratch_helper.py"), "print('internal')", "utf8");

    const userFilePath = join(filesDir, "notes.csv");
    const events = [
      JSON.stringify({
        id: "evt-u1",
        type: "user.message",
        timestamp: "2026-12-01T10:00:00.000Z",
        data: {
          content: "Check these",
          attachments: [
            { type: "blob", mimeType: "image/png", displayName: "photo.png" },
            { type: "file", path: userFilePath, displayName: "notes.csv" },
            { type: "file", path: "/external/path/outside.txt", displayName: "outside.txt" },
          ],
        },
      }),
      JSON.stringify({
        id: "evt-sys",
        type: "user.message",
        timestamp: "2026-12-01T10:01:00.000Z",
        data: {
          source: "system",
          content: "ignored",
          attachments: [{ type: "blob", mimeType: "text/plain", displayName: "scratch_helper.py" }],
        },
      }),
    ];
    writeFileSync(join(sessionDir, "events.jsonl"), `${events.join("\n")}\n`, "utf8");

    const result = await listSessionAttachments(copilotHome, SESSION_ID);
    const names = result.items.map((item) => item.name);

    expect(names).toContain("report.md");
    expect(names).toContain("report (1).md");
    expect(names).toContain("diagram.svg");
    expect(names).toContain("latency.png");
    expect(names).toContain("Request_flow.mmd");
    expect(names).toContain("Stage_breakdown.vl.json");
    expect(names).toContain("render-01.png");
    expect(names).toContain("photo.png");
    expect(names).toContain("notes.csv");
    expect(names).not.toContain("scratch_helper.py");
    expect(names).not.toContain("notes.txt");
    expect(names).not.toContain("outside.txt");

    expect(result.counts).toEqual({
      total: 9,
      assistant: 7,
      user: 2,
    });

    const svgItem = result.items.find((item) => item.name === "diagram.svg");
    expect(svgItem).toMatchObject({
      source: "outbound",
      origin: "assistant",
      kind: "image",
      mimeType: "image/svg+xml",
      url: `/api/sessions/${SESSION_ID}/attachments/diagram.svg`,
      downloadUrl: `/api/sessions/${SESSION_ID}/attachments/diagram.svg?download`,
    });

    const mermaidItem = result.items.find((item) => item.source === "visual" && item.visualKind === "mermaid");
    expect(mermaidItem).toMatchObject({
      kind: "diagram",
      title: "Request flow",
    });

    const uploadItem = result.items.find((item) => item.name === "photo.png");
    expect(uploadItem).toMatchObject({
      source: "upload",
      origin: "user",
      kind: "image",
      sourceEventId: "evt-u1",
      createdAt: "2026-12-01T10:00:00.000Z",
      url: `/api/sessions/${SESSION_ID}/files/photo.png`,
    });
  });

  it("updates incrementally on append, re-scans on rewrite, and sorts newest first", async () => {
    const copilotHome = makeTestDir("session-attachments-inc");
    const sessionDir = join(copilotHome, "session-state", SESSION_ID);
    const filesDir = join(sessionDir, "files");
    const outgoingDir = join(filesDir, "outgoing");
    mkdirSync(outgoingDir, { recursive: true });

    writeFileSync(join(filesDir, "first.txt"), "one", "utf8");
    writeFileSync(join(filesDir, "second.txt"), "two", "utf8");
    const olderOut = join(outgoingDir, "older.txt");
    writeFileSync(olderOut, "old", "utf8");
    utimesSync(olderOut, new Date("2026-11-01T00:00:00.000Z"), new Date("2026-11-01T00:00:00.000Z"));

    const eventsPath = join(sessionDir, "events.jsonl");
    const line1 = JSON.stringify({
      id: "evt-1",
      type: "user.message",
      timestamp: "2026-12-01T09:00:00.000Z",
      data: { attachments: [{ type: "file", path: join(filesDir, "first.txt"), displayName: "first.txt" }] },
    });
    writeFileSync(eventsPath, `${line1}\n`, "utf8");

    const firstPass = await listSessionAttachments(copilotHome, SESSION_ID);
    expect(firstPass.items.map((item) => item.name)).toEqual(["first.txt", "older.txt"]);

    const line2 = JSON.stringify({
      id: "evt-2",
      type: "user.message",
      timestamp: "2026-12-02T09:00:00.000Z",
      data: { attachments: [{ type: "file", path: join(filesDir, "second.txt"), displayName: "second.txt" }] },
    });
    writeFileSync(eventsPath, `${line1}\n${line2}\n`, "utf8");

    const secondPass = await listSessionAttachments(copilotHome, SESSION_ID);
    expect(secondPass.items.map((item) => item.name)).toEqual(["second.txt", "first.txt", "older.txt"]);

    // Rewrite/truncate events.jsonl (as undo does) drops the removed user upload.
    writeFileSync(eventsPath, `${line1}\n`, "utf8");
    const thirdPass = await listSessionAttachments(copilotHome, SESSION_ID);
    expect(thirdPass.items.map((item) => item.name)).toEqual(["first.txt", "older.txt"]);
  });

  it("returns empty response for invalid or missing sessions", async () => {
    const copilotHome = makeTestDir("session-attachments-empty");
    expect(await listSessionAttachments(copilotHome, "not-a-uuid")).toEqual({
      sessionId: "not-a-uuid",
      items: [],
      counts: { total: 0, assistant: 0, user: 0 },
    });
    expect(await listSessionAttachments(copilotHome, SESSION_ID)).toEqual({
      sessionId: SESSION_ID,
      items: [],
      counts: { total: 0, assistant: 0, user: 0 },
    });
  });
});
