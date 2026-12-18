import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import type { Definition, Image, ImageReference, Link, Node, Paragraph, PhrasingContent, Root } from "mdast";
import { isValidImageDimensions, type ImageDimensions } from "../../shared/image-dimensions";
import { parseSessionImageUrl } from "../../shared/image-url";
import type { VisualArtifact } from "../api";
import { filePreviewKind, isVectorImage } from "../components/file-preview";

export interface InlineImageItem {
  /** Resolved URL ready for <img src> (with API_BASE applied for /api/ paths). */
  src: string;
  /** Canonical session image path when local, used for dedup and metadata lookup. */
  canonicalUrl?: string;
  /** Display label shown in captions, aria labels, and the lightbox header. */
  title: string;
  /** True when the title came from explicit alt/title metadata rather than a fallback filename. */
  hasExplicitTitle: boolean;
  /** Accessible alt text. */
  alt: string;
  /** Optional descriptive caption shown below a single figure or in the lightbox. */
  caption?: string;
  /** Optional compact metadata such as dimensions or byte size. */
  meta?: string;
  /** Explicit download URL; falls back to src when omitted. */
  downloadUrl: string;
  /** Suggested filename for downloads. */
  downloadName: string;
  /** Natural width if known ahead of decode. */
  width?: number;
  /** Natural height if known ahead of decode. */
  height?: number;
  /** True when the image points at another origin rather than this Bridge. */
  external: boolean;
}

export interface ExtractedMarkdownImage {
  src: string;
  alt?: string;
  title?: string;
  fromAttachmentLink: boolean;
}

export interface GalleryLayout {
  columnsClass: string;
  aspectClass: string;
  tileFit: Array<"cover" | "contain">;
}

const STAGING_API_PREFIX_RE = /^\/staging\/[^/]+(\/api\/.*)$/;
const MARKDOWN_PARSER = unified().use(remarkParse).use(remarkGfm);

function currentBrowserOrigin(): string | undefined {
  return typeof window === "undefined" ? undefined : window.location?.origin || undefined;
}

function formatCompactBytes(bytes: number | undefined): string | null {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** Resolves /api/ and /staging/<prefix>/api/ URLs against the active app base. */
export function resolveInlineImageUrl(rawUrl: string, apiBase: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  const normalizedBase = apiBase.replace(/\/+$/, "");
  if (trimmed.startsWith("/api/")) {
    return normalizedBase ? `${normalizedBase}${trimmed}` : trimmed;
  }
  const stagingMatch = STAGING_API_PREFIX_RE.exec(trimmed);
  if (stagingMatch) {
    return normalizedBase ? `${normalizedBase}${stagingMatch[1]}` : stagingMatch[1]!;
  }
  return trimmed;
}

/** Returns the canonical /api/sessions/... path for a local Bridge image URL, or undefined. */
export function canonicalSessionImageUrl(rawUrl: string): string | undefined {
  return parseSessionImageUrl(rawUrl, currentBrowserOrigin())?.canonicalUrl;
}

/** True when a URL points at an external HTTP(S) host rather than this Bridge. */
export function isExternalImageUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  const origin = currentBrowserOrigin();
  if (!origin) return parseSessionImageUrl(trimmed) === null;
  try {
    return new URL(trimmed).origin !== origin;
  } catch {
    return false;
  }
}

