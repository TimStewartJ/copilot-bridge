import { describe, expect, it } from "vitest";
import type { VisualArtifact } from "../api";
import {
  buildInlineImageFromMarkdown,
  buildInlineImageFromVisual,
  extractRenderedMarkdownImageCanonicalUrls,
  extractRenderedMarkdownImages,
  resolveGalleryLayout,
  resolveInlineImageUrl,
} from "./inline-images";

const SESSION_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

describe("resolveInlineImageUrl", () => {
  it.each([
    [`/api/sessions/${SESSION_ID}/visuals/v1`, "", `/api/sessions/${SESSION_ID}/visuals/v1`],
    [`/api/sessions/${SESSION_ID}/visuals/v1`, "/staging/abc12345", `/staging/abc12345/api/sessions/${SESSION_ID}/visuals/v1`],
    [`/staging/old00000/api/sessions/${SESSION_ID}/visuals/v1/download`, "", `/api/sessions/${SESSION_ID}/visuals/v1/download`],
    [`/staging/old00000/api/sessions/${SESSION_ID}/images/out.png?download`, "/staging/new99999", `/staging/new99999/api/sessions/${SESSION_ID}/images/out.png?download`],
    ["https://images.example.test/photo.png", "/staging/abc12345", "https://images.example.test/photo.png"],
  ])("resolves %s with base %j to %s", (raw, base, expected) => {
    expect(resolveInlineImageUrl(raw, base)).toBe(expected);
  });
});

describe("extractRenderedMarkdownImages", () => {
  it("parses escaped alt text, reference images, and attachment image paragraphs while ignoring code and prose links", () => {
    const markdown = [
      `See [inline.png](/api/sessions/${SESSION_ID}/attachments/inline.png) in prose.`,
      "",
      `\`![in-code](/api/sessions/${SESSION_ID}/visuals/code1)\``,
      "",
      "```md",
      `![in-fence](/api/sessions/${SESSION_ID}/visuals/fence1)`,
      "```",
      "",
      `![Cafe \\[final\\] (copy)](/api/sessions/${SESSION_ID}/visuals/v1 "Main shot")`,
      "",
      "![Ref shot][r1]",
      "",
      `[chart.png](/api/sessions/${SESSION_ID}/attachments/chart.png) [plot.webp](/api/sessions/${SESSION_ID}/attachments/plot.webp)`,
      "",
      `[r1]: /staging/abc12345/api/sessions/${SESSION_ID}/visuals/v2 "Second shot"`,
    ].join("\n");

    const extracted = extractRenderedMarkdownImages(markdown);
    expect(extracted).toEqual([
      {
        src: `/api/sessions/${SESSION_ID}/visuals/v1`,
        alt: "Cafe [final] (copy)",
        title: "Main shot",
        fromAttachmentLink: false,
      },
      {
        src: `/staging/abc12345/api/sessions/${SESSION_ID}/visuals/v2`,
        alt: "Ref shot",
        title: "Second shot",
        fromAttachmentLink: false,
      },
      {
        src: `/api/sessions/${SESSION_ID}/attachments/chart.png`,
        alt: "chart.png",
        fromAttachmentLink: true,
      },
      {
        src: `/api/sessions/${SESSION_ID}/attachments/plot.webp`,
        alt: "plot.webp",
        fromAttachmentLink: true,
      },
    ]);

    expect([...extractRenderedMarkdownImageCanonicalUrls(markdown)]).toEqual([
      `/api/sessions/${SESSION_ID}/visuals/v1`,
      `/api/sessions/${SESSION_ID}/visuals/v2`,
      `/api/sessions/${SESSION_ID}/attachments/chart.png`,
      `/api/sessions/${SESSION_ID}/attachments/plot.webp`,
    ]);
  });
});

describe("buildInlineImageFromMarkdown", () => {
  it("merges matching VisualArtifact metadata while respecting Markdown overrides", () => {
    const visual: VisualArtifact = {
      artifactId: "11111111-1111-1111-1111-111111111111",
      kind: "image",
      title: "Desktop light",
      displayName: "desktop-light.png",
      mimeType: "image/png",
      size: 20_480,
      width: 1280,
      height: 800,
      url: `/api/sessions/${SESSION_ID}/visuals/11111111-1111-1111-1111-111111111111`,
      downloadUrl: `/api/sessions/${SESSION_ID}/visuals/11111111-1111-1111-1111-111111111111/download`,
      caption: "Default visual caption",
    };
    const lookup = new Map([[visual.url, visual]]);

    const item = buildInlineImageFromMarkdown(
      { src: visual.url, alt: "Updated layout", title: "Custom markdown caption" },
      "/staging/pre12345",
      lookup,
    );

    expect(item).toMatchObject({
      src: `/staging/pre12345${visual.url}`,
      downloadUrl: `/staging/pre12345${visual.downloadUrl}`,
      downloadName: "desktop-light.png",
      title: "Updated layout",
      hasExplicitTitle: true,
      caption: "Custom markdown caption",
      meta: "1280×800 · 20 KB",
      width: 1280,
      height: 800,
      external: false,
    });
  });
});

describe("resolveGalleryLayout", () => {
  const mk = (id: string, width?: number, height?: number) => buildInlineImageFromVisual({
    artifactId: id,
    kind: "image",
    title: id,
    displayName: `${id}.png`,
    mimeType: "image/png",
    size: 1024,
    ...(width && height ? { width, height } : {}),
    url: `/api/sessions/${SESSION_ID}/visuals/${id}`,
    downloadUrl: `/api/sessions/${SESSION_ID}/visuals/${id}/download`,
  }, "");

  it("adapts columns, aspect ratio, and per-tile fit across portrait, square, and mixed screenshots", () => {
    const portraits = resolveGalleryLayout([mk("p1", 390, 844), mk("p2", 390, 844)], () => undefined);
    expect(portraits).toEqual({ columnsClass: "grid-cols-2", aspectClass: "aspect-[3/4]", tileFit: ["contain", "contain"] });

    const squares = resolveGalleryLayout([mk("s1", 1024, 1024), mk("s2", 1024, 1024), mk("s3", 1024, 1024)], () => undefined);
    expect(squares).toEqual({ columnsClass: "grid-cols-2 sm:grid-cols-3", aspectClass: "aspect-square", tileFit: ["cover", "cover", "cover"] });

    const mixed = resolveGalleryLayout([mk("d1", 1280, 800), mk("d2", 1280, 800), mk("p1", 390, 844), mk("p2", 390, 844)], () => undefined);
    expect(mixed).toEqual({
      columnsClass: "grid-cols-2",
      aspectClass: "aspect-[16/10]",
      tileFit: ["cover", "cover", "contain", "contain"],
    });
  });
});