/** Extracts a safe filename stem or fallback from a URL path. */
export function imageNameFromUrl(rawUrl: string): string {
  const pathPart = rawUrl.split(/[?#]/)[0] ?? "";
  const last = pathPart.split("/").pop() ?? "";
  if (!last) return "image";
  try {
    return decodeURIComponent(last) || "image";
  } catch {
    return last;
  }
}

/** Filters blank or URL-identical labels so captions stay quiet and useful. */
export function meaningfulImageLabel(label: string | undefined, src: string): string | undefined {
  const trimmed = label?.trim();
  if (!trimmed) return undefined;
  const trimmedSrc = src.trim();
  if (trimmed === trimmedSrc || trimmed.startsWith("http://") || trimmed.startsWith("https://")) return undefined;
  if (trimmed.startsWith("/api/") || trimmed.startsWith("/staging/")) return undefined;
  return trimmed;
}

function phrasingText(nodes: readonly PhrasingContent[]): string {
  let out = "";
  for (const node of nodes) {
    if (node.type === "text" || node.type === "inlineCode") out += node.value;
    else if ("children" in node && Array.isArray(node.children)) {
      out += phrasingText(node.children as readonly PhrasingContent[]);
    }
  }
  return out;
}

function parseOutboundImageLink(url: string): { url: string; name: string } | null {
  const parsed = parseSessionImageUrl(url, currentBrowserOrigin());
  if (!parsed || parsed.kind !== "attachments") return null;
  if (filePreviewKind(parsed.segment) !== "image") return null;
  return { url, name: parsed.segment };
}

function extractAttachmentImageParagraph(paragraph: Paragraph): ExtractedMarkdownImage[] | null {
  const items: ExtractedMarkdownImage[] = [];
  for (const child of paragraph.children) {
    if (child.type === "text" && !/[\p{L}\p{N}]/u.test(child.value)) continue;
    if (child.type === "break") continue;
    if (child.type !== "link") return null;
    const link = child as Link;
    const parsed = parseOutboundImageLink(link.url);
    if (!parsed) return null;
    const label = phrasingText(link.children).trim();
    items.push({
      src: link.url,
      alt: label || parsed.name,
      ...(link.title ? { title: link.title } : {}),
      fromAttachmentLink: true,
    });
  }
  return items.length > 0 ? items : null;
}

function collectDefinitions(root: Root): Map<string, Definition> {
  const defs = new Map<string, Definition>();
  const walk = (node: Node) => {
    if (node.type === "definition") {
      const def = node as Definition;
      const key = def.identifier.toLowerCase();
      if (!defs.has(key)) defs.set(key, def);
      return;
    }
    if ("children" in node && Array.isArray(node.children)) {
      for (const child of node.children as Node[]) walk(child);
    }
  };
  walk(root);
  return defs;
}

/** Extracts rendered images in document order using the same remark parser as react-markdown. */
export function extractRenderedMarkdownImages(markdown: string): ExtractedMarkdownImage[] {
  if (!markdown || (!markdown.includes("![") && !markdown.includes("/attachments/"))) return [];
  const tree = MARKDOWN_PARSER.parse(markdown) as Root;
  const definitions = collectDefinitions(tree);
  const results: ExtractedMarkdownImage[] = [];

  const visitNode = (node: Node) => {
    if (node.type === "code" || node.type === "inlineCode" || node.type === "html") return;
    if (node.type === "paragraph") {
      const attachmentImages = extractAttachmentImageParagraph(node as Paragraph);
      if (attachmentImages) {
        results.push(...attachmentImages);
        return;
      }
    }
    if (node.type === "image") {
      const img = node as Image;
      if (img.url) {
        results.push({
          src: img.url,
          ...(img.alt ? { alt: img.alt } : {}),
          ...(img.title ? { title: img.title } : {}),
          fromAttachmentLink: false,
        });
      }
      return;
    }
    if (node.type === "imageReference") {
      const ref = node as ImageReference;
      const def = definitions.get(ref.identifier.toLowerCase());
      if (def?.url) {
        results.push({
          src: def.url,
          ...(ref.alt ? { alt: ref.alt } : {}),
          ...(def.title ? { title: def.title } : {}),
          fromAttachmentLink: false,
        });
      }
      return;
    }
    if ("children" in node && Array.isArray(node.children)) {
      for (const child of node.children as Node[]) visitNode(child);
    }
  };

  visitNode(tree);
  return results;
}

/** Returns canonical local Bridge URLs for every image rendered by this Markdown text. */
export function extractRenderedMarkdownImageCanonicalUrls(markdown: string): ReadonlySet<string> {
  const images = extractRenderedMarkdownImages(markdown);
  const urls = new Set<string>();
  for (const image of images) {
    const canonical = canonicalSessionImageUrl(image.src);
    if (canonical) urls.add(canonical);
  }
  return urls;
}

/** Normalizes a published VisualArtifact into an InlineImageItem. */
export function buildInlineImageFromVisual(visual: VisualArtifact, apiBase: string): InlineImageItem {
  const src = resolveInlineImageUrl(visual.url, apiBase);
  const downloadUrl = resolveInlineImageUrl(visual.downloadUrl || visual.url, apiBase);
  const canonicalUrl = canonicalSessionImageUrl(visual.url);
  const explicitTitle = meaningfulImageLabel(visual.title, visual.url);
  const dims = isValidImageDimensions(visual.width, visual.height)
    ? `${visual.width}×${visual.height}`
    : null;
  const size = formatCompactBytes(visual.size);
  const meta = [dims, size].filter(Boolean).join(" · ") || undefined;
  return {
    src,
    ...(canonicalUrl ? { canonicalUrl } : {}),
    title: explicitTitle ?? visual.displayName ?? imageNameFromUrl(visual.url),
    hasExplicitTitle: Boolean(explicitTitle),
    alt: visual.altText ?? visual.title ?? visual.displayName ?? "Image",
    ...(visual.caption?.trim() ? { caption: visual.caption.trim() } : {}),
    ...(meta ? { meta } : {}),
    downloadUrl,
    downloadName: visual.displayName || imageNameFromUrl(visual.url),
    ...(isValidImageDimensions(visual.width, visual.height)
      ? { width: visual.width, height: visual.height }
      : {}),
    external: isExternalImageUrl(src),
  };
}

/** Normalizes a Markdown image, inheriting rich metadata when it points to a known visual. */
export function buildInlineImageFromMarkdown(
  input: { src: string; alt?: string; title?: string },
  apiBase: string,
  visualsByCanonicalUrl?: ReadonlyMap<string, VisualArtifact>,
): InlineImageItem {
  const canonicalUrl = canonicalSessionImageUrl(input.src);
  const matchedVisual = canonicalUrl ? visualsByCanonicalUrl?.get(canonicalUrl) : undefined;
  if (matchedVisual) {
    const base = buildInlineImageFromVisual(matchedVisual, apiBase);
    const mdAlt = meaningfulImageLabel(input.alt, input.src);
    const mdCaption = input.title?.trim();
    return {
      ...base,
      title: mdAlt ?? base.title,
      hasExplicitTitle: Boolean(mdAlt || base.hasExplicitTitle),
      alt: input.alt?.trim() || base.alt,
      ...(mdCaption ? { caption: mdCaption } : {}),
    };
  }
  const src = resolveInlineImageUrl(input.src, apiBase);
  const fallbackName = imageNameFromUrl(input.src);
  const explicitTitle = meaningfulImageLabel(input.alt, input.src);
  const caption = input.title?.trim() || undefined;
  return {
    src,
    ...(canonicalUrl ? { canonicalUrl } : {}),
    title: explicitTitle ?? fallbackName,
    hasExplicitTitle: Boolean(explicitTitle),
    alt: input.alt?.trim() || fallbackName,
    ...(caption ? { caption } : {}),
    downloadUrl: src,
    downloadName: fallbackName,
    external: isExternalImageUrl(src),
  };
}

function validDimensions(width: unknown, height: unknown): { width: number; height: number } | undefined {
  return typeof width === "number" && typeof height === "number" && isValidImageDimensions(width, height)
    ? { width, height }
    : undefined;
}

/** Picks grid columns, uniform tile aspect, and per-tile fit so screenshots stay uncropped. */
export function resolveGalleryLayout(
  items: readonly InlineImageItem[],
  getSize: (src: string) => ImageDimensions | undefined,
): GalleryLayout {
  const count = items.length;
  const columnsClass = count === 2 || count === 4 ? "grid-cols-2" : "grid-cols-2 sm:grid-cols-3";
  const resolvedDims = items.map((item) => {
    const declared = validDimensions(item.width, item.height);
    if (declared) return declared;
    const cached = getSize(item.src);
    return validDimensions(cached?.width, cached?.height);
  });
  const knownAspects = resolvedDims
    .filter((d): d is { width: number; height: number } => d !== undefined)
    .map((d) => d.width / d.height);

  let containerAspect = 1.6;
  let aspectClass = "aspect-[16/10]";
  if (knownAspects.length > 0 && knownAspects.every((ratio) => ratio < 0.78)) {
    containerAspect = 0.75;
    aspectClass = "aspect-[3/4]";
  } else if (knownAspects.length > 0 && knownAspects.every((ratio) => ratio >= 0.78 && ratio <= 1.25)) {
    containerAspect = 1;
    aspectClass = "aspect-square";
  }

  const tileFit = items.map((item, index): "cover" | "contain" => {
    if (isVectorImage(item.src)) return "contain";
    const dims = resolvedDims[index];
    if (!dims) return "cover";
    const aspect = dims.width / dims.height;
    const mismatch = Math.max(aspect / containerAspect, containerAspect / aspect);
    return mismatch > 1.55 ? "contain" : "cover";
  });

  return { columnsClass, aspectClass, tileFit };
}
